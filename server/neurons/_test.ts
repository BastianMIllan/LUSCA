// Self-checks for the neuron coordinator and the hub.
//
//   npx tsx server/neurons/_test.ts        unit + coordinator integration
//   npx tsx server/neurons/_test.ts e2e    + full HTTP/WS run against stub modules
//
// Exits non-zero on the first failed assertion.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { WebSocket } from 'ws'
import { bestMatchesCPU, VEC_DIM } from '../../shared/vectorize.ts'
import { b64ToF32, f32ToB64 } from '../../shared/b64.ts'
import type { AgentInfo, Hello, InkEvent, NeuronInfo, ServerMsg, SimJob } from '../../shared/protocol.ts'
import type { NeuronConn } from '../contracts.ts'
import { zoneFor } from '../../shared/protocol.ts'
import {
  bonusZoneFor,
  createCoordinator,
  encodeF32,
  inkFor,
  measuredGflops,
  pickCheckRows,
  validateResultShape,
  verifySimResult,
  type VerifiableJob,
} from './coordinator.ts'
import { createStubCrawler, createStubTrainer } from './_stubs.ts'

let passed = 0
function ok(cond: unknown, what: string): asserts cond {
  if (!cond) {
    console.error(`FAIL  ${what}`)
    process.exit(1)
  }
  passed++
  console.log(`ok    ${what}`)
}

// Coordinator timers are unref'd (they must not hold a server open); keep the loop alive while testing.
const keepAlive = setInterval(() => undefined, 1000)

function randUnit(n: number, dim: number, seed: number): Float32Array {
  let s = seed
  const r = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296) * 2 - 1
  const out = new Float32Array(n * dim)
  for (let i = 0; i < n; i++) {
    let norm = 0
    for (let k = 0; k < dim; k++) norm += (out[i * dim + k] = r()) ** 2
    norm = Math.sqrt(norm)
    for (let k = 0; k < dim; k++) out[i * dim + k] /= norm
  }
  return out
}

function solve(job: VerifiableJob) {
  const ref = bestMatchesCPU(job.a, job.b, job.rows, job.cols, job.dim)
  return { best: ref.best.slice(), sim: ref.sim.slice() }
}

// ─── 1. pure verification ───────────────────────────────────────────────────

function unit() {
  const dim = VEC_DIM
  const rows = 12
  const cols = 300
  const job: VerifiableJob = { a: randUnit(rows, dim, 1), b: randUnit(cols, dim, 2), rows, cols, dim }
  const all = Array.from({ length: rows }, (_, i) => i)
  const good = solve(job)

  ok(validateResultShape({ id: 'x', ...good, ms: 3 }, rows, cols) === null, 'shape: correct result validates')
  ok(verifySimResult(job, good, all).ok, 'verify: exact CPU result passes (all rows)')
  ok(verifySimResult(job, good, pickCheckRows(rows)).checked === 4, 'verify: spot-check uses 4 rows when rows > 4')
  ok(pickCheckRows(3).length === 3, 'pickCheckRows: all rows when rows <= 4')
  ok(new Set(pickCheckRows(1000)).size === 4, 'pickCheckRows: 4 distinct rows')

  // f32 GPU rounding noise well inside the tolerance still passes
  const noisy = { best: good.best.slice(), sim: good.sim.map((s) => Math.fround(s) + 4e-4) }
  ok(verifySimResult(job, noisy, all).ok, 'verify: sims within 2e-3 pass')

  // corrupt one similarity
  const badSim = { best: good.best.slice(), sim: good.sim.slice() }
  badSim.sim[7] += 0.21
  const v1 = verifySimResult(job, badSim, all)
  ok(!v1.ok && v1.failRow === 7 && Math.abs(v1.delta - 0.21) < 1e-6, 'verify: corrupted sim fails on row 7 with Δ 0.21')

  // claim a different (non-tied) best index but keep the right sim value
  const badIdx = { best: good.best.slice(), sim: good.sim.slice() }
  badIdx.best[3] = (badIdx.best[3] + 1) % cols
  ok(!verifySimResult(job, badIdx, all).ok, 'verify: wrong best index fails')

  // NaN never passes
  const nan = { best: good.best.slice(), sim: good.sim.slice() }
  nan.sim[0] = Number.NaN
  ok(!verifySimResult(job, nan, all).ok, 'verify: NaN similarity fails')

  // ties: duplicate a column so two indices share the best similarity
  const b2 = new Float32Array(job.b)
  const tieRow = 5
  const tBest = good.best[tieRow]
  const other = (tBest + 17) % cols
  b2.set(job.b.subarray(tBest * dim, (tBest + 1) * dim), other * dim)
  const tieJob = { ...job, b: b2 }
  const tieRes = solve(tieJob)
  const alt = { best: tieRes.best.slice(), sim: tieRes.sim.slice() }
  alt.best[tieRow] = tieRes.best[tieRow] === tBest ? other : tBest
  ok(verifySimResult(tieJob, alt, all).ok, 'verify: tied best index (either duplicate column) passes')

  // shape errors
  ok(validateResultShape({ best: good.best.slice(1), sim: good.sim }, rows, cols) !== null, 'shape: wrong row count rejected')
  ok(validateResultShape({ best: good.best.map(() => cols), sim: good.sim }, rows, cols) !== null, 'shape: out-of-range index rejected')
  ok(validateResultShape({ best: good.best.map(() => 1.5), sim: good.sim }, rows, cols) !== null, 'shape: fractional index rejected')
  ok(validateResultShape({ best: good.best, sim: good.sim.map(() => 'x') }, rows, cols) !== null, 'shape: non-numeric sim rejected')
  ok(validateResultShape(null, rows, cols) !== null, 'shape: null rejected')

  // encoding parity with the shared helper (the neuron decodes with b64ToF32)
  const enc = randUnit(64, dim, 9)
  ok(encodeF32(enc) === f32ToB64(enc), 'encodeF32 is byte-identical to f32ToB64')
  const round = b64ToF32(encodeF32(enc.subarray(dim, 3 * dim)))
  ok(round.length === 2 * dim && round[0] === enc[dim], 'encodeF32 respects subarray offsets')

  ok(inkFor(2 * 16 * 512 * 256, 0) === 0.04, 'ink: EPI full job = 0.04')
  ok(inkFor(2 * 256 * 8192 * 256, 4) === 17.18, 'ink: HADAL full job = 17.18')
  ok(inkFor(10, 0) === 0.01, 'ink: verified work earns at least 0.01')

  // INK bonus zone: claimed is only an upper bound; MESO cap until 3 jobs are measured
  ok(bonusZoneFor(200_000, 0, 0) === 'MESO', 'bonus zone: unmeasured HADAL claim capped at MESO')
  ok(bonusZoneFor(50, 0, 0) === 'EPI', 'bonus zone: unmeasured EPI claim stays EPI')
  ok(bonusZoneFor(200_000, 5, 3) === zoneFor(200_000), 'bonus zone: proven GPU speed on large jobs -> claimed zone')
  ok(bonusZoneFor(200_000, 1.5, 3) === 'MESO', 'bonus zone: CPU-like speed on large jobs -> capped at MESO')
  ok(bonusZoneFor(200_000, 5, 1) === 'MESO', 'bonus zone: too few large jobs -> capped at MESO')
  ok(bonusZoneFor(2_000, 1_000, 3) === zoneFor(2_000), 'bonus zone: never above the claim')
  ok(Math.abs(measuredGflops(2e9, 1000) - 2) < 1e-9, 'measured GFLOPS = flops / (rtt ms x 1e6)')
}

function sameVec(a: Float32Array, ai: number, b: Float32Array, bi: number, dim: number): boolean {
  for (let k = 0; k < dim; k++) if (a[ai * dim + k] !== b[bi * dim + k]) return false
  return true
}

/** No row vector of the job appears among its columns (a page is never compared with itself). */
function rowsNotInCols(j: VerifiableJob): boolean {
  for (let r = 0; r < j.rows; r++) for (let c = 0; c < j.cols; c++) if (sameVec(j.a, r, j.b, c, j.dim)) return false
  return true
}

// ─── 2. coordinator over a fake connection ──────────────────────────────────

interface FakeConn extends NeuronConn {
  inbox: ServerMsg[]
  next<T extends ServerMsg['t']>(t: T, timeoutMs?: number): Promise<Extract<ServerMsg, { t: T }>>
  /** First message of any of the given types (one waiter, removed when it settles). */
  nextOf(ts: ServerMsg['t'][], timeoutMs?: number): Promise<ServerMsg>
}

function fakeConn(id: string): FakeConn {
  const inbox: ServerMsg[] = []
  const waiters: { ts: string[]; resolve: (m: ServerMsg) => void }[] = []
  const nextOf = (ts: string[], timeoutMs = 5000): Promise<ServerMsg> => {
    const i = inbox.findIndex((m) => ts.includes(m.t))
    if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0])
    return new Promise((resolve, reject) => {
      const w = { ts, resolve: (m: ServerMsg) => (clearTimeout(timer), resolve(m)) }
      const timer = setTimeout(() => {
        const k = waiters.indexOf(w)
        if (k >= 0) waiters.splice(k, 1)
        reject(new Error(`timeout waiting for ${ts.join('|')}`))
      }, timeoutMs)
      waiters.push(w)
    })
  }
  return {
    id,
    inbox,
    send(msg) {
      const w = waiters.findIndex((x) => x.ts.includes(msg.t))
      if (w >= 0) waiters.splice(w, 1)[0].resolve(msg)
      else inbox.push(msg)
    },
    nextOf,
    next(t, timeoutMs = 5000) {
      return nextOf([t], timeoutMs) as never
    },
  }
}

function decodeJob(job: SimJob): VerifiableJob {
  return { a: b64ToF32(job.a), b: b64ToF32(job.b), rows: job.rows, cols: job.cols, dim: job.dim }
}

async function coordinatorFlow() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lusca-coord-'))
  const crawler = createStubCrawler({ initialPages: 0 })
  const broadcasts: ServerMsg[] = []
  const coord = createCoordinator({ crawler, emit: (m) => broadcasts.push(m), dataDir, log: () => undefined })
  const conn = fakeConn('neuron-test-1')
  const inks = () => broadcasts.filter((m): m is { t: 'ink'; event: InkEvent } => m.t === 'ink').map((m) => m.event)

  coord.handle(conn, { t: 'job.request' })
  ok((await conn.next('error')).msg.includes('register'), 'job.request before register → error')

  coord.handle(conn, { t: 'neuron.register', label: 'Test GPU', zone: 'HADAL', gflops: 50, kind: 'browser', wallet: 'So1anaWa11etAddre55xxxxxxxxxxxxxxxxxxxx', adapter: { vendor: 'test' } })
  const reg = await conn.next('neuron.ok')
  ok(reg.neuron.zone === 'EPI' && reg.neuron.gflops === 50, 'register: zone re-derived from gflops (client claimed HADAL)')
  ok(coord.stats().neurons === 1 && coord.stats().gflops === 50, 'stats: 1 neuron, 50 GFLOPS')
  ok(coord.balance('So1anaWa11etAddre55xxxxxxxxxxxxxxxxxxxx') === null, 'no ledger account is created at register (only on the first verified job)')

  // empty corpus → warm-up error, then the job arrives on its own once pages exist
  coord.handle(conn, { t: 'job.request' })
  ok((await conn.next('error')).msg === 'corpus warming up', 'empty corpus → "corpus warming up"')
  crawler.addPages(5)
  const small = (await conn.next('job', 6000)).job
  ok(small.rows >= 1 && small.cols >= 1 && small.rows <= 4 && small.cols <= 4, `small corpus (5) -> job of whatever exists (rows ${small.rows}, cols ${small.cols})`)
  ok(rowsNotInCols(decodeJob(small)), 'row pages are excluded from the column block')
  ok(small.rowIds.every((id, i) => id === `r${i}`) && small.colIds.every((id, i) => id === `c${i}`), 'wire carries positional placeholders, not page ids')
  coord.handle(conn, { t: 'job.result', result: { id: small.id, ...solve(decodeJob(small)), ms: 1 } })
  ok(inks().at(-1)?.verified === true, 'small job verified')
  ok((coord.balance('So1anaWa11etAddre55xxxxxxxxxxxxxxxxxxxx')?.ink ?? 0) > 0, 'ledger account created on the first verified job')

  crawler.addPages(700) // includes planted near-duplicates
  let t0 = Date.now()
  coord.handle(conn, { t: 'job.request' })
  const j1 = (await conn.next('job')).job
  ok(j1.rows === 16 && j1.cols === 512 && j1.flops === 2 * 16 * 512 * 256, 'EPI job: 16 × 512 × 256')
  ok(j1.a.length === Math.ceil((16 * 256 * 4) / 3) * 4, 'job.a is base64 of rows*dim float32')
  coord.handle(conn, { t: 'job.result', result: { id: j1.id, ...solve(decodeJob(j1)), ms: 12 } })
  let ev = inks().at(-1)!
  ok(ev.verified && ev.ink === 0.04 && /^verified 4\/4 rows · 0\.004 GFLOP · 12 ms$/.test(ev.reason), `verified job → ink 0.04 ("${ev.reason}")`)

  // min spacing between jobs
  t0 = Date.now()
  coord.handle(conn, { t: 'job.request' })
  const j2 = (await conn.next('job')).job
  ok(Date.now() - t0 >= 100, `≥120 ms between jobs (waited ${Date.now() - t0} ms)`)
  const d1 = decodeJob(j1)
  const d2 = decodeJob(j2)
  const sameRows = j2.rows === j1.rows && Array.from({ length: j1.rows }, (_, r) => sameVec(d1.a, r, d2.a, r, 256)).every(Boolean)
  ok(sameRows && !sameVec(d1.b, 0, d2.b, 0, 256), 'coverage: the same rows continue on the next, uncovered column block')
  ok(rowsNotInCols(d2), 'coverage: rows never compared with themselves')

  // duplicate request while a job is outstanding is ignored
  coord.handle(conn, { t: 'job.request' })
  await new Promise((r) => setTimeout(r, 200))
  ok(!conn.inbox.some((m) => m.t === 'job'), 'no second job while one is outstanding')

  // semantic dups: the newest rows include planted near-duplicates (every 5th
  // stub page) of older pages; cycling the column cursor covers the corpus.
  for (let i = 0; i < 6; i++) {
    const job = i === 0 ? j2 : (coord.handle(conn, { t: 'job.request' }), (await conn.next('job')).job)
    coord.handle(conn, { t: 'job.result', result: { id: job.id, ...solve(decodeJob(job)), ms: 5 } })
  }
  const newest = new Set(crawler.newestVectors(16).ids)
  const planted = (id: string) => parseInt(id.slice(1), 16) % 5 === 0 && parseInt(id.slice(1), 16) > 10
  const plantedInRows = [...newest].filter(planted)
  const reported = new Set(crawler.dups.map((d) => d.pageId))
  ok(plantedInRows.length > 0 && plantedInRows.every((id) => reported.has(id)), `markSemanticDup reported every planted near-duplicate among the newest rows (${plantedInRows.filter((id) => reported.has(id)).length}/${plantedInRows.length}, ${crawler.dups.length} total)`)
  ok(crawler.dups.every((d) => d.sim >= 0.92 && d.pageId !== d.dupOfId && planted(d.pageId) && d.pageId > d.dupOfId), 'reported dups: sim >= 0.92, distinct ids, the newer (planted) page is the dup')
  ok(reported.size === crawler.dups.length, 'each dup page reported once across jobs')

  // stale result
  coord.handle(conn, { t: 'job.result', result: { id: 'nope', best: [], sim: [], ms: 1 } })
  ok((await conn.next('error')).msg.includes('expired'), 'unknown job id → error, not a failure')

  // three corrupted results → kicked
  const failsBefore = coord.neurons()[0].failed
  for (let i = 0; i < 3; i++) {
    coord.handle(conn, { t: 'job.request' })
    const job = (await conn.next('job')).job
    const res = solve(decodeJob(job))
    res.sim = res.sim.map((s) => s - 0.3) // every row wrong → any spot-check catches it
    coord.handle(conn, { t: 'job.result', result: { id: job.id, ...res, ms: 1 } })
    ev = inks().at(-1)!
    ok(!ev.verified && ev.ink === 0 && /^spot-check failed row \d+ \(Δ 0\.30\)$/.test(ev.reason), `corrupted result ${i + 1} fails ("${ev.reason}")`)
  }
  const kickMsg = await conn.next('error')
  ok(kickMsg.msg.includes('3 consecutive failed jobs'), 'after 3 consecutive failures → disconnect error')
  ok(coord.neurons().length === 0 && failsBefore === 0, 'neuron removed from the pool')
  coord.handle(conn, { t: 'neuron.register', label: 'Test GPU', zone: 'EPI', gflops: 50, kind: 'browser', wallet: null, adapter: {} })
  ok((await conn.next('error')).msg.includes('cooling down'), 're-register during cooldown is refused (same socket, other identity)')
  const conn1b = fakeConn('neuron-test-1b') // a brand-new socket with the same wallet
  coord.handle(conn1b, { t: 'neuron.register', label: 'Test GPU', zone: 'EPI', gflops: 50, kind: 'browser', wallet: 'So1anaWa11etAddre55xxxxxxxxxxxxxxxxxxxx', adapter: {} })
  ok((await conn1b.next('error')).msg.includes('cooling down'), 'cooldown survives reconnecting (keyed by wallet, not connection id)')

  // leave + re-register does not reset strikes; leaving with a job outstanding is a failure
  const c3 = fakeConn('neuron-test-3')
  const reg3 = { t: 'neuron.register' as const, label: 'Strike GPU', zone: 'EPI' as const, gflops: 10, kind: 'browser' as const, wallet: null, adapter: { deviceId: 'dev-strikes' } }
  coord.handle(c3, reg3)
  await c3.next('neuron.ok')
  coord.handle(c3, { t: 'job.request' })
  const s1 = (await c3.next('job')).job
  coord.handle(c3, { t: 'job.result', result: { id: s1.id, best: [], sim: [], ms: 1 } })
  ok(inks().at(-1)?.verified === false, 'strike 1 (malformed)')
  coord.handle(c3, { t: 'job.request' })
  const s2 = (await c3.next('job')).job
  coord.handle(c3, { t: 'neuron.leave' })
  ok(inks().at(-1)?.jobId === s2.id && /abandoned/.test(inks().at(-1)!.reason), 'leaving with a job outstanding counts as a failed job (strike 2)')
  coord.handle(c3, reg3)
  await c3.next('neuron.ok')
  coord.handle(c3, { t: 'job.request' })
  const s3 = (await c3.next('job')).job
  coord.handle(c3, { t: 'job.result', result: { id: s3.id, best: [], sim: [], ms: 1 } })
  ok((await c3.next('error')).msg.includes('3 consecutive failed jobs'), 'strikes survive leave + re-register (kicked on the 3rd)')

  // malformed result counts as failure; timeout path exercised via a second neuron
  const c2 = fakeConn('neuron-test-2')
  coord.handle(c2, { t: 'neuron.register', label: 'Big GPU', zone: 'EPI', gflops: 1e9, kind: 'desktop', wallet: null, adapter: { deviceId: 'dev-abcdef' } })
  const reg2 = await c2.next('neuron.ok')
  ok(reg2.neuron.gflops === 200000 && reg2.neuron.zone === 'MESO', 'gflops clamped to 200000; INK zone capped at MESO until measured')
  ok(coord.stats().gflops < 200000, `stats count an unmeasured claim only up to the MESO cap (${coord.stats().gflops})`)
  coord.handle(c2, { t: 'job.request' })
  const big = (await c2.next('job')).job
  ok(big.rows <= 16 && big.cols <= 512, `a HADAL claim still starts with an EPI-sized job (rows ${big.rows}, cols ${big.cols})`)
  coord.handle(c2, { t: 'job.result', result: { id: big.id, best: [1, 2], sim: [0.1, 0.2], ms: 1 } })
  ok(/^malformed result/.test(inks().at(-1)!.reason), 'malformed result → failed with reason')
  coord.handle(c2, { t: 'job.request' })
  const big2 = (await c2.next('job')).job
  coord.handle(c2, { t: 'job.result', result: { id: big2.id, ...solve(decodeJob(big2)), ms: 40 } })
  ev = inks().at(-1)!
  ok(ev.verified && ev.ink === inkFor(big2.flops, 1), `unmeasured HADAL claim is paid at most the MESO bonus (ink ${ev.ink}, "${ev.reason}")`)
  // ramp: one zone step per verified job while the measured throughput keeps up
  let maxRows = big2.rows
  for (let i = 0; i < 4; i++) {
    coord.handle(c2, { t: 'job.request' })
    const j = (await c2.next('job')).job
    maxRows = Math.max(maxRows, j.rows)
    coord.handle(c2, { t: 'job.result', result: { id: j.id, ...solve(decodeJob(j)), ms: 40 } })
    ok(inks().at(-1)?.verified === true, `ramp job ${i + 1}: ${j.rows}x${j.cols} verified`)
  }
  ok(maxRows > 16, `job size ramps up after verified jobs (largest ${maxRows} rows)`)
  const me2 = coord.neurons().find((n) => n.id === 'neuron-test-2')!
  // the test neuron answers on the CPU, so it never proves GPU-class speed on large jobs
  ok(me2.gflops === 200000 && me2.zone === 'MESO', `NeuronInfo shows the benchmark (${me2.gflops}) while the INK zone stays capped (${me2.zone}) without a GPU-speed proof`)
  ok(broadcasts.some((m) => m.t === 'neurons'), "'neurons' broadcasts emitted")

  const st = coord.stats()
  ok(st.jobsDone === st.jobsVerified + 7 && st.inkIssued > 0, `stats totals consistent (done ${st.jobsDone}, verified ${st.jobsVerified}, ink ${st.inkIssued})`)

  coord.disconnect(c2)
  ok(coord.neurons().length === 0, 'disconnect removes neuron')
  await coord.stop()
  const ledger = JSON.parse(fs.readFileSync(path.join(dataDir, 'ledger.json'), 'utf8'))
  ok(ledger.accounts['wallet:So1anaWa11etAddre55xxxxxxxxxxxxxxxxxxxx']?.ink > 0, 'ledger persisted wallet balance')
  ok(ledger.accounts['device:dev-abcdef']?.ink > 0, 'ledger keyed by adapter.deviceId when no wallet')
  ok(Array.isArray(ledger.leaderboard) && ledger.leaderboard[0].rank === 1, 'ledger includes leaderboard')

  // restart: totals survive
  const coord2 = createCoordinator({ crawler, emit: () => undefined, dataDir, log: () => undefined })
  ok(coord2.stats().inkIssued === st.inkIssued && coord2.stats().jobsVerified === st.jobsVerified, 'INK totals survive restart')
  ok((coord2.balance('So1anaWa11etAddre55xxxxxxxxxxxxxxxxxxxx')?.ink ?? 0) > 0, 'balance() by wallet after restart')
  await coord2.stop()
  ok(fs.existsSync(path.join(dataDir, 'ledger.json.bak')), 'previous ledger kept as ledger.json.bak')

  // a corrupt ledger.json is moved aside and recovered from ledger.json.bak - never reset to zero
  fs.writeFileSync(path.join(dataDir, 'ledger.json'), '{"version":1,"tot')
  const coord3 = createCoordinator({ crawler, emit: () => undefined, dataDir, log: () => undefined })
  ok(coord3.stats().inkIssued > 0 && fs.readdirSync(dataDir).some((f) => f.startsWith('ledger.json.corrupt-')), `corrupt ledger.json recovered from the .bak (${coord3.stats().inkIssued} INK)`)
  await coord3.stop()
  // unreadable and no usable backup -> run without saving, never overwrite the file
  for (const f of fs.readdirSync(dataDir)) if (f.startsWith('ledger.json')) fs.rmSync(path.join(dataDir, f))
  fs.writeFileSync(path.join(dataDir, 'ledger.json'), 'garbage')
  const coord4 = createCoordinator({ crawler, emit: () => undefined, dataDir, log: () => undefined })
  ok(coord4.stats().inkIssued === 0, 'unrecoverable ledger -> starts empty in memory')
  coord4.flushSync()
  await coord4.stop()
  const left = fs.readdirSync(dataDir).filter((f) => f === 'ledger.json')
  ok(left.length === 0, 'unrecoverable ledger is moved aside and nothing new is written (saves disabled)')
  fs.rmSync(dataDir, { recursive: true, force: true })
}

// --- 2b. coverage: every pair is paid once, concurrent neurons get disjoint rows ---

async function coverageFlow() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lusca-cover-'))
  const crawler = createStubCrawler({ initialPages: 40, seed: 11 })
  const coord = createCoordinator({ crawler, emit: () => undefined, dataDir, log: () => undefined })
  const a = fakeConn('cover-a')
  const b = fakeConn('cover-b')
  coord.handle(a, { t: 'neuron.register', label: 'A', zone: 'EPI', gflops: 10, kind: 'browser', wallet: null, adapter: { deviceId: 'cover-dev-a' } })
  coord.handle(b, { t: 'neuron.register', label: 'B', zone: 'EPI', gflops: 10, kind: 'browser', wallet: null, adapter: { deviceId: 'cover-dev-b' } })
  await a.next('neuron.ok')
  await b.next('neuron.ok')
  coord.handle(a, { t: 'job.request' })
  coord.handle(b, { t: 'job.request' })
  const ja = (await a.next('job')).job
  const jb = (await b.next('job')).job
  const da = decodeJob(ja)
  const db = decodeJob(jb)
  let shared = false
  for (let r = 0; r < ja.rows; r++) for (let q = 0; q < jb.rows; q++) if (sameVec(da.a, r, db.a, q, 256)) shared = true
  ok(!shared, `concurrent neurons get disjoint rows (${ja.rows} + ${jb.rows})`)

  // A replayed answer for an old job is worthless: the job id is gone.
  coord.handle(a, { t: 'job.result', result: { id: ja.id, ...solve(da), ms: 1 } })
  coord.handle(b, { t: 'job.result', result: { id: jb.id, ...solve(db), ms: 1 } })
  coord.handle(a, { t: 'job.result', result: { id: ja.id, ...solve(da), ms: 1 } })
  ok((await a.next('error')).msg.includes('expired'), 'replaying a verified answer earns nothing')

  // Work until every pair is covered: then no job is issued (the request stays queued).
  let flops = ja.flops + jb.flops
  let jobs = 2
  for (;;) {
    coord.handle(a, { t: 'job.request' })
    const m = await a.nextOf(['job', 'error'], 4000)
    if (m.t === 'error') {
      ok(/warming up/.test(m.msg), `all ${crawler.vectorCount()} pages covered after ${jobs} jobs -> "${m.msg.slice(0, 60)}..."`)
      break
    }
    if (m.t !== 'job') break
    jobs++
    flops += m.job.flops
    coord.handle(a, { t: 'job.result', result: { id: m.job.id, ...solve(decodeJob(m.job)), ms: 1 } })
    if (jobs > 200) break
  }
  const n = crawler.vectorCount()
  ok(jobs < 200 && flops <= ((n * (n - 1)) / 2) * 2 * 256, `total paid work <= one comparison per unordered page pair (${flops} <= ${((n * (n - 1)) / 2) * 2 * 256} FLOP)`)
  crawler.addPages(3)
  const fresh = (await a.next('job', 5000)).job
  ok(fresh.rows >= 1, `new pages -> the queued request is served (${fresh.rows}x${fresh.cols})`)
  await coord.stop()
  fs.rmSync(dataDir, { recursive: true, force: true })
}

// ─── 3. end-to-end over HTTP + WebSocket with stub modules ───────────────────

async function e2e() {
  const { createHub } = await import('../http.ts')
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lusca-e2e-'))
  const hub = createHub({ distDir: null })
  const trainer = createStubTrainer({ emit: hub.emit })
  const crawler = createStubCrawler({ emit: hub.emit, initialPages: 200, onText: (t) => trainer.feed(t) })
  const coordinator = createCoordinator({ crawler, emit: hub.emit, dataDir, log: () => undefined })
  hub.bind({ crawler, trainer, coordinator })
  const port = await hub.listen(0, '127.0.0.1')
  crawler.start()
  trainer.start()
  const base = `http://127.0.0.1:${port}`

  const hello = (await (await fetch(`${base}/api/hello`)).json()) as Hello
  ok(hello.t === 'hello' && hello.agents.length === 8 && hello.recent.length === 60 && hello.stats.pages >= 200, 'GET /api/hello')
  const health = (await (await fetch(`${base}/api/health`)).json()) as { ok: boolean }
  ok(health.ok === true, 'GET /api/health')
  const pages = await (await fetch(`${base}/api/pages?sector=2&q=`)).json()
  ok(Array.isArray(pages) && pages.every((p: { sector: number }) => p.sector === 2), 'GET /api/pages?sector=2')
  ok((await fetch(`${base}/api/pages?sector=9`)).status === 400, 'GET /api/pages?sector=9 → 400')
  ok(Array.isArray(await (await fetch(`${base}/api/agents/1/traces`)).json()), 'GET /api/agents/1/traces')
  const JSON_HDR = { 'Content-Type': 'application/json' }
  const gen = await fetch(`${base}/api/generate`, { method: 'POST', headers: JSON_HDR, body: JSON.stringify({ prompt: 'x'.repeat(500), n: 5000 }) })
  const genBody = (await gen.json()) as { text: string; ms: number }
  ok(gen.status === 200 && genBody.text.length <= 600, 'POST /api/generate caps prompt/n')
  ok((await fetch(`${base}/api/generate`, { method: 'POST', headers: JSON_HDR, body: '{nope' })).status === 400, 'POST /api/generate bad JSON -> 400')
  ok((await fetch(`${base}/api/generate`, { method: 'POST', body: JSON.stringify({ prompt: 'z' }) })).status === 415, 'POST without Content-Type: application/json -> 415 (no CORS-simple requests)')
  ok((await fetch(`${base}/api/generate`, { method: 'POST', headers: JSON_HDR, body: JSON.stringify({ prompt: 'y'.repeat(20_000) }) })).status === 413, 'body > 16 KB -> 413')
  ok((await fetch(`${base}/api/spawn`, { method: 'POST', headers: { ...JSON_HDR, Origin: 'https://evil.example' }, body: JSON.stringify({ name: 'evil', owner: null, sector: 1 }) })).status === 403, 'POST from a foreign Origin -> 403')
  const spawnBad = await fetch(`${base}/api/spawn`, { method: 'POST', headers: JSON_HDR, body: JSON.stringify({ name: 'Bad Name!', owner: null, sector: 1 }) })
  ok(spawnBad.status === 400, 'POST /api/spawn invalid name → 400')
  const sp1 = await fetch(`${base}/api/spawn`, { method: 'POST', headers: JSON_HDR, body: JSON.stringify({ name: 'kraken-1', owner: 'tester', sector: 3 }) })
  const agent = (await sp1.json()) as AgentInfo
  ok(sp1.status === 200 && agent.name === 'kraken-1' && agent.sector === 3, 'POST /api/spawn → AgentInfo')
  const sp2 = await fetch(`${base}/api/spawn`, { method: 'POST', headers: JSON_HDR, body: JSON.stringify({ name: 'kraken-2', owner: null, sector: 3 }) })
  ok(sp2.status === 429 && sp2.headers.get('retry-after') !== null, 'POST /api/spawn rate limited (1 / 10 s / IP)')
  ok((await fetch(`${base}/api/nope`)).status === 404, 'unknown /api route → 404')
  const cors = await fetch(`${base}/api/health`, { headers: { Origin: 'http://localhost:5173' } })
  ok(cors.headers.get('access-control-allow-origin') === 'http://localhost:5173', 'CORS allows localhost origin')
  const corsX = await fetch(`${base}/api/health`, { headers: { Origin: 'https://evil.example' } })
  ok(corsX.headers.get('access-control-allow-origin') === null && corsX.status === 403, 'foreign origin: no CORS headers, request refused')

  // ws with a foreign Origin is refused (WebSockets bypass CORS)
  const evilWs = await new Promise<string>((resolve) => {
    const s = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Origin: 'https://evil.example' } })
    s.on('unexpected-response', (_req, res) => resolve(String(res.statusCode)))
    s.on('error', () => resolve('error'))
    s.on('open', () => (s.close(), resolve('open')))
  })
  ok(evilWs === '403', `ws from a foreign Origin rejected (${evilWs})`)

  // wrong ws path rejected
  const badWs = await new Promise<string>((resolve) => {
    const s = new WebSocket(`ws://127.0.0.1:${port}/nope`)
    s.on('unexpected-response', (_req, res) => resolve(String(res.statusCode)))
    s.on('error', () => resolve('error'))
    s.on('open', () => resolve('open'))
  })
  ok(badWs === '404' || badWs === 'error', `ws on /nope rejected (${badWs})`)

  // a viewer and a neuron
  const viewerMsgs: ServerMsg[] = []
  const viewer = new WebSocket(`ws://127.0.0.1:${port}/ws`)
  viewer.on('message', (d) => viewerMsgs.push(JSON.parse(String(d))))
  await new Promise((r) => viewer.once('open', r))

  const sock = new WebSocket(`ws://127.0.0.1:${port}/ws`)
  const queue: ServerMsg[] = []
  const waiters: { t: string; resolve: (m: ServerMsg) => void }[] = []
  sock.on('message', (d) => {
    const msg = JSON.parse(String(d)) as ServerMsg
    const w = waiters.findIndex((x) => x.t === msg.t)
    if (w >= 0) waiters.splice(w, 1)[0].resolve(msg)
    else queue.push(msg)
  })
  const next = <T extends ServerMsg['t']>(t: T, ms = 8000) =>
    new Promise<Extract<ServerMsg, { t: T }>>((resolve, reject) => {
      const i = queue.findIndex((m) => m.t === t)
      if (i >= 0) return resolve(queue.splice(i, 1)[0] as never)
      const timer = setTimeout(() => reject(new Error(`ws timeout waiting for ${t}`)), ms)
      waiters.push({ t, resolve: (m) => (clearTimeout(timer), resolve(m as never)) })
    })
  await new Promise((r) => sock.once('open', r))
  const wsHello = await next('hello')
  ok(wsHello.mode === 'live' && wsHello.sectors.length === 8 && wsHello.model.name === 'SEPIA-0', 'ws hello payload')
  sock.send('not json')
  sock.send(JSON.stringify({ t: 'ping' }))
  sock.send(JSON.stringify({ t: 'neuron.register', label: 'e2e GPU', zone: 'EPI', gflops: 900, kind: 'browser', wallet: null, adapter: { vendor: 'stub' } }))
  const me = (await next('neuron.ok')).neuron as NeuronInfo
  ok(me.zone === 'MESO', 'ws register → neuron.ok (MESO at 900 GFLOPS)')
  for (let i = 0; i < 3; i++) {
    sock.send(JSON.stringify({ t: 'job.request' }))
    const job = (await next('job')).job
    const t0 = performance.now()
    const res = solve(decodeJob(job))
    sock.send(JSON.stringify({ t: 'job.result', result: { id: job.id, ...res, ms: Math.round(performance.now() - t0) } }))
    const ink = (await next('ink')).event
    ok(ink.verified && ink.jobId === job.id && job.rows <= 32, `ws job ${i + 1} verified (${job.rows}x${job.cols}, ${ink.reason}, +${ink.ink} INK)`)
  }
  await new Promise((r) => setTimeout(r, 1300))
  ok(!viewerMsgs.some((m) => m.t === 'job' || m.t === 'neuron.ok'), 'viewer never receives job / neuron.ok')
  ok(viewerMsgs.some((m) => m.t === 'ink') && viewerMsgs.some((m) => m.t === 'neurons'), 'viewer receives ink + neurons broadcasts')
  ok(viewerMsgs.some((m) => m.t === 'stats'), 'viewer receives 1 Hz stats')
  const statsMsg = [...viewerMsgs].reverse().find((m) => m.t === 'stats') as Extract<ServerMsg, { t: 'stats' }>
  ok(statsMsg.stats.neurons === 1 && statsMsg.stats.jobsVerified >= 3, 'stats merge crawler + coordinator fields')
  const ledger = (await (await fetch(`${base}/api/ledger`)).json()) as { leaderboard: unknown[] }
  ok(ledger.leaderboard.length >= 1, 'GET /api/ledger leaderboard')

  sock.close()
  await new Promise((r) => setTimeout(r, 200))
  ok(coordinator.neurons().length === 0, 'socket close → coordinator.disconnect')
  viewer.close()
  await hub.close()
  await Promise.all([crawler.stop(), trainer.stop(), coordinator.stop()])
  fs.rmSync(dataDir, { recursive: true, force: true })
}

// ─── 4. static hosting of a built client ────────────────────────────────────

async function staticServing() {
  const { createHub } = await import('../http.ts')
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'lusca-dist-'))
  fs.mkdirSync(path.join(dist, 'assets'))
  fs.writeFileSync(path.join(dist, 'index.html'), '<!doctype html><title>LUSCA</title><div id=root></div>')
  fs.writeFileSync(path.join(dist, 'assets', 'app-abc123.js'), `console.log(${JSON.stringify('x'.repeat(5000))})`)
  const hub = createHub({ distDir: dist, forceStatic: true })
  hub.bind({ crawler: createStubCrawler(), trainer: createStubTrainer(), coordinator: createCoordinator({ crawler: createStubCrawler(), emit: () => undefined, dataDir: dist, log: () => undefined }) })
  const port = await hub.listen(0, '127.0.0.1')
  const base = `http://127.0.0.1:${port}`

  const root = await fetch(`${base}/`)
  ok(root.status === 200 && root.headers.get('content-type')?.startsWith('text/html') && (await root.text()).includes('LUSCA'), 'static: / serves dist/index.html')
  const js = await fetch(`${base}/assets/app-abc123.js`, { headers: { 'Accept-Encoding': 'gzip' } })
  ok(js.status === 200 && js.headers.get('content-type')?.startsWith('text/javascript') && js.headers.get('cache-control')?.includes('immutable') && (await js.text()).length > 5000, 'static: hashed asset, js mime, immutable cache, gzip transparently decoded')
  const spa = await fetch(`${base}/observatory/agents`, { headers: { Accept: 'text/html' } })
  ok(spa.status === 200 && (await spa.text()).includes('id=root'), 'static: SPA fallback for client routes')
  ok((await fetch(`${base}/assets/missing.js`)).status === 404, 'static: missing asset → 404')
  ok((await fetch(`${base}/%2e%2e/%2e%2e/etc/passwd`)).status !== 200 || !(await (await fetch(`${base}/%2e%2e/%2e%2e/etc/passwd`)).text()).includes('root:'), 'static: no path traversal')
  const etag = js.headers.get('etag')!
  ok((await fetch(`${base}/assets/app-abc123.js`, { headers: { 'If-None-Match': etag } })).status === 304, 'static: ETag → 304')
  ok((await fetch(`${base}/api/health`)).status === 200, 'static mode still routes /api')
  await hub.close()
  fs.rmSync(dist, { recursive: true, force: true })
}

try {
  unit()
  await coordinatorFlow()
  await coverageFlow()
  if (process.argv.includes('e2e')) {
    await e2e()
    await staticServing()
  }
  console.log(`\nall ${passed} checks passed`)
  clearInterval(keepAlive)
  process.exit(0)
} catch (e) {
  console.error('FAIL ', e)
  process.exit(1)
}
