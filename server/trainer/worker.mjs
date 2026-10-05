// @ts-check
/**
 * SEPIA-0 training worker (worker_threads). Owns the model, the optimizer and
 * the corpus, and runs the training loop so the crawler's event loop on the
 * main thread is never blocked. Plain JS because tsx does not reliably
 * transpile .ts files loaded as workers.
 *
 * Protocol (all messages are plain objects with a `type`):
 *   main → worker
 *     { type:'init', seed, ckpt?: { params, m, v, step, adamT } }   once, first
 *     { type:'feed', texts: string[] }                                corpus append
 *     { type:'req', id, op:'gen', prompt, n, temperature }             → res { text }
 *     { type:'req', id, op:'snapshot' }                                → res Snapshot
 *     { type:'req', id, op:'stop' }      final snapshot, loop halts    → res Snapshot
 *   worker → main
 *     { type:'ready', step, restored }
 *     { type:'corpus', chars, docs, valDocs, trainChars, valChars }
 *     { type:'loss', point, stepsPerSec, corpusChars }
 *     { type:'sample', step, text }
 *     { type:'res', id, ok, data?, error? }
 *     { type:'log', level, msg }
 */
import { parentPort } from 'node:worker_threads'
import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'
import { Adam, NL, SepiaModel, encode, generateText, lrAt, mulberry32 } from './model.mjs'

const port = parentPort
if (!port) throw new Error('server/trainer/worker.mjs must be started as a worker thread')

// Deploy-time knobs (small instances): LUSCA_CORPUS_CHARS caps the in-memory corpus,
// LUSCA_TRAIN_DUTY caps the share of one core the training loop may use (0.05–1).
const envNum = (name, def, lo, hi) => {
  const v = Number(process.env[name])
  return Number.isFinite(v) && process.env[name] !== '' && process.env[name] !== undefined ? Math.min(hi, Math.max(lo, v)) : def
}

const HP = Object.freeze({
  batch: 64,
  clip: 1.0,
  lossEvery: 25, // post a LossPoint every N steps (mean train loss over them)
  valEvery: 250, // validation loss every N steps …
  valBatches: 16, // … averaged over this many batches
  sampleEvery: 600, // emit a sample every N steps
  sampleLen: 260,
  sampleTemp: 0.8,
  minChars: 20_000, // don't train until the corpus has this many chars
  maxChars: envNum('LUSCA_CORPUS_CHARS', 24_000_000, 1_000_000, 200_000_000), // corpus cap; oldest docs are evicted beyond it
  minDocChars: 48, // shorter normalized docs are ignored
  holdoutEvery: 20, // every 20th accepted document goes to validation
  duty: envNum('LUSCA_TRAIN_DUTY', 0.85, 0.05, 1), // fraction of one core the loop may use
  chunkMs: 40, // train this long between yields to the message loop
})

const SAMPLE_PROMPTS = [
  'The validator ',
  'EIP-',
  'Proposal: ',
  'The bridge ',
  'Liquidity ',
  'Bitcoin ',
  'zk',
  'The DAO ',
  'Ethereum ',
  'The protocol ',
  'Staking ',
  'A rollup ',
]

/** @param {string} msg @param {'info'|'warn'|'error'} [level] */
function log(msg, level = 'info') {
  try {
    port?.postMessage({ type: 'log', level, msg })
  } catch {
    /* port closed */
  }
}

/** @param {unknown} e */
const errMsg = (e) => (e instanceof Error ? e.stack || e.message : String(e))

// ─── Corpus ─────────────────────────────────────────────────────────────────

/**
 * One side (train or validation) of the corpus: an ordered list of encoded
 * documents plus a lazily rebuilt prefix-sum index, so a training target can
 * be drawn uniformly over every character position in O(log docs).
 */
class Split {
  constructor() {
    /** @type {Uint8Array[]} */
    this.docs = []
    /** cum[i] = total length of docs[0..i] */
    this.cum = new Float64Array(0)
    this.chars = 0
    this.dirty = false
  }

  /** @param {Uint8Array} d */
  push(d) {
    this.docs.push(d)
    this.chars += d.length
    this.dirty = true
  }

  shift() {
    const d = this.docs.shift()
    if (d) this.chars -= d.length
    this.dirty = true
    return d
  }

  rebuild() {
    const n = this.docs.length
    if (this.cum.length < n) this.cum = new Float64Array(Math.max(1024, n * 2))
    let s = 0
    for (let i = 0; i < n; i++) this.cum[i] = s += this.docs[i].length
    this.dirty = false
  }

  /**
   * Draw one (context, target) pair uniformly over all positions. Positions
   * near a document start see '\n' padding, so the model also learns how
   * documents begin.
   * @param {() => number} rand
   * @param {Uint8Array} X destination for T context ids
   * @param {number} off offset into X
   * @param {number} T
   * @returns {number} target id
   */
  sample(rand, X, off, T) {
    if (this.dirty) this.rebuild()
    const r = Math.floor(rand() * this.chars)
    let lo = 0
    let hi = this.docs.length - 1
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (this.cum[mid] > r) hi = mid
      else lo = mid + 1
    }
    const doc = this.docs[lo]
    const pos = r - (lo > 0 ? this.cum[lo - 1] : 0)
    for (let t = 0; t < T; t++) {
      const p = pos - T + t
      X[off + t] = p >= 0 ? doc[p] : NL
    }
    return doc[pos]
  }
}

const train = new Split()
const val = new Split()
/** Arrival order of all docs (true = validation) so eviction drops the oldest overall. */
/** @type {boolean[]} */
let arrival = []
let arrivalHead = 0
let acceptedDocs = 0

const corpusChars = () => train.chars + val.chars

/** @param {string} text */
function addText(text) {
  if (typeof text !== 'string' || text.length === 0) return
  const ids = encode(text)
  if (ids.length < HP.minDocChars) return
  acceptedDocs++
  const isVal = acceptedDocs % HP.holdoutEvery === 0
  ;(isVal ? val : train).push(ids)
  arrival.push(isVal)
  // Evict oldest documents beyond the cap (always keep at least the newest one).
  while (corpusChars() > HP.maxChars && arrival.length - arrivalHead > 1) {
    const oldestIsVal = arrival[arrivalHead++]
    ;(oldestIsVal ? val : train).shift()
  }
  if (arrivalHead > 65536) {
    arrival = arrival.slice(arrivalHead)
    arrivalHead = 0
  }
}

function postCorpus() {
  port?.postMessage({
    type: 'corpus',
    chars: corpusChars(),
    docs: train.docs.length + val.docs.length,
    valDocs: val.docs.length,
    trainChars: train.chars,
    valChars: val.chars,
  })
}

// ─── Model state ────────────────────────────────────────────────────────────

const model = new SepiaModel() // Float32, ctx 16 · emb 24 · hidden 384 · vocab 96
const opt = new Adam(model.size, Float32Array, { beta1: 0.9, beta2: 0.99, eps: 1e-8 })
const T = model.T
const B = HP.batch
const X = new Uint8Array(B * T)
const Y = new Uint8Array(B)
let rand = mulberry32(Date.now() >>> 0)
let step = 0
let initialized = false
let stopping = false

// LossPoint accumulation
let accLoss = 0
let accN = 0
let skipped = 0
/** (time, step) marks for a sliding-window steps/sec */
/** @type {[number, number][]} */
let rateMarks = []

function stepsPerSec() {
  if (rateMarks.length < 2) return 0
  const [t0, s0] = rateMarks[0]
  const [t1, s1] = rateMarks[rateMarks.length - 1]
  return t1 > t0 ? ((s1 - s0) * 1000) / (t1 - t0) : 0
}

function canTrain() {
  return initialized && !stopping && corpusChars() >= HP.minChars && train.chars > 0
}

/** Mean validation loss over HP.valBatches fixed-seed batches (null without val docs). */
function validationLoss() {
  if (val.chars <= 0) return null
  // Fixed seed → identical positions while the val set is unchanged, so the
  // curve reflects the model, not sampling noise.
  const vr = mulberry32(0x5e914)
  let s = 0
  for (let k = 0; k < HP.valBatches; k++) {
    for (let b = 0; b < B; b++) Y[b] = val.sample(vr, X, b * T, T)
    s += model.forward(X, Y, B, false)
  }
  return s / HP.valBatches
}

function trainStep() {
  for (let b = 0; b < B; b++) Y[b] = train.sample(rand, X, b * T, T)
  const loss = model.forward(X, Y, B, true)
  if (!Number.isFinite(loss)) {
    skipped++
    if (skipped % 100 === 1) log(`non-finite loss at step ${step}; batch skipped (${skipped} total)`, 'warn')
    return
  }
  const norm = opt.step(model.params, model.grads, lrAt(step), HP.clip)
  if (!Number.isFinite(norm)) {
    skipped++
    if (skipped % 100 === 1) log(`non-finite grad norm at step ${step}; update skipped (${skipped} total)`, 'warn')
    return
  }
  step++
  accLoss += loss
  accN++

  if (step % HP.lossEvery === 0 && accN > 0) {
    const point = {
      step,
      loss: accLoss / accN,
      val: step % HP.valEvery === 0 ? validationLoss() : null,
      tokens: step * B,
      ts: Date.now(),
    }
    accLoss = 0
    accN = 0
    port?.postMessage({ type: 'loss', point, stepsPerSec: stepsPerSec(), corpusChars: corpusChars() })
  }
  if (step % HP.sampleEvery === 0) {
    const prompt = SAMPLE_PROMPTS[Math.floor(Math.random() * SAMPLE_PROMPTS.length)]
    const text = generateText(model, prompt, HP.sampleLen, HP.sampleTemp, Math.random)
    port?.postMessage({ type: 'sample', step, text })
  }
}

// ─── Loop ───────────────────────────────────────────────────────────────────

async function loop() {
  // Duty-cycle accounting: every ms of work "owes" (1−duty)/duty ms of rest.
  // Paying the debt with real (coarse, ~15 ms on Windows) timers and carrying
  // the error forward keeps the long-run CPU share at HP.duty regardless of
  // timer granularity.
  let owed = 0
  while (!stopping) {
    if (!canTrain()) {
      rateMarks = []
      owed = 0
      await sleep(200)
      continue
    }
    const t0 = performance.now()
    try {
      do trainStep()
      while (!stopping && performance.now() - t0 < HP.chunkMs)
    } catch (e) {
      log(`training step failed: ${errMsg(e)}`, 'error')
      await sleep(1000)
      continue
    }
    const t1 = performance.now()
    rateMarks.push([t1, step])
    while (rateMarks.length > 2 && t1 - rateMarks[0][0] > 8000) rateMarks.shift()
    owed += ((t1 - t0) * (1 - HP.duty)) / HP.duty
    if (owed >= 2) {
      const s0 = performance.now()
      await sleep(owed)
      owed = Math.max(-100, owed - (performance.now() - s0))
    } else {
      await new Promise((r) => setImmediate(r)) // let queued messages run
    }
  }
}

// ─── Messages ───────────────────────────────────────────────────────────────

function snapshot() {
  const params = Float32Array.from(model.params)
  const m = Float32Array.from(opt.m)
  const v = Float32Array.from(opt.v)
  return { data: { step, adamT: opt.t, params, m, v }, transfer: [params.buffer, m.buffer, v.buffer] }
}

/** @param {unknown} a @param {number} n */
function isF32(a, n) {
  return a instanceof Float32Array && a.length === n
}

/** @param {any} msg */
function init(msg) {
  if (initialized) return
  rand = mulberry32((Number(msg?.seed) >>> 0) || Date.now() >>> 0)
  let restored = false
  const ck = msg?.ckpt
  if (ck && isF32(ck.params, model.size) && isF32(ck.m, model.size) && isF32(ck.v, model.size)) {
    model.load(ck.params)
    opt.m.set(ck.m)
    opt.v.set(ck.v)
    step = Math.max(0, Math.floor(Number(ck.step) || 0))
    opt.t = Math.max(0, Math.floor(Number(ck.adamT) || step))
    restored = true
  } else {
    if (ck) log('checkpoint shape mismatch — starting from fresh weights', 'warn')
    model.init(rand)
  }
  initialized = true
  port?.postMessage({ type: 'ready', step, restored })
  loop().catch((e) => log(`training loop crashed: ${errMsg(e)}`, 'error'))
}

/** @param {number} id @param {any} data @param {Transferable[]} [transfer] */
function reply(id, data, transfer) {
  port?.postMessage({ type: 'res', id, ok: true, data }, transfer ?? [])
}

/** @param {any} msg */
function handleReq(msg) {
  const id = msg.id
  try {
    if (!initialized) throw new Error('worker not initialized')
    switch (msg.op) {
      case 'gen': {
        const t0 = performance.now()
        const n = Math.max(0, Math.min(600, Math.floor(Number(msg.n) || 0)))
        const temp = Number(msg.temperature)
        const text = generateText(model, String(msg.prompt ?? ''), n, Number.isFinite(temp) && temp > 0 ? temp : 0.8, Math.random)
        reply(id, { text, ms: performance.now() - t0 })
        return
      }
      case 'snapshot': {
        const s = snapshot()
        reply(id, s.data, s.transfer)
        return
      }
      case 'stop': {
        stopping = true
        const s = snapshot()
        reply(id, s.data, s.transfer)
        return
      }
      default:
        throw new Error(`unknown op ${String(msg.op)}`)
    }
  } catch (e) {
    try {
      port?.postMessage({ type: 'res', id, ok: false, error: errMsg(e) })
    } catch {
      /* port closed */
    }
  }
}

port.on('message', (msg) => {
  try {
    if (!msg || typeof msg !== 'object') return
    switch (msg.type) {
      case 'init':
        init(msg)
        break
      case 'feed': {
        const texts = Array.isArray(msg.texts) ? msg.texts : []
        for (const t of texts) addText(t)
        postCorpus()
        break
      }
      case 'req':
        handleReq(msg)
        break
    }
  } catch (e) {
    log(`message handling failed: ${errMsg(e)}`, 'error')
  }
})
