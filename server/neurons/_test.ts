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
import {
  createCoordinator,
  encodeF32,
  inkFor,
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
}

// ─── 2. coordinator over a fake connection ──────────────────────────────────

interface FakeConn extends NeuronConn {
  inbox: ServerMsg[]
  next<T extends ServerMsg['t']>(t: T, timeoutMs?: number): Promise<Extract<ServerMsg, { t: T }>>
}

function fakeConn(id: string): FakeConn {
  const inbox: ServerMsg[] = []
  const waiters: { t: string; resolve: (m: ServerMsg) => void }[] = []
  return {
    id,
    inbox,
    send(msg) {
      const w = waiters.findIndex((x) => x.t === msg.t)
      if (w >= 0) waiters.splice(w, 1)[0].resolve(msg)
      else inbox.push(msg)
    },
    next(t, timeoutMs = 5000) {
      const i = inbox.findIndex((m) => m.t === t)
      if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0] as never)
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timeout waiting for ${t}`)), timeoutMs)
        waiters.push({ t, resolve: (m) => (clearTimeout(timer), resolve(m as never)) })
      })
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

  // empty corpus → warm-up error, then the job arrives on its own once pages exist
  coord.handle(conn, { t: 'job.request' })
  ok((await conn.next('error')).msg === 'corpus warming up', 'empty corpus → "corpus warming up"')
  crawler.addPages(5)
  const small = (await conn.next('job', 6000)).job
  ok(small.rows === 2 && small.cols === 3, `small corpus (5) → job of whatever exists (rows ${small.rows}, cols ${small.cols})`)
  ok(!small.colIds.some((id) => small.rowIds.includes(id)), 'row pages are excluded from the column block')
  coord.handle(conn, { t: 'job.result', result: { id: small.id, ...solve(decodeJob(small)), ms: 1 } })
  ok(inks().at(-1)?.verified === true, 'small job verified')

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
  ok(j2.colIds[0] !== j1.colIds[0], 'column cursor advances between jobs')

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
  const plantedInRows = [...newest].filter((id) => parseInt(id.slice(1), 16) % 5 === 0).length
  ok(crawler.dups.length === plantedInRows && plantedInRows > 0, `markSemanticDup reported every planted near-duplicate among the rows (${crawler.dups.length}/${plantedInRows})`)
  ok(crawler.dups.every((d) => d.sim >= 0.92 && d.pageId !== d.dupOfId && newest.has(d.pageId)), 'reported dups: sim ≥ 0.92, distinct ids, row page is the dup')
  ok(new Set(crawler.dups.map((d) => d.pageId)).size === crawler.dups.length, 'each dup page reported once across jobs')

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
  ok((await conn.next('error')).msg.includes('cooling down'), 're-register during cooldown is refused')

  // malformed result counts as failure; timeout path exercised via a second neuron
  const c2 = fakeConn('neuron-test-2')
  coord.handle(c2, { t: 'neuron.register', label: 'Big GPU', zone: 'EPI', gflops: 1e9, kind: 'desktop', wallet: null, adapter: { deviceId: 'dev-abcdef' } })
  const reg2 = await c2.next('neuron.ok')
  ok(reg2.neuron.gflops === 200000 && reg2.neuron.zone === 'HADAL', 'gflops clamped to 200000 → HADAL')
  coord.handle(c2, { t: 'job.request' })
  const big = (await c2.next('job')).job
  ok(big.rows === 256 && big.cols === crawler.vectorCount() - 256, `HADAL job capped by corpus minus its rows (rows ${big.rows}, cols ${big.cols})`)
  coord.handle(c2, { t: 'job.result', result: { id: big.id, best: [1, 2], sim: [0.1, 0.2], ms: 1 } })
  ok(/^malformed result/.test(inks().at(-1)!.reason), 'malformed result → failed with reason')
  coord.handle(c2, { t: 'job.request' })
  const big2 = (await c2.next('job')).job
  coord.handle(c2, { t: 'job.result', result: { id: big2.id, ...solve(decodeJob(big2)), ms: 40 } })
  ev = inks().at(-1)!
  ok(ev.verified && ev.ink === inkFor(big2.flops, 4) && ev.ink > Math.round(big2.flops / 1e6) / 100, `HADAL verified job pays the +60% zone bonus (ink ${ev.ink}, "${ev.reason}")`)
  ok(broadcasts.some((m) => m.t === 'neurons'), "'neurons' broadcasts emitted")

  const st = coord.stats()
  ok(st.jobsDone === st.jobsVerified + 4 && st.inkIssued > 0, `stats totals consistent (done ${st.jobsDone}, verified ${st.jobsVerified}, ink ${st.inkIssued})`)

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
  const gen = await fetch(`${base}/api/generate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: 'x'.repeat(500), n: 5000 }) })
  const genBody = (await gen.json()) as { text: string; ms: number }
  ok(gen.status === 200 && genBody.text.length <= 600, 'POST /api/generate caps prompt/n')
  ok((await fetch(`${base}/api/generate`, { method: 'POST', body: '{nope' })).status === 400, 'POST /api/generate bad JSON → 400')
  ok((await fetch(`${base}/api/generate`, { method: 'POST', body: JSON.stringify({ prompt: 'y'.repeat(20_000) }) })).status === 413, 'body > 16 KB → 413')
  const spawnBad = await fetch(`${base}/api/spawn`, { method: 'POST', body: JSON.stringify({ name: 'Bad Name!', owner: null, sector: 1 }) })
  ok(spawnBad.status === 400, 'POST /api/spawn invalid name → 400')
  const sp1 = await fetch(`${base}/api/spawn`, { method: 'POST', body: JSON.stringify({ name: 'kraken-1', owner: 'tester', sector: 3 }) })
  const agent = (await sp1.json()) as AgentInfo
  ok(sp1.status === 200 && agent.name === 'kraken-1' && agent.sector === 3, 'POST /api/spawn → AgentInfo')
  const sp2 = await fetch(`${base}/api/spawn`, { method: 'POST', body: JSON.stringify({ name: 'kraken-2', owner: null, sector: 3 }) })
  ok(sp2.status === 429 && sp2.headers.get('retry-after') !== null, 'POST /api/spawn rate limited (1 / 10 s / IP)')
  ok((await fetch(`${base}/api/nope`)).status === 404, 'unknown /api route → 404')
  const cors = await fetch(`${base}/api/health`, { headers: { Origin: 'http://localhost:5173' } })
  ok(cors.headers.get('access-control-allow-origin') === 'http://localhost:5173', 'CORS allows localhost origin')
  const corsX = await fetch(`${base}/api/health`, { headers: { Origin: 'https://evil.example' } })
  ok(corsX.headers.get('access-control-allow-origin') === null, 'CORS ignores foreign origin')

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
    ok(ink.verified && ink.jobId === job.id && job.rows === 32, `ws job ${i + 1} verified (${ink.reason}, +${ink.ink} INK)`)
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
