// Record a real live session for the client's offline replay.
//
//   npm run record                         (server must be running)
//   DURATION=60 PORT=8787 npm run record
//
// Connects to ws://127.0.0.1:$PORT/ws, keeps the hello and every broadcast for
// DURATION seconds (default 150) — per-connection messages ('job',
// 'neuron.ok', 'error') are excluded — and writes
//   { hello, events: [{ dt, msg }] }        (dt = ms since the hello)
// to public/replay/session.json, thinned to ≤ 6 MB (MAX_MB) if necessary.
//
// Env: PORT · DURATION · LUSCA_WS (full socket url) · OUT (output path) · MAX_MB

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocket } from 'ws'
import type { Hello, ServerMsg } from '../shared/protocol.ts'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = process.env.PORT?.trim() || '8787'
const WS_URL = process.env.LUSCA_WS?.trim() || `ws://127.0.0.1:${PORT}/ws`
const DURATION_S = (() => {
  const n = Number(process.env.DURATION)
  return Number.isFinite(n) && n > 0 ? n : 150
})()
const OUT = process.env.OUT ? path.resolve(process.env.OUT) : path.join(ROOT, 'public', 'replay', 'session.json')
const LIMIT = (() => {
  const mb = Number(process.env.MAX_MB)
  return Math.round((Number.isFinite(mb) && mb > 0 ? mb : 6) * 1024 * 1024)
})()
const EXCLUDE = new Set<string>(['job', 'neuron.ok', 'error', 'hello'])

interface Ev {
  dt: number
  msg: ServerMsg
  bytes: number      // serialized size of {dt,msg} + separator
  drop: boolean
}

const mb = (n: number) => `${(n / 1048576).toFixed(2)} MB`
const sizeOf = (x: unknown) => Buffer.byteLength(JSON.stringify(x))

let hello: Hello | null = null
let helloAt = 0
const events: Ev[] = []
const captured = new Map<string, number>()
let finished = false

function main() {
  const rel = path.relative(process.cwd(), OUT)
  console.log(`recording ${WS_URL} for ${DURATION_S} s → ${rel && !rel.startsWith('..') ? rel : OUT}`)
  const ws = new WebSocket(WS_URL, { maxPayload: 256 * 1024 * 1024 })
  const connectTimer = setTimeout(() => {
    if (!hello) {
      console.error(`no hello from ${WS_URL} within 8 s — is the server running? (npm run server)`)
      process.exit(1)
    }
  }, 8_000)

  let progress: NodeJS.Timeout | null = null
  let stopTimer: NodeJS.Timeout | null = null

  const finish = (why: string) => {
    if (finished) return
    finished = true
    clearTimeout(connectTimer)
    if (progress) clearInterval(progress)
    if (stopTimer) clearTimeout(stopTimer)
    try {
      ws.close()
    } catch {
      /* ignore */
    }
    if (!hello) {
      console.error(`stopped (${why}) before a hello was received — nothing to write`)
      process.exit(1)
    }
    try {
      write(why)
      process.exit(0)
    } catch (e) {
      console.error('failed to write replay:', e)
      process.exit(1)
    }
  }

  ws.on('message', (data) => {
    if (finished) return
    let msg: ServerMsg
    try {
      msg = JSON.parse(String(data)) as ServerMsg
    } catch {
      return
    }
    if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') return
    if (msg.t === 'hello') {
      if (hello) return
      hello = msg
      helloAt = Date.now()
      clearTimeout(connectTimer)
      console.log(
        `hello · ${msg.agents.length} agents · ${msg.stats.pages} pages · ${msg.recent.length} recent · ${msg.traces.length} traces · loss ${msg.loss.length} pts · ${mb(sizeOf(msg))}`,
      )
      stopTimer = setTimeout(() => finish('duration reached'), DURATION_S * 1000)
      progress = setInterval(() => {
        const s = Math.round((Date.now() - helloAt) / 1000)
        const top = [...captured].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([t, n]) => `${t} ${n}`).join(' · ')
        console.log(`  ${String(s).padStart(4)} s  ${events.length} events  (${top})`)
      }, 10_000)
      return
    }
    if (!hello || EXCLUDE.has(msg.t)) return
    const dt = Date.now() - helloAt
    events.push({ dt, msg, bytes: sizeOf({ dt, msg }) + 1, drop: false })
    captured.set(msg.t, (captured.get(msg.t) ?? 0) + 1)
  })
  ws.on('error', (e) => {
    if (!hello) {
      console.error(`cannot connect to ${WS_URL}: ${e.message}`)
      process.exit(1)
    }
    console.warn('socket error:', e.message)
  })
  ws.on('close', () => finish('socket closed'))
  process.on('SIGINT', () => finish('interrupted'))
}

// ─── thinning ───────────────────────────────────────────────────────────────

function total(h: Hello): number {
  let n = sizeOf(h) + 32 // {"hello":…,"events":[…]} framing
  for (const e of events) if (!e.drop) n += e.bytes
  return n
}

/** Keep at most `perSec` events of type `t` per wall-clock second. */
function capPerSecond(t: ServerMsg['t'], perSec: number) {
  const buckets = new Map<number, number>()
  for (const e of events) {
    if (e.drop || e.msg.t !== t) continue
    const b = Math.floor(e.dt / 1000)
    const n = buckets.get(b) ?? 0
    if (n >= perSec) e.drop = true
    else buckets.set(b, n + 1)
  }
}

/** Evenly drop events matching `pred` until `excess` bytes are gone (keeping ≥ `floor` of them). */
function thinProportionally(pred: (e: Ev) => boolean, excess: number, floor = 0) {
  const pool = events.filter((e) => !e.drop && pred(e))
  const bytes = pool.reduce((s, e) => s + e.bytes, 0)
  if (!bytes || excess <= 0) return
  const keep = Math.max(floor, 1 - excess / bytes)
  let acc = 0
  for (const e of pool) {
    acc += keep
    if (acc >= 1) acc -= 1
    else e.drop = true
  }
}

/** Drop every other 'agent' message that does not change that agent's state. */
function thinUnchangedAgents() {
  const last = new Map<number, string>()
  const flip = new Map<number, boolean>()
  for (const e of events) {
    if (e.msg.t !== 'agent') continue
    const a = e.msg.agent
    const unchanged = last.get(a.id) === a.state
    last.set(a.id, a.state)
    if (!unchanged || e.drop) continue
    const f = !flip.get(a.id)
    flip.set(a.id, f)
    if (f) e.drop = true
  }
}

function isUnchangedAgent(): (e: Ev) => boolean {
  const last = new Map<number, string>()
  const unchanged = new Set<Ev>()
  for (const e of events) {
    if (e.msg.t !== 'agent') continue
    if (last.get(e.msg.agent.id) === e.msg.agent.state) unchanged.add(e)
    last.set(e.msg.agent.id, e.msg.agent.state)
  }
  return (e) => unchanged.has(e)
}

function thin(h: Hello): { hello: Hello; steps: string[] } {
  const steps: string[] = []
  const over = () => total(h) - LIMIT
  if (over() <= 0) return { hello: h, steps }

  capPerSecond('discover', 2)
  steps.push('discover ≤ 2/s')
  if (over() > 0) {
    thinUnchangedAgents()
    steps.push('every other unchanged-state agent update')
  }
  if (over() > 0) {
    thinProportionally((e) => e.msg.t === 'trace', over(), 0.25)
    steps.push('traces thinned proportionally')
  }
  if (over() > 0) {
    thinProportionally(isUnchangedAgent(), over(), 0)
    steps.push('more unchanged-state agent updates')
  }
  if (over() > 0) {
    capPerSecond('reject', 2)
    steps.push('rejects ≤ 2/s')
  }
  if (over() > 0) {
    for (const e of events) if (e.msg.t === 'stats' && Math.floor(e.dt / 1000) % 2 === 1) e.drop = true
    steps.push('stats every 2 s')
  }
  if (over() > 0) {
    // Shrink the hello itself: fewer recent pages / traces, downsampled loss, top domains.
    const step = Math.max(1, Math.ceil(h.loss.length / 300))
    h = {
      ...h,
      recent: h.recent.slice(0, 30),
      traces: h.traces.slice(0, 60),
      loss: h.loss.filter((_, i) => i % step === 0 || i === h.loss.length - 1),
      domains: [...h.domains].sort((a, b) => b.pages - a.pages).slice(0, 300),
    }
    steps.push('hello trimmed')
  }
  if (over() > 0) {
    // Last resort: shorten the session from the end.
    let excess = over()
    for (let i = events.length - 1; i >= 0 && excess > 0; i--) {
      if (events[i].drop) continue
      events[i].drop = true
      excess -= events[i].bytes
    }
    steps.push('session truncated')
  }
  return { hello: h, steps }
}

function write(why: string) {
  const h0 = hello!
  const before = total(h0)
  const { hello: h, steps } = thin(h0)
  const kept = events.filter((e) => !e.drop)
  const json = JSON.stringify({ hello: h, events: kept.map((e) => ({ dt: e.dt, msg: e.msg })) })
  fs.mkdirSync(path.dirname(OUT), { recursive: true })
  const tmp = `${OUT}.${process.pid}.tmp`
  fs.writeFileSync(tmp, json, 'utf8')
  try {
    fs.renameSync(tmp, OUT)
  } catch {
    fs.writeFileSync(OUT, json, 'utf8')
    fs.rmSync(tmp, { force: true })
  }

  const keptBy = new Map<string, number>()
  for (const e of kept) keptBy.set(e.msg.t, (keptBy.get(e.msg.t) ?? 0) + 1)
  const span = kept.length ? kept[kept.length - 1].dt : 0
  console.log(`\nstopped: ${why}`)
  console.log(`wrote ${OUT}`)
  console.log(`size ${mb(Buffer.byteLength(json))}${before > LIMIT ? ` (captured ${mb(before)}, limit ${mb(LIMIT)})` : ''} · span ${(span / 1000).toFixed(1)} s · ${kept.length}/${events.length} events`)
  if (steps.length) console.log(`thinning: ${steps.join(' → ')}`)
  const types = [...new Set([...captured.keys()])].sort((a, b) => (captured.get(b) ?? 0) - (captured.get(a) ?? 0))
  for (const t of types) console.log(`  ${t.padEnd(10)} ${String(keptBy.get(t) ?? 0).padStart(6)} kept / ${captured.get(t)} captured`)
}

main()
