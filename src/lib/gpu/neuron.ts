/*
 * LUSCA neuron — plug this browser's GPU into the octopus.
 * ─────────────────────────────────────────────────────────────────────────
 * Flow
 *   1. detect()     WebGPU probe (detect.ts). No WebGPU → status 'unsupported'
 *                   with a human reason; the CPU fallback stays available.
 *   2. benchmark()  Tiled FP32 GEMM benchmark (bench.ts), validated against the
 *                   CPU first. Median GFLOPS → zone via zoneFor() (EPI…HADAL).
 *                   No WebGPU, or a GPU that fails validation → JS CPU benchmark
 *                   and CPU backend.
 *   3. start({wallet})  Starts ONE work loop (benchmarks first if needed):
 *      LIVE  (coordinator websocket is up — useLive conn === 'live', i.e. isLive()):
 *        neuron.register {label, zone, gflops, kind:'browser', wallet, adapter}
 *          (adapter carries a persistent anonymous deviceId, so INK accrues to
 *          this browser on the coordinator's ledger even without a wallet)
 *          → 'neuron.ok' gives our neuronId
 *        loop: job.request → 'job' (SimJob, base64 Float32 vectors)
 *              → SimKernel.run on the GPU (near-ties re-scored on the CPU so
 *                indices match bestMatchesCPU; 1 row self-checked on CPU)
 *              → job.result → wait for our 'ink' event (≤ 3 s) → repeat.
 *        'corpus warming up' → the coordinator keeps our request queued; we
 *        wait for the pushed job. Other {t:'error'}s → exponential backoff
 *        (or the coordinator's "retry in N s" hint).
 *        Socket reconnect ('hello') → re-register automatically. A job that is
 *        already queued is always finished, even while paused, because an
 *        unanswered job counts as a failure server-side.
 *      LOCAL (replay / offline — no coordinator):
 *        jobs are built from REAL crawled text already in the store
 *        (useLive pages → vectorize), padded with random unit vectors to the
 *        zone's job size, run on the GPU, self-verified on 4 rows against
 *        bestMatchesCPU, and credited an "unverified" local INK estimate.
 *        The log says so explicitly. Switches to LIVE when the server appears.
 *   4. pause() / resume() / stop(). The loop also pauses while the tab is
 *      hidden (visibilitychange) and resumes when it is visible again.
 *
 * Guarantees: never two loops (generation counter + awaited hand-over), every
 * await is cancellable by stop(), all errors are caught and logged, and a GPU
 * that returns a wrong answer is never trusted: failed self-checks fall back to
 * the CPU, and three strikes switch the neuron to the CPU backend.
 */
import { create } from 'zustand'
import { ZONES, zoneFor } from '@shared/protocol'
import type { InkEvent, NeuronInfo, SimJob, Zone } from '@shared/protocol'
import { b64ToF32 } from '@shared/b64'
import { VEC_DIM, vectorize } from '@shared/vectorize'
import { send } from '@/lib/live'
import { bus } from '@/lib/bus'
import { useLive } from '@/lib/store'
import { useWallet } from '@/lib/wallet'
import { acquireDevice, detectGpu } from './detect'
import type { GpuDetect } from './detect'
import { cpuBenchmark, runBenchmark } from './bench'
import type { BenchProgress, BenchResult } from './bench'
import { SimKernel, pickRows, simCPU, spotCheck } from './simkernel'
import type { SimRun, SpotCheck } from './simkernel'

// ─── public types ─────────────────────────────────────────────────────────

export type NeuronStatus =
  | 'idle'
  | 'detecting'
  | 'unsupported'
  | 'benchmarking'
  | 'ready'
  | 'running'
  | 'paused'
  | 'error'

export type NeuronMode = 'live' | 'local'
export type NeuronBackend = 'webgpu' | 'cpu'

export interface NeuronBench {
  gflops: number
  /** GFLOPS of each timed batch at size n. */
  runs: number[]
  n: number
  ms: number
  timing: BenchResult['timing']
  backend: NeuronBackend
}

export interface NeuronLastJob {
  id: string
  rows: number
  cols: number
  dim: number
  ms: number
  gflopsEff: number
}

export interface NeuronHistoryPoint {
  ts: number
  ms: number
  gflopsEff: number
  ink: number
  verified: boolean
  /** Job id (lets late INK events patch the point). */
  id: string
  /** true for LOCAL-mode jobs (self-verified, unverified INK estimate). */
  local: boolean
}

export interface NeuronStartOptions {
  /** Wallet INK is attributed to. Defaults to the connected wallet (useWallet). */
  wallet?: string | null
}

export interface NeuronState {
  status: NeuronStatus
  detect: GpuDetect | null
  bench: NeuronBench | null
  /** Live benchmark progress (phase, 0..100 pct, running GFLOPS). */
  benchProgress: BenchProgress | null
  backend: NeuronBackend | null
  zone: Zone | null
  neuronId: string | null
  mode: NeuronMode
  wallet: string | null
  /** Jobs completed (results sent in LIVE mode; computed in LOCAL mode). */
  jobs: number
  /** LIVE: jobs the coordinator verified. LOCAL: jobs whose 4-row CPU self-check passed. */
  verified: number
  /** LIVE: jobs the coordinator rejected. LOCAL: self-check failures. */
  failed: number
  /** Total FLOPs of completed jobs (2·rows·cols·dim each). */
  flops: number
  /** Total INK: server-awarded for our neuronId plus any local estimate. */
  ink: number
  /** Portion of `ink` that is an unverified LOCAL-mode estimate. */
  inkLocal: number
  lastJob: NeuronLastJob | null
  /** Last 60 jobs, oldest → newest (chronological, for charts). */
  history: NeuronHistoryPoint[]
  /** Last 80 human-readable lines, newest first. */
  log: string[]
  error: string | null

  // Actions (same functions as the module-level exports below).
  runDetect: () => Promise<GpuDetect>
  benchmark: () => Promise<NeuronBench | null>
  start: (opts?: NeuronStartOptions) => Promise<void>
  pause: () => void
  resume: () => void
  stop: () => Promise<void>
}

// ─── tuning ───────────────────────────────────────────────────────────────

const HISTORY_CAP = 60
const LOG_CAP = 80
const INK_WAIT_MS = 3000
const JOB_WAIT_MS = 12000
const REGISTER_WAIT_MS = 6000
const LOCAL_PACE_MS = 900 // min interval between LOCAL jobs (no coordinator to pace us)
const LIVE_MIN_GAP_MS = 150 // min interval between LIVE job requests
const CONNECTING_GRACE_MS = 20000 // how long to wait for a dropped socket before going LOCAL
/** Cosine at/above which LOCAL mode reports two crawled pages as near-duplicates (coordinator DUP_THRESHOLD). */
const LOCAL_DUP_THRESHOLD = 0.92

/**
 * LOCAL-mode job sizes per zone (rows × cols, dim = VEC_DIM) — the same shapes
 * the coordinator issues (server/neurons/coordinator.ts JOB_ROWS / JOB_COLS).
 */
export const LOCAL_JOB_SIZES: Record<Zone, { rows: number; cols: number }> = {
  EPI: { rows: 16, cols: 512 },
  MESO: { rows: 32, cols: 1024 },
  BATHY: { rows: 64, cols: 2048 },
  ABYSSO: { rows: 128, cols: 4096 },
  HADAL: { rows: 256, cols: 8192 },
}

/**
 * Estimated INK for LOCAL work, using the coordinator's published rate
 * (server/neurons/coordinator.ts inkFor): 1 INK per 100 MFLOP, +15% per depth
 * zone, minimum 0.01. Never sent anywhere — display only, marked unverified.
 */
export function estimateInk(flops: number, zone: Zone): number {
  const zi = Math.max(0, ZONES.findIndex((z) => z.zone === zone))
  return Math.max(0.01, Math.round((flops / 1e8) * (1 + 0.15 * zi) * 100) / 100)
}

const DEVICE_ID_KEY = 'lusca.deviceId'
let deviceIdCache: string | null = null
/**
 * Stable anonymous id for this browser (localStorage, falls back to a
 * per-session id). The coordinator keys the INK ledger by it when no wallet is
 * connected, so balances survive reloads. Matches /^[A-Za-z0-9_-]{6,64}$/.
 */
export function neuronDeviceId(): string {
  if (deviceIdCache) return deviceIdCache
  let id: string | null = null
  try {
    id = localStorage.getItem(DEVICE_ID_KEY)
  } catch {
    id = null
  }
  if (!id || !/^[A-Za-z0-9_-]{6,64}$/.test(id)) {
    id = `web-${randomHex(16)}`
    try {
      localStorage.setItem(DEVICE_ID_KEY, id)
    } catch {
      /* storage unavailable: per-session id */
    }
  }
  deviceIdCache = id
  return id
}

// ─── formatting helpers ───────────────────────────────────────────────────

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}
function fmtGflop(flops: number): string {
  const g = flops / 1e9
  return g >= 10 ? g.toFixed(0) : g >= 1 ? g.toFixed(1) : g >= 0.01 ? g.toFixed(2) : g.toFixed(3)
}
function fmtMs(ms: number): string {
  return ms < 10 ? ms.toFixed(1) : ms.toFixed(0)
}
function fmtG(g: number): string {
  return g >= 100 ? Math.round(g).toLocaleString('en-US') : g.toFixed(1)
}
/** Last 4 alphanumerics: distinctive for both random ids and prefixed counters ("job0020" → "0020"). */
function shortId(id: string): string {
  const alnum = id.replace(/[^a-zA-Z0-9]/g, '')
  return (alnum || id).slice(-4)
}
function randomHex(n: number): string {
  const bytes = new Uint8Array(Math.ceil(n / 2))
  try {
    crypto.getRandomValues(bytes)
  } catch {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256)
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('').slice(0, n)
}
function trunc(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n - 1) + '…' : t
}

// ─── store ────────────────────────────────────────────────────────────────

export const useNeuron = create<NeuronState>(() => ({
  status: 'idle',
  detect: null,
  bench: null,
  benchProgress: null,
  backend: null,
  zone: null,
  neuronId: null,
  mode: 'local',
  wallet: null,
  jobs: 0,
  verified: 0,
  failed: 0,
  flops: 0,
  ink: 0,
  inkLocal: 0,
  lastJob: null,
  history: [],
  log: [],
  error: null,
  runDetect: () => detect(),
  benchmark: () => benchmark(),
  start: (opts?: NeuronStartOptions) => start(opts),
  pause: () => pause(),
  resume: () => resume(),
  stop: () => stop(),
}))

const get = () => useNeuron.getState()
const set = (p: Partial<NeuronState>) => useNeuron.setState(p)

function log(line: string) {
  const next = [line, ...get().log]
  if (next.length > LOG_CAP) next.length = LOG_CAP
  set({ log: next })
}

function pushHistory(p: NeuronHistoryPoint) {
  const h = get().history.concat(p)
  if (h.length > HISTORY_CAP) h.splice(0, h.length - HISTORY_CAP)
  set({ history: h })
}

// ─── module state (non-reactive) ──────────────────────────────────────────

let device: GPUDevice | null = null
let devicePromise: Promise<GPUDevice> | null = null
let detectedAdapterUsed = false
let kernel: SimKernel | null = null
let deviceFailures = 0
let gpuStrikes = 0

let detectPromise: Promise<GpuDetect> | null = null
let benchPromise: Promise<NeuronBench | null> | null = null

let gen = 0 // loop generation: bump to cancel the running loop
let loopGen = -1 // generation of the loop that is currently alive
let loopPromise: Promise<void> | null = null
let starting = false
let userPaused = false
let hiddenPaused = false
const cancelers = new Set<() => void>() // pending waits, resolved early by stop()/pause changes
const wakers = new Set<() => void>() // pause-gate waiters

let connEpoch = 0 // bumped on every server 'hello' (new socket ⇒ registration lost)
let regEpoch = -1 // epoch our neuronId belongs to
let errStreak = 0
let warmingUp = false // coordinator said "corpus warming up"; our request is queued server-side
let lastLiveJobAt = 0
let connectingSince = 0
let wasLiveThisSession = false

let jobWaiter: ((job: SimJob) => void) | null = null
let lateJob: SimJob | null = null
let lateJobWaker: (() => void) | null = null // cuts a LIVE backoff short when a queued job lands
const sentJobs = new Set<string>() // jobs we returned results for (ink attribution)
const creditedJobs = new Set<string>() // jobs whose INK we already counted
const recentInk = new Map<string, InkEvent>() // jobId → event (handles ink-before-wait races)
const inkWaiters = new Map<string, (ev: InkEvent) => void>()
let sessionOffs: Array<() => void> = []
let visibilityBound = false

// LOCAL-mode caches
const pageVecs = new Map<string, Float32Array>()
let randomPool: Float32Array | null = null
let localCursor = 0
let localAnnounced = false // LOCAL-mode banner logged for this stretch of local work
const loggedDupes = new Set<string>()

// Every server greeting means a (re)connected socket.
bus.on('hello', () => {
  connEpoch++
})
// INK is credited even after stop(): an event for a result we already sent may
// land a moment later (attribution via neuronId or our sent-job ids).
bus.on('ink', (m) => {
  try {
    creditInk(m.event)
  } catch {
    /* malformed event: ignore */
  }
})

function capSet<T>(s: Set<T>, max: number) {
  if (s.size <= max) return
  const drop = s.size - max
  let i = 0
  for (const v of s) {
    if (i++ >= drop) break
    s.delete(v)
  }
}

// ─── cancellable waiting ──────────────────────────────────────────────────

/**
 * Wait for a bus-driven outcome. `setup` subscribes and returns unsubscribers;
 * `kick` (optional) fires the request AFTER subscribing — if it returns false
 * the wait resolves immediately with `onKickFail`. stop() resolves pending
 * waits with `onTimeout`; callers re-check the generation after awaiting.
 */
function waitFor<R>(
  timeoutMs: number,
  onTimeout: R,
  setup: (settle: (r: R) => void) => Array<() => void>,
  kick?: () => boolean,
  onKickFail?: R,
): Promise<R> {
  return new Promise<R>((resolve) => {
    let done = false
    let offs: Array<() => void> = []
    let timer: ReturnType<typeof setTimeout> | null = null
    const settle = (r: R) => {
      if (done) return
      done = true
      if (timer !== null) clearTimeout(timer)
      cancelers.delete(cancel)
      for (const off of offs) {
        try {
          off()
        } catch {
          /* ignore */
        }
      }
      resolve(r)
    }
    const cancel = () => settle(onTimeout)
    cancelers.add(cancel)
    timer = setTimeout(cancel, timeoutMs)
    try {
      offs = setup(settle)
    } catch {
      settle(onTimeout)
      return
    }
    if (done) {
      for (const off of offs) off()
      return
    }
    if (kick) {
      let ok = false
      try {
        ok = kick()
      } catch {
        ok = false
      }
      if (!ok) settle(onKickFail ?? onTimeout)
    }
  })
}

function sleep(ms: number): Promise<void> {
  return waitFor<void>(Math.max(0, ms), undefined, () => [])
}

/** Like sleep(), but returns early if the coordinator pushes a job meanwhile. */
function sleepUntilJob(ms: number): Promise<void> {
  if (lateJob) return Promise.resolve()
  return waitFor<void>(Math.max(0, ms), undefined, (settle) => {
    lateJobWaker = () => settle(undefined)
    return [
      () => {
        lateJobWaker = null
      },
    ]
  })
}

/** "… retry in 27 s" → 27000 ms (coordinator cooldown messages), else null. */
function retryHintMs(msg: string): number | null {
  const m = /retry in (\d+)\s*s/i.exec(msg) ?? /re-register in (\d+)\s*s/i.exec(msg)
  return m ? Math.min(120000, Number(m[1]) * 1000 + 500) : null
}

/** A queued job for the current registration is waiting to be processed. */
const hasQueuedJob = () => lateJob !== null && regEpoch === connEpoch

function cancelAllWaits() {
  for (const c of [...cancelers]) c()
}

function wake() {
  for (const w of [...wakers]) w()
}

const isPaused = () => userPaused || hiddenPaused
const alive = (myGen: number) => gen === myGen

/** Resolve when not paused (or when the loop is cancelled, or a queued job must be finished). */
async function gate(myGen: number) {
  while (alive(myGen) && isPaused() && !hasQueuedJob()) {
    await new Promise<void>((r) => {
      const w = () => {
        wakers.delete(w)
        r()
      }
      wakers.add(w)
    })
  }
}

function syncRunStatus() {
  if (loopGen !== gen || !loopPromise) return
  const status: NeuronStatus = isPaused() ? 'paused' : 'running'
  if (get().status !== status) set({ status })
}

// ─── device / kernel ──────────────────────────────────────────────────────

async function ensureDevice(): Promise<GPUDevice> {
  if (device) return device
  if (devicePromise) return devicePromise
  devicePromise = (async () => {
    const det = get().detect
    const d = await acquireDevice(det && !detectedAdapterUsed ? det : null)
    detectedAdapterUsed = true
    d.lost.then(
      (info) => {
        if (device !== d) return
        device = null
        try {
          kernel?.destroy()
        } catch {
          /* ignore */
        }
        kernel = null
        if (info.reason !== 'destroyed') log(`GPU device lost (${info.message || info.reason || 'unknown'}) — will re-acquire`)
      },
      () => {},
    )
    let uncaptured = 0
    d.onuncapturederror = (ev) => {
      // Rate-limited: a broken driver can fire this per dispatch.
      if (uncaptured++ < 5) log(`GPU error: ${trunc(ev.error.message, 140)}`)
    }
    device = d
    return d
  })()
  try {
    return await devicePromise
  } finally {
    devicePromise = null
  }
}

async function ensureKernel(): Promise<SimKernel> {
  if (kernel && device && kernel.device === device) return kernel
  const d = await ensureDevice()
  try {
    kernel?.destroy()
  } catch {
    /* ignore */
  }
  kernel = new SimKernel(d)
  kernel.setThroughputHint(get().bench?.gflops ?? 0)
  return kernel
}

function switchToCpu(why: string) {
  if (get().backend === 'cpu') return
  set({ backend: 'cpu' })
  log(`switching to CPU backend — ${why}`)
}

// ─── detection & benchmark ────────────────────────────────────────────────

/** Probe WebGPU (deduplicated; safe to call repeatedly). */
export async function detect(): Promise<GpuDetect> {
  if (detectPromise) return detectPromise
  const busy = loopPromise !== null || get().status === 'benchmarking'
  if (!busy) set({ status: 'detecting', error: null })
  detectPromise = (async () => {
    const d = await detectGpu()
    detectedAdapterUsed = false
    const patch: Partial<NeuronState> = { detect: d }
    if (!busy) {
      patch.status = d.supported ? (get().bench ? 'ready' : 'idle') : 'unsupported'
      if (!get().bench) patch.backend = d.supported ? 'webgpu' : 'cpu'
    }
    set(patch)
    if (d.supported) {
      log(`detected ${d.label}${d.isFallback ? ' (software adapter — expect low throughput)' : ''} · ${d.features.includes('timestamp-query') ? 'timestamp-query' : 'wall-clock timing'}`)
    } else {
      log(`WebGPU unavailable — ${d.reason ?? 'unknown reason'} · CPU fallback: ${d.cpu.label}`)
    }
    return d
  })()
  try {
    return await detectPromise
  } finally {
    detectPromise = null
  }
}

function toNeuronBench(r: BenchResult): NeuronBench {
  return { gflops: r.gflops, runs: r.runs, n: r.n, ms: r.ms, timing: r.timing, backend: r.backend }
}

/** Run the GEMM benchmark (GPU, or CPU fallback) and set bench + zone. */
export async function benchmark(): Promise<NeuronBench | null> {
  if (loopPromise) return get().bench // never benchmark while the work loop owns the GPU
  if (benchPromise) return benchPromise
  benchPromise = (async (): Promise<NeuronBench | null> => {
    try {
      const det = get().detect ?? (await detect())
      set({ status: 'benchmarking', error: null, benchProgress: { phase: 'validate', pct: 0 } })
      const onProgress = (p: BenchProgress) => set({ benchProgress: p })
      let result: BenchResult | null = null
      if (det.supported) {
        try {
          const dev = await ensureDevice()
          log('benchmark · validating GEMM kernel against CPU, then timing N=1024 / N=2048')
          result = await runBenchmark(dev, onProgress)
          deviceFailures = 0
        } catch (e) {
          log(`GPU benchmark failed: ${trunc(errText(e), 160)} — falling back to CPU`)
          result = null
        }
      }
      if (!result) result = await cpuBenchmark(onProgress)
      const bench = toNeuronBench(result)
      const zone = zoneFor(bench.gflops)
      set({
        bench,
        zone,
        backend: bench.backend,
        status: 'ready',
        benchProgress: { phase: 'done', pct: 100, gflops: bench.gflops, n: bench.n },
      })
      kernel?.setThroughputHint(bench.gflops)
      const zoneName = ZONES.find((z) => z.zone === zone)?.name ?? zone
      log(
        `benchmark · ${fmtG(bench.gflops)} GFLOPS ${bench.backend === 'cpu' ? 'CPU' : 'FP32'} (median of ${bench.runs.length} @ N=${bench.n}, ${bench.timing}) → ${zone} · ${zoneName}`,
      )
      return bench
    } catch (e) {
      set({ status: 'error', error: `Benchmark failed: ${errText(e)}`, benchProgress: null })
      log(`benchmark error: ${trunc(errText(e), 160)}`)
      return null
    }
  })()
  try {
    return await benchPromise
  } finally {
    benchPromise = null
  }
}

// ─── compute (GPU with verification, CPU fallback) ────────────────────────

interface ComputeOut extends SimRun {
  check: SpotCheck
  backend: NeuronBackend
}

async function compute(
  myGen: number,
  a: Float32Array,
  b: Float32Array,
  rows: number,
  cols: number,
  dim: number,
  checkRows: number,
): Promise<ComputeOut> {
  const which = pickRows(rows, checkRows)
  if (get().backend === 'webgpu') {
    try {
      const k = await ensureKernel()
      if (!k.fits(rows, cols, dim)) throw new Error(`job ${rows}×${cols}×${dim} exceeds GPU limits`)
      const r = await k.run(a, b, rows, cols, dim)
      const check = spotCheck(a, b, rows, cols, dim, r, which)
      deviceFailures = 0
      if (check.passed === check.checked) {
        gpuStrikes = 0
        return { ...r, check, backend: 'webgpu' }
      }
      gpuStrikes++
      log(`GPU self-check failed ${check.checked - check.passed}/${check.checked} rows (max err ${check.maxErr.toExponential(1)}) — recomputing on CPU`)
      if (gpuStrikes >= 3) switchToCpu('GPU failed verification 3 times in a row')
    } catch (e) {
      if (!alive(myGen)) throw e
      deviceFailures++
      log(`GPU job error: ${trunc(errText(e), 140)} — using CPU for this job`)
      if (deviceFailures >= 3) switchToCpu('GPU unavailable after repeated errors')
    }
  }
  const r = await simCPU(a, b, rows, cols, dim, () => !alive(myGen))
  const check = spotCheck(a, b, rows, cols, dim, r, which)
  return { ...r, check, backend: 'cpu' }
}

// ─── INK accounting ───────────────────────────────────────────────────────

function creditInk(ev: InkEvent) {
  const mine = (get().neuronId !== null && ev.neuronId === get().neuronId) || sentJobs.has(ev.jobId)
  if (!mine) return
  recentInk.set(ev.jobId, ev)
  if (recentInk.size > 200) {
    const first = recentInk.keys().next().value
    if (first !== undefined) recentInk.delete(first)
  }
  if (!creditedJobs.has(ev.jobId)) {
    creditedJobs.add(ev.jobId)
    capSet(creditedJobs, 1000)
    const s = get()
    const ink = Number.isFinite(ev.ink) ? ev.ink : 0
    set({
      ink: s.ink + ink,
      verified: s.verified + (ev.verified ? 1 : 0),
      failed: s.failed + (ev.verified ? 0 : 1),
    })
    // Patch the history point if the event arrived after we stopped waiting.
    const h = get().history
    const i = h.findIndex((p) => p.id === ev.jobId)
    if (i >= 0 && h[i].ink !== ink) {
      const next = h.slice()
      next[i] = { ...h[i], ink, verified: ev.verified }
      set({ history: next })
    }
  }
  const w = inkWaiters.get(ev.jobId)
  if (w) w(ev)
}

/** Our INK event for `jobId`, 'expired' if the coordinator says the result was stale, or null on timeout. */
function waitInk(jobId: string): Promise<InkEvent | 'expired' | null> {
  const seen = recentInk.get(jobId)
  if (seen) return Promise.resolve(seen)
  return waitFor<InkEvent | 'expired' | null>(INK_WAIT_MS, null, (settle) => {
    inkWaiters.set(jobId, settle)
    const offErr = bus.on('error', (m) => {
      if (/expired job/i.test(m.msg)) settle('expired')
    })
    return [() => inkWaiters.delete(jobId), offErr]
  })
}

// ─── LIVE mode ────────────────────────────────────────────────────────────

function backoffMs(): number {
  const base = Math.min(15000, 1500 * 2 ** Math.max(0, errStreak - 1))
  return Math.round(base * (0.8 + Math.random() * 0.4))
}

function adapterRecord(): Record<string, string> {
  const s = get()
  const d = s.detect
  const rec: Record<string, string> = {
    backend: s.backend ?? 'cpu',
    vendor: d?.info.vendor ?? '',
    architecture: d?.info.architecture ?? '',
    device: d?.info.device ?? '',
    description: d?.info.description ?? '',
    fallback: String(d?.isFallback ?? false),
    cores: String(d?.cpu.cores ?? ''),
    timing: s.bench?.timing ?? '',
    deviceId: neuronDeviceId(),
  }
  return rec
}

function neuronLabel(): string {
  const s = get()
  const d = s.detect
  if (s.backend === 'cpu' || !d?.supported) return d?.cpu.label ?? 'CPU'
  return d.label
}

type RegisterOutcome = { kind: 'ok'; neuron: NeuronInfo } | { kind: 'error'; msg: string } | { kind: 'timeout' }

async function register(myGen: number): Promise<boolean> {
  const s = get()
  const zone = s.zone ?? 'EPI'
  const gflops = s.bench?.gflops ?? 0
  const res = await waitFor<RegisterOutcome>(
    REGISTER_WAIT_MS,
    { kind: 'timeout' },
    (settle) => [
      bus.on('neuron.ok', (m) => settle({ kind: 'ok', neuron: m.neuron })),
      bus.on('error', (m) => settle({ kind: 'error', msg: m.msg })),
    ],
    () =>
      send({
        t: 'neuron.register',
        label: neuronLabel(),
        zone,
        gflops: Math.round(gflops * 10) / 10,
        kind: 'browser',
        wallet: s.wallet,
        adapter: adapterRecord(),
      }),
    { kind: 'error', msg: 'socket not open' },
  )
  if (!alive(myGen)) return false
  if (res.kind === 'ok') {
    regEpoch = connEpoch
    errStreak = 0
    lateJob = null // anything queued belonged to a previous registration
    set({ neuronId: res.neuron.id })
    log(`registered neuron ${shortId(res.neuron.id)} · ${neuronLabel()} · ${zone} · ${fmtG(gflops)} GFLOPS${s.wallet ? ` · wallet ${s.wallet.slice(0, 4)}…${s.wallet.slice(-4)}` : ''}`)
    return true
  }
  errStreak++
  const wait = (res.kind === 'error' ? retryHintMs(res.msg) : null) ?? backoffMs()
  log(`registration ${res.kind === 'timeout' ? 'timed out' : `refused: ${trunc(res.msg, 120)}`} — retry in ${Math.round(wait / 1000)} s`)
  await sleep(wait)
  return false
}

type JobOutcome = { kind: 'job'; job: SimJob } | { kind: 'error'; msg: string } | { kind: 'timeout' }

function requestJob(): Promise<JobOutcome> {
  if (lateJob) {
    // Always answer a queued job, however old: an unanswered job counts as a
    // failure server-side, while a late answer is merely "stale". (No age check
    // on issuedAt either — it is server time and client clocks drift.)
    const j = lateJob
    lateJob = null
    return Promise.resolve({ kind: 'job', job: j })
  }
  return waitFor<JobOutcome>(
    JOB_WAIT_MS,
    { kind: 'timeout' },
    (settle) => {
      jobWaiter = (job) => settle({ kind: 'job', job })
      const offErr = bus.on('error', (m) => {
        // A stale-result notice refers to an earlier job, not this request.
        if (/expired job/i.test(m.msg)) return
        settle({ kind: 'error', msg: m.msg })
      })
      return [
        offErr,
        () => {
          jobWaiter = null
        },
      ]
    },
    () => send({ t: 'job.request' }),
    { kind: 'error', msg: 'socket not open' },
  )
}

function decodeJob(job: SimJob): { a: Float32Array; b: Float32Array } {
  if (job.kind !== 'simmatrix') throw new Error(`unknown job kind '${String(job.kind)}'`)
  const { rows, cols, dim } = job
  const okInt = (x: unknown) => typeof x === 'number' && Number.isInteger(x) && x >= 0
  if (!okInt(rows) || !okInt(cols) || !okInt(dim) || dim === 0) throw new Error(`bad job shape ${rows}×${cols}×${dim}`)
  const a = b64ToF32(job.a)
  const b = b64ToF32(job.b)
  if (a.length < rows * dim) throw new Error(`job A has ${a.length} floats, expected ${rows * dim}`)
  if (b.length < cols * dim) throw new Error(`job B has ${b.length} floats, expected ${cols * dim}`)
  return { a, b }
}

async function liveStep(myGen: number) {
  if (get().mode !== 'live') {
    set({ mode: 'live' })
    log('coordinator online — LIVE mode: real dedupe jobs, server-verified INK')
  }
  wasLiveThisSession = true
  if (regEpoch !== connEpoch || !get().neuronId) {
    if (get().neuronId) set({ neuronId: null })
    const ok = await register(myGen)
    if (!ok) return
  }

  const gap = LIVE_MIN_GAP_MS - (performance.now() - lastLiveJobAt)
  if (gap > 0 && !hasQueuedJob()) await sleep(gap)
  if (!alive(myGen)) return
  await gate(myGen)
  if (!alive(myGen)) return
  if (isPaused() && !hasQueuedJob()) return // paused meanwhile: do not ask for new work

  const out = await requestJob()
  if (!alive(myGen)) return // stopped while waiting (a job assigned now expires server-side)
  if (out.kind === 'timeout') {
    // The coordinator keeps the request queued (e.g. while the corpus warms up);
    // re-sending job.request is idempotent, and a pushed job ends the wait early.
    errStreak++
    const wait = backoffMs()
    if (!warmingUp) log(`no job from coordinator within ${JOB_WAIT_MS / 1000} s — retry in ${Math.round(wait / 1000)} s`)
    await sleepUntilJob(wait)
    return
  }
  if (out.kind === 'error') {
    if (/warming up/i.test(out.msg)) {
      // Not a failure: the request stays queued server-side and the job follows
      // automatically once the corpus has vectors.
      if (!warmingUp) log(`coordinator: ${trunc(out.msg, 80)} — request queued, waiting for the first job`)
      warmingUp = true
      await sleepUntilJob(JOB_WAIT_MS)
      return
    }
    errStreak++
    if (/regist|unknown neuron|not a neuron/i.test(out.msg)) regEpoch = -1
    const wait = retryHintMs(out.msg) ?? backoffMs()
    log(`coordinator: ${trunc(out.msg, 120)} — retry in ${Math.round(wait / 1000)} s`)
    await sleep(wait)
    return
  }
  warmingUp = false

  const job = out.job
  lastLiveJobAt = performance.now()
  let decoded: { a: Float32Array; b: Float32Array }
  try {
    decoded = decodeJob(job)
  } catch (e) {
    errStreak++
    log(`job ${shortId(job.id)} rejected locally: ${trunc(errText(e), 120)}`)
    await sleep(backoffMs())
    return
  }
  const { rows, cols, dim } = job
  const res = await compute(myGen, decoded.a, decoded.b, rows, cols, dim, 1)
  if (!alive(myGen)) return
  const flops = Number.isFinite(job.flops) && job.flops > 0 ? job.flops : 2 * rows * cols * dim

  if (regEpoch !== connEpoch) {
    // The socket reconnected while we computed: this job died with the old
    // connection, and the next iteration re-registers.
    log(`job ${shortId(job.id)} computed, but the connection was replaced meanwhile — re-registering`)
    return
  }
  sentJobs.add(job.id)
  capSet(sentJobs, 1000)
  const ok = send({ t: 'job.result', result: { id: job.id, best: res.best, sim: res.sim, ms: Math.round(res.ms * 100) / 100 } })
  if (!ok) {
    log(`job ${shortId(job.id)} computed but the socket closed before the result could be sent`)
    return
  }
  errStreak = 0
  const gflopsEff = flops / (Math.max(res.ms, 0.001) * 1e6)
  const s = get()
  set({
    jobs: s.jobs + 1,
    flops: s.flops + flops,
    lastJob: { id: job.id, rows, cols, dim, ms: res.ms, gflopsEff },
  })

  const ev = await waitInk(job.id)
  const shape = `${rows}×${cols}×${dim}`
  const head = `job ${shortId(job.id)} · ${shape} · ${fmtGflop(flops)} GFLOP · ${fmtMs(res.ms)} ms${res.backend === 'cpu' ? ' (cpu)' : ''}`
  if (ev === 'expired') {
    pushHistory({ ts: Date.now(), ms: res.ms, gflopsEff, ink: 0, verified: false, id: job.id, local: false })
    log(`${head} · result arrived after the job expired (no INK)`)
  } else if (ev) {
    pushHistory({ ts: Date.now(), ms: res.ms, gflopsEff, ink: ev.ink, verified: ev.verified, id: job.id, local: false })
    log(ev.verified ? `${head} · verified +${ev.ink.toFixed(2)} INK` : `${head} · rejected${ev.reason ? ` (${trunc(ev.reason, 60)})` : ''}`)
  } else {
    pushHistory({ ts: Date.now(), ms: res.ms, gflopsEff, ink: 0, verified: false, id: job.id, local: false })
    if (alive(myGen)) log(`${head} · sent, awaiting verification`)
  }
}

// ─── LOCAL mode ───────────────────────────────────────────────────────────

/** Fill `out` (n×dim at offset) with random unit vectors (Box–Muller gaussians, normalised). */
function fillRandomUnit(out: Float32Array, offset: number, n: number, dim: number) {
  for (let i = 0; i < n; i++) {
    const o = offset + i * dim
    let norm = 0
    for (let k = 0; k < dim; k += 2) {
      const u = Math.random() || 1e-12
      const v = Math.random()
      const r = Math.sqrt(-2 * Math.log(u))
      const x = r * Math.cos(2 * Math.PI * v)
      const y = r * Math.sin(2 * Math.PI * v)
      out[o + k] = x
      norm += x * x
      if (k + 1 < dim) {
        out[o + k + 1] = y
        norm += y * y
      }
    }
    const inv = 1 / (Math.sqrt(norm) || 1)
    for (let k = 0; k < dim; k++) out[o + k] *= inv
  }
}

function pageVector(id: string, text: string): Float32Array {
  let v = pageVecs.get(id)
  if (!v) {
    v = vectorize(text, VEC_DIM)
    pageVecs.set(id, v)
    if (pageVecs.size > 2000) {
      const first = pageVecs.keys().next().value
      if (first !== undefined) pageVecs.delete(first)
    }
  }
  return v
}

interface LocalJob {
  id: string
  a: Float32Array
  b: Float32Array
  rows: number
  cols: number
  dim: number
  realRows: number
  realCols: number
  rowTitles: string[]
  colTitles: string[]
  rowIds: string[]
  colIds: string[]
}

function buildLocalJob(zone: Zone): LocalJob {
  const dim = VEC_DIM
  const { rows, cols } = LOCAL_JOB_SIZES[zone]
  const pages = useLive.getState().pages.filter((p) => (p.title || p.excerpt || '').trim().length > 0)
  const a = new Float32Array(rows * dim)
  const b = new Float32Array(cols * dim)

  // Rows: a rotating window over the real pages, so successive jobs cover the corpus.
  const rowIds: string[] = []
  const rowTitles: string[] = []
  const used = new Set<string>()
  // Rows get at most half of the real pages so there are always real columns to
  // match them against (that is where genuine near-duplicates show up).
  const nRows = Math.min(rows, Math.floor(pages.length / 2))
  if (pages.length) localCursor %= pages.length
  for (let i = 0; i < nRows; i++) {
    const p = pages[(localCursor + i) % pages.length]
    a.set(pageVector(p.id, `${p.title}\n${p.excerpt}`), i * dim)
    rowIds.push(p.id)
    rowTitles.push(p.title || p.url)
    used.add(p.id)
  }
  localCursor += nRows
  if (nRows < rows) fillRandomUnit(a, nRows * dim, rows - nRows, dim)

  // Cols: every other real page, then a random unit-vector pool.
  const colIds: string[] = []
  const colTitles: string[] = []
  let nCols = 0
  for (const p of pages) {
    if (nCols >= cols) break
    if (used.has(p.id)) continue
    b.set(pageVector(p.id, `${p.title}\n${p.excerpt}`), nCols * dim)
    colIds.push(p.id)
    colTitles.push(p.title || p.url)
    nCols++
  }
  if (nCols < cols) {
    const need = cols * dim
    if (!randomPool || randomPool.length < need) {
      const pool = new Float32Array(need)
      fillRandomUnit(pool, 0, cols, dim)
      randomPool = pool
    } else {
      // Refresh a slice each job so the padding is not static.
      const refresh = Math.min(64, cols)
      const at = Math.floor(Math.random() * (cols - refresh + 1))
      fillRandomUnit(randomPool, at * dim, refresh, dim)
    }
    b.set(randomPool.subarray(nCols * dim, need), nCols * dim)
  }
  return { id: randomHex(8), a, b, rows, cols, dim, realRows: nRows, realCols: nCols, rowTitles, colTitles, rowIds, colIds }
}

async function localStep(myGen: number) {
  const s0 = get()
  if (!localAnnounced || s0.mode !== 'local') {
    localAnnounced = true
    // Any server registration died with the socket.
    set({ mode: 'local', neuronId: null })
    regEpoch = -1
    const conn = useLive.getState().conn
    log(
      `no coordinator (${conn}) — LOCAL mode: jobs built from real crawled text in this tab, self-verified on the CPU; INK shown is an unverified estimate`,
    )
  }
  const t0 = performance.now()
  const zone = s0.zone ?? 'EPI'
  const job = buildLocalJob(zone)
  const res = await compute(myGen, job.a, job.b, job.rows, job.cols, job.dim, 4)
  if (!alive(myGen)) return

  const flops = 2 * job.rows * job.cols * job.dim
  const gflopsEff = flops / (Math.max(res.ms, 0.001) * 1e6)
  const ok = res.check.passed === res.check.checked
  const ink = ok ? estimateInk(flops, zone) : 0
  const s = get()
  set({
    jobs: s.jobs + 1,
    flops: s.flops + flops,
    verified: s.verified + (ok ? 1 : 0),
    failed: s.failed + (ok ? 0 : 1),
    ink: s.ink + ink,
    inkLocal: s.inkLocal + ink,
    lastJob: { id: job.id, rows: job.rows, cols: job.cols, dim: job.dim, ms: res.ms, gflopsEff },
  })
  pushHistory({ ts: Date.now(), ms: res.ms, gflopsEff, ink, verified: ok, id: job.id, local: true })
  const real = job.realRows ? ` · ${job.realRows} real pages vs ${job.realCols}` : ' · no crawled pages yet (random vectors)'
  log(
    `local ${shortId(job.id)} · ${job.rows}×${job.cols}×${job.dim} · ${fmtGflop(flops)} GFLOP · ${fmtMs(res.ms)} ms${res.backend === 'cpu' ? ' (cpu)' : ''} · self-check ${res.check.passed}/${res.check.checked}${real} · ${ok ? `+${ink.toFixed(2)} INK (unverified est.)` : 'no INK'}`,
  )

  // Surface real semantic near-duplicates found among crawled pages.
  let bestRow = -1
  let bestSim = LOCAL_DUP_THRESHOLD
  for (let r = 0; r < job.realRows; r++) {
    const c = res.best[r]
    if (c >= 0 && c < job.realCols && res.sim[r] > bestSim) {
      const key = [job.rowIds[r], job.colIds[c]].sort().join('|')
      if (loggedDupes.has(key)) continue
      bestSim = res.sim[r]
      bestRow = r
    }
  }
  if (bestRow >= 0) {
    const c = res.best[bestRow]
    loggedDupes.add([job.rowIds[bestRow], job.colIds[c]].sort().join('|'))
    capSet(loggedDupes, 500)
    log(`near-duplicate ${bestSim.toFixed(3)} · "${trunc(job.rowTitles[bestRow], 48)}" ≈ "${trunc(job.colTitles[c], 48)}"`)
  }

  const rest = LOCAL_PACE_MS - (performance.now() - t0)
  if (rest > 0) await sleep(rest)
}
// ─── the loop ─────────────────────────────────────────────────────────────

async function runLoop(myGen: number) {
  let waitingLogged = false
  while (alive(myGen)) {
    await gate(myGen) // returns early when a queued LIVE job must be finished
    if (!alive(myGen)) break
    try {
      const conn = useLive.getState().conn
      if (conn === 'live') {
        connectingSince = 0
        waitingLogged = false
        await liveStep(myGen)
      } else if (conn === 'connecting') {
        // Socket handshake in progress (first load) or reconnecting after a drop:
        // give it a grace period before doing unverified LOCAL work.
        if (!connectingSince) connectingSince = performance.now()
        const grace = wasLiveThisSession ? CONNECTING_GRACE_MS : 4000
        if (performance.now() - connectingSince < grace) {
          if (!waitingLogged) {
            waitingLogged = true
            log(wasLiveThisSession ? 'connection to coordinator lost — waiting for it to come back…' : 'connecting to coordinator…')
          }
          await sleep(500)
        } else {
          await localStep(myGen)
        }
      } else {
        connectingSince = 0
        waitingLogged = false
        if (get().mode === 'live') localAnnounced = false
        await localStep(myGen)
      }
    } catch (e) {
      if (!alive(myGen)) break
      errStreak++
      log(`neuron error: ${trunc(errText(e), 160)}`)
      await sleep(backoffMs())
    }
  }
}

function onVisibility() {
  if (typeof document === 'undefined') return
  if (document.hidden) {
    if (!hiddenPaused && loopPromise && loopGen === gen) {
      hiddenPaused = true
      syncRunStatus()
      log('tab hidden — pausing neuron')
    }
  } else if (hiddenPaused) {
    hiddenPaused = false
    syncRunStatus()
    wake()
    if (!userPaused) log('tab visible — resuming')
  }
}

function attachSession() {
  detachSession()
  sessionOffs = [
    bus.on('job', (m) => {
      if (jobWaiter) {
        jobWaiter(m.job)
        return
      }
      // Unsolicited / late job (e.g. queued by the coordinator after "corpus
      // warming up"): keep it, and wake the loop — even when paused, in-flight
      // work is finished so the coordinator does not time it out as a failure.
      lateJob = m.job
      lateJobWaker?.()
      wake()
    }),
  ]
  if (typeof document !== 'undefined' && !visibilityBound) {
    document.addEventListener('visibilitychange', onVisibility)
    visibilityBound = true
  }
}

function detachSession() {
  for (const off of sessionOffs) {
    try {
      off()
    } catch {
      /* ignore */
    }
  }
  sessionOffs = []
  if (typeof document !== 'undefined' && visibilityBound) {
    document.removeEventListener('visibilitychange', onVisibility)
    visibilityBound = false
  }
}

// ─── controller ───────────────────────────────────────────────────────────

/** Start contributing. Benchmarks first if needed. No-op if already running. */
export async function start(opts: NeuronStartOptions = {}): Promise<void> {
  if (starting) return
  if (loopPromise && loopGen === gen) return // already running
  starting = true
  try {
    // A previous loop may still be winding down (stop() then start()): let it finish.
    if (loopPromise) await loopPromise.catch(() => {})
    if (loopPromise) return
    const genAtCall = gen
    if (!get().bench) {
      const b = await benchmark()
      if (!b) return
    }
    if (gen !== genAtCall) return // stop() was called while we were benchmarking
    let wallet: string | null = opts.wallet !== undefined ? opts.wallet : null
    if (opts.wallet === undefined) {
      try {
        wallet = useWallet.getState().address
      } catch {
        wallet = null
      }
    }
    const myGen = ++gen
    loopGen = myGen
    userPaused = false
    hiddenPaused = typeof document !== 'undefined' && document.hidden
    errStreak = 0
    warmingUp = false
    lateJob = null
    connectingSince = 0
    wasLiveThisSession = false
    localAnnounced = false
    gpuStrikes = 0
    regEpoch = -1
    attachSession()
    const conn = useLive.getState().conn
    set({
      status: hiddenPaused ? 'paused' : 'running',
      wallet,
      mode: conn === 'live' ? 'live' : 'local',
      neuronId: null,
      error: null,
    })
    log(`neuron starting · ${neuronLabel()} · ${get().zone ?? 'EPI'} · ${get().backend === 'cpu' ? 'CPU backend' : 'WebGPU backend'}`)
    if (hiddenPaused) log('tab is hidden — the neuron starts working when it becomes visible')
    const p: Promise<void> = runLoop(myGen)
      .catch((e) => {
        set({ status: 'error', error: `Neuron loop crashed: ${errText(e)}` })
        log(`neuron loop crashed: ${trunc(errText(e), 160)}`)
      })
      .finally(() => {
        if (loopPromise === p) loopPromise = null
        if (loopGen === myGen) loopGen = -1
      })
    loopPromise = p
  } finally {
    starting = false
  }
}

/** Pause after the in-flight job completes. */
export function pause() {
  if (!loopPromise || loopGen !== gen || userPaused) return
  userPaused = true
  syncRunStatus()
  log('paused')
}

export function resume() {
  if (!loopPromise || loopGen !== gen || !userPaused) return
  userPaused = false
  syncRunStatus()
  wake()
  log(hiddenPaused ? 'resumed (will start when the tab is visible)' : 'resumed')
}

/** Stop the loop, tell the coordinator we are leaving, keep the benchmark. */
export async function stop(): Promise<void> {
  gen++ // invalidates the running loop (and a start() that is still benchmarking)
  const p = loopPromise
  if (!p) {
    cancelAllWaits()
    const s = get().status
    if (s === 'running' || s === 'paused') set({ status: get().bench ? 'ready' : 'idle' })
    return
  }
  userPaused = false
  hiddenPaused = false
  cancelAllWaits()
  wake()
  if (get().neuronId && regEpoch === connEpoch && useLive.getState().conn === 'live') {
    try {
      send({ t: 'neuron.leave' })
    } catch {
      /* ignore */
    }
  }
  regEpoch = -1
  detachSession()
  set({ status: get().bench ? 'ready' : 'idle', neuronId: null })
  log('neuron stopped')
  try {
    await p
  } catch {
    /* already handled */
  }
}

/** Namespaced controller, for call sites that prefer `neuron.start()`. */
export const neuron = { detect, benchmark, start, pause, resume, stop }
