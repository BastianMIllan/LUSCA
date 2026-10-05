// LUSCA desktop neuron — a headless CPU worker for the coordinator.
//
//   npx tsx scripts/neuron.ts [--server ws://127.0.0.1:8787/ws] [--label name] [--wallet addr] [--jobs n] [--quiet]
//
// Flags take `--flag value` or `--flag=value`; a bare ws:// url is accepted as the server
// too (`npx tsx scripts/neuron.ts ws://host:8787/ws`). Env: LUSCA_WS, or PORT → ws://127.0.0.1:$PORT/ws.
//
//   --server  coordinator websocket          (default ws://127.0.0.1:8787/ws)
//   --label   name on the leaderboard        (default "<cpu model> · desktop")
//   --wallet  Solana address INK goes to     (default: a stable per-machine device id)
//   --jobs    exit after n verified jobs     (default: run until Ctrl-C)
//   --device  override the device id used for the ledger
//   --quiet   only verdict failures and a summary every 25 jobs
//
// 1. Benchmarks one CPU thread with a JS matmul → median GFLOPS (the server derives the zone).
// 2. Connects to the hub websocket and registers as a `desktop` neuron.
// 3. Loops job.request → bestMatchesCPU (shared/vectorize.ts) → job.result, printing every
//    verdict ('ink' events for our neuron id) and the running INK total.
// 4. Handles {t:'error'} (corpus warming up, cool-downs, kicks, full pool) with backoff,
//    reconnects on socket loss, and sends neuron.leave on Ctrl-C.
//
// Same verification as browser neurons: the coordinator re-checks random rows of every
// result on its own CPU before any INK is issued. INK is testnet points, not money.

import os from 'node:os'
import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { WebSocket } from 'ws'
import { ZONES, zoneFor } from '../shared/protocol.ts'
import type { ClientMsg, InkEvent, NeuronInfo, ServerMsg, SimJob, Zone } from '../shared/protocol.ts'
import { bestMatchesCPU } from '../shared/vectorize.ts'
import { b64ToF32 } from '../shared/b64.ts'

// ─── args ────────────────────────────────────────────────────────────────────

interface Args {
  server: string
  label: string | null
  wallet: string | null
  device: string | null
  jobs: number
  quiet: boolean
  help: boolean
}

function defaultServer(): string {
  const env = process.env.LUSCA_WS?.trim()
  if (env) return env
  return `ws://127.0.0.1:${process.env.PORT?.trim() || '8787'}/ws`
}

function parseArgs(argv: string[]): Args {
  const out: Args = { server: defaultServer(), label: null, wallet: null, device: null, jobs: 0, quiet: false, help: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('-')) {
      if (/^wss?:\/\//.test(a)) {
        out.server = a
        continue
      }
      throw new Error(`unexpected argument "${a}" (try --help)`)
    }
    const eq = a.indexOf('=')
    const flag = eq > 0 ? a.slice(0, eq) : a
    const inline = eq > 0 ? a.slice(eq + 1) : undefined
    const val = () => {
      if (inline !== undefined) return inline
      const v = argv[i + 1]
      if (v === undefined || v.startsWith('--')) throw new Error(`${flag} needs a value`)
      i++
      return v
    }
    switch (flag) {
      case '--server':
      case '-s':
        out.server = val()
        break
      case '--label':
      case '-l':
        out.label = val().trim() || null
        break
      case '--wallet':
      case '-w':
        out.wallet = val().trim() || null
        break
      case '--device':
        out.device = val().trim() || null
        break
      case '--jobs':
      case '-n': {
        const n = Number(val())
        if (!Number.isInteger(n) || n < 0) throw new Error('--jobs must be a non-negative integer')
        out.jobs = n
        break
      }
      case '--quiet':
      case '-q':
        out.quiet = true
        break
      case '--help':
      case '-h':
        out.help = true
        break
      default:
        throw new Error(`unknown flag ${a} (try --help)`)
    }
  }
  if (!/^wss?:\/\//.test(out.server)) throw new Error(`--server must be a ws:// or wss:// url, got ${out.server}`)
  if (out.device && !/^[A-Za-z0-9_-]{6,64}$/.test(out.device)) throw new Error('--device must be 6–64 chars of [A-Za-z0-9_-]')
  return out
}

// ─── pretty output ───────────────────────────────────────────────────────────

const COLOR = !!process.stdout.isTTY && !process.env.NO_COLOR
const paint = (code: string) => (s: string | number) => (COLOR ? `\x1b[${code}m${s}\x1b[0m` : String(s))
const hot = paint('38;5;202')
const dim = paint('2')
const bold = paint('1')
const red = paint('31')
const bone = paint('97')

let QUIET = false

function clock(): string {
  const d = new Date()
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':')
}

function line(mark: string, msg: string, force = false) {
  if (QUIET && !force) return
  process.stdout.write(`${dim(clock())} ${mark} ${msg}\n`)
}
const info = (msg: string) => line(dim('·'), msg)
const good = (msg: string) => line(bone('■'), msg)
const warn = (msg: string) => line(hot('▲'), msg, true)
const bad = (msg: string) => line(red('✕'), msg, true)

function fmtG(g: number): string {
  return g >= 100 ? Math.round(g).toLocaleString('en-US') : g >= 10 ? g.toFixed(1) : g.toFixed(2)
}
function fmtFlop(f: number): string {
  if (f >= 1e12) return `${(f / 1e12).toFixed(2)} TFLOP`
  if (f >= 1e9) return `${(f / 1e9).toFixed(2)} GFLOP`
  return `${(f / 1e6).toFixed(1)} MFLOP`
}
function fmtInk(n: number): string {
  return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}
function shortId(id: string): string {
  return id.length > 10 ? `${id.slice(0, 4)}…${id.slice(-4)}` : id
}
function shortAddr(a: string): string {
  return a.length > 12 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a
}
function fmtDur(ms: number): string {
  const s = Math.floor(ms / 1000)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return `${h}:${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}

// ─── CPU benchmark ───────────────────────────────────────────────────────────

function median(xs: number[]): number {
  const s = xs.slice().sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

/** Single-thread FP32 matmul (i-k-j order). Returns median GFLOPS over 5 timed runs. */
function benchmarkCpu(): { gflops: number; n: number; runs: number[] } {
  const N = 256
  const A = new Float32Array(N * N)
  const B = new Float32Array(N * N)
  const C = new Float32Array(N * N)
  for (let i = 0; i < N * N; i++) {
    A[i] = Math.random() - 0.5
    B[i] = Math.random() - 0.5
  }
  const once = () => {
    C.fill(0)
    for (let i = 0; i < N; i++) {
      const co = i * N
      for (let k = 0; k < N; k++) {
        const aik = A[co + k]
        const bo = k * N
        for (let j = 0; j < N; j++) C[co + j] += aik * B[bo + j]
      }
    }
  }
  once() // JIT warm-up
  once()
  const runs: number[] = []
  for (let r = 0; r < 5; r++) {
    const t0 = performance.now()
    once()
    const ms = Math.max(performance.now() - t0, 0.01)
    runs.push((2 * N ** 3) / (ms * 1e6))
  }
  if (!Number.isFinite(C[(N * N) >> 1])) throw new Error('CPU matmul produced non-finite output')
  return { gflops: median(runs), n: N, runs }
}

// ─── identity ────────────────────────────────────────────────────────────────

function cpuModel(): string {
  const m = os.cpus()[0]?.model ?? 'cpu'
  return m.replace(/\(R\)|\(TM\)|CPU|Processor|@.*$/gi, '').replace(/\d+-Core/i, '').replace(/\s+/g, ' ').trim() || 'cpu'
}

/** Stable, anonymous per-machine id (nothing is written to disk) so wallet-less INK stays with this device. */
function deviceId(): string {
  let user = ''
  try {
    user = os.userInfo().username
  } catch {
    /* no passwd entry in some containers */
  }
  return 'cpu-' + createHash('sha256').update(`lusca-desktop|${os.hostname()}|${user}|${os.platform()}|${os.arch()}`).digest('hex').slice(0, 20)
}

// ─── neuron ──────────────────────────────────────────────────────────────────

function usage(): string {
  return [
    '',
    `  ${bold('LUSCA desktop neuron')}`,
    '',
    '  npx tsx scripts/neuron.ts [--server ws://127.0.0.1:8787/ws] [--label name] [--wallet addr] [--jobs n] [--quiet]',
    '',
    '  --server  coordinator websocket          (env LUSCA_WS, default ws://127.0.0.1:8787/ws)',
    '  --label   name on the leaderboard        (default: cpu model)',
    '  --wallet  Solana address INK goes to     (default: tracked to this machine)',
    '  --jobs    exit after n verified jobs     (default: 0 = run until Ctrl-C)',
    '  --device  override the ledger device id  (6–64 chars of A-Z a-z 0-9 _ -)',
    '  --quiet   only failures + a summary every 25 verified jobs',
    '',
  ].join('\n')
}

async function main() {
  let args: Args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (e) {
    process.stderr.write(`${red('error')} ${(e as Error).message}\n`)
    process.exit(2)
  }
  if (args.help) {
    process.stdout.write(usage() + '\n')
    return
  }
  QUIET = args.quiet

  const threads = os.cpus().length
  const model = cpuModel()
  const label = (args.label ?? `${model} · desktop`).slice(0, 48)
  const dev = args.device ?? deviceId()

  process.stdout.write(`\n  ${hot('■')} ${bold('LUSCA')} ${dim('· desktop neuron')}\n  ${dim('─'.repeat(44))}\n`)
  process.stdout.write(`  ${dim('cpu    ')} ${model} · ${threads} threads (1 used) · ${os.platform()} ${os.arch()}\n`)
  if (process.stdout.isTTY) process.stdout.write(`  ${dim('bench  ')} timing a 256×256 fp32 matmul…`)
  const bench = benchmarkCpu()
  if (process.stdout.isTTY) process.stdout.write('\r\x1b[2K')
  const zone: Zone = zoneFor(bench.gflops)
  const zinfo = ZONES.find((z) => z.zone === zone) ?? ZONES[0]
  process.stdout.write(
    `  ${dim('bench  ')} ${bold(fmtG(bench.gflops))} GFLOPS ${dim(`(median of ${bench.runs.length} · N=${bench.n} · 1 thread)`)} → ${hot(zone)} ${dim(`· ${zinfo.name} · ink bonus ×${zinfo.bonus.toFixed(2)}`)}\n`,
  )
  process.stdout.write(`  ${dim('server ')} ${args.server}\n`)
  process.stdout.write(`  ${dim('label  ')} ${label}\n`)
  process.stdout.write(`  ${dim('ink to ')} ${args.wallet ? shortAddr(args.wallet) : `this device ${dim(`(${dev})`)}`}\n`)
  process.stdout.write(`  ${dim('─'.repeat(44))}\n\n`)

  // session state
  const startedAt = Date.now()
  let ws: WebSocket | null = null
  let neuronId: string | null = null
  let stopping = false
  let attempt = 0
  let jobs = 0
  let verified = 0
  let failed = 0
  let ink = 0
  let flops = 0
  let errStreak = 0
  let warmupLogged = false
  let requestTimer: NodeJS.Timeout | null = null
  let watchdog: NodeJS.Timeout | null = null
  let reconnectTimer: NodeJS.Timeout | null = null
  let reRegisterTimer: NodeJS.Timeout | null = null
  let lastNeuronsLog = 0
  const mine = new Set<string>() // job ids we answered (attribution across re-registers)

  const send = (msg: ClientMsg): boolean => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false
    try {
      ws.send(JSON.stringify(msg))
      return true
    } catch (e) {
      warn(`send failed: ${(e as Error).message}`)
      return false
    }
  }

  const clearTimers = () => {
    if (requestTimer) clearTimeout(requestTimer)
    if (watchdog) clearTimeout(watchdog)
    if (reRegisterTimer) clearTimeout(reRegisterTimer)
    requestTimer = watchdog = reRegisterTimer = null
  }

  const backoff = () => Math.round(Math.min(15000, 1500 * 2 ** Math.max(0, errStreak - 1)) * (0.8 + Math.random() * 0.4))

  const register = () => {
    send({
      t: 'neuron.register',
      label,
      zone, // advisory: the coordinator re-derives the zone from gflops
      gflops: Math.round(bench.gflops * 100) / 100,
      kind: 'desktop',
      wallet: args.wallet,
      adapter: {
        backend: 'cpu-js',
        vendor: model.slice(0, 64),
        architecture: `${os.arch()} · ${threads} threads`,
        deviceId: dev,
        description: `${model} (${os.platform()})`.slice(0, 96),
        cores: String(threads),
        timing: 'cpu',
        runtime: `node ${process.version}`,
      },
    })
  }

  const scheduleRegister = (ms: number, why: string) => {
    if (reRegisterTimer || stopping) return
    info(dim(`${why} — re-registering in ${Math.ceil(ms / 1000)} s`))
    reRegisterTimer = setTimeout(() => {
      reRegisterTimer = null
      if (!stopping) register()
    }, ms)
  }

  /** Ask for the next job; re-ask if nothing arrives (the server keeps one request queued). */
  const requestJob = (delay = 0) => {
    if (requestTimer) clearTimeout(requestTimer)
    if (watchdog) clearTimeout(watchdog)
    requestTimer = watchdog = null
    requestTimer = setTimeout(() => {
      requestTimer = null
      if (stopping || !neuronId) return
      if (!send({ t: 'job.request' })) return
      watchdog = setTimeout(() => {
        watchdog = null
        if (stopping || !neuronId) return
        info(dim('no job for 30 s — asking again'))
        requestJob()
      }, 30_000)
    }, delay)
  }

  const summary = () =>
    `${fmtDur(Date.now() - startedAt)} · ${jobs} jobs · ${verified} verified · ${failed} failed · ${fmtFlop(flops)} · ${hot(`${fmtInk(ink)} INK`)}`

  const handleJob = (job: SimJob) => {
    if (watchdog) {
      clearTimeout(watchdog)
      watchdog = null
    }
    try {
      if (job.kind !== 'simmatrix') throw new Error(`unknown job kind ${String(job.kind)}`)
      const { rows, cols, dim: d } = job
      if (!(rows > 0 && cols > 0 && d > 0)) throw new Error(`empty job ${rows}×${cols}×${d}`)
      const a = b64ToF32(job.a)
      const b = b64ToF32(job.b)
      if (a.length < rows * d || b.length < cols * d) throw new Error(`payload too short for ${rows}×${cols}×${d}`)
      const t0 = performance.now()
      const r = bestMatchesCPU(a, b, rows, cols, d)
      const ms = performance.now() - t0
      const f = Number.isFinite(job.flops) && job.flops > 0 ? job.flops : 2 * rows * cols * d
      mine.add(job.id)
      if (mine.size > 2000) mine.delete(mine.values().next().value as string)
      if (!send({ t: 'job.result', result: { id: job.id, best: r.best, sim: r.sim, ms: Math.round(ms * 100) / 100 } })) {
        warn(`job ${shortId(job.id)} computed but the socket closed before sending`)
        return
      }
      jobs++
      flops += f
      errStreak = 0
      info(`job ${bone(shortId(job.id))} · ${rows}×${cols}×${d} · ${fmtFlop(f)} · ${ms.toFixed(ms < 10 ? 1 : 0)} ms · ${fmtG(f / (Math.max(ms, 0.001) * 1e6))} GFLOPS eff.`)
      // One job at a time; the coordinator keeps one request queued, so ask right behind the result.
      if (!args.jobs || verified + 1 < args.jobs) requestJob(0)
    } catch (e) {
      errStreak++
      bad(`job ${shortId(job.id)} rejected locally: ${(e as Error).message}`)
      requestJob(backoff())
    }
  }

  const handleInk = (ev: InkEvent) => {
    if (ev.neuronId !== neuronId && !mine.has(ev.jobId)) return
    if (ev.verified) {
      verified++
      ink += ev.ink
      good(`${bone('verified')} ${hot(`+${fmtInk(ev.ink)} INK`)} ${dim(`· ${ev.reason}`)} · total ${bold(fmtInk(ink))} INK · ${verified}/${verified + failed}`)
      if (QUIET && verified % 25 === 0) line(dim('·'), summary(), true)
    } else {
      failed++
      bad(`rejected · ${ev.reason}`)
      if (!args.jobs || verified < args.jobs) requestJob(200) // harmless if one is already queued
    }
    if (args.jobs && verified >= args.jobs) void shutdown(`reached ${args.jobs} verified job${args.jobs === 1 ? '' : 's'}`)
  }

  const handleError = (msg: string) => {
    errStreak++
    const cool = /retry in (\d+)\s*s/i.exec(msg) ?? /re-register in (\d+)\s*s/i.exec(msg)
    if (/warming up/i.test(msg)) {
      if (!warmupLogged) warn('corpus warming up — the request stays queued; the first job follows when pages arrive')
      warmupLogged = true
      if (watchdog) clearTimeout(watchdog)
      watchdog = null
      requestJob(Math.max(backoff(), 5000)) // harmless re-ask in case the queued request was dropped
    } else if (/register as a neuron/i.test(msg)) {
      warn('coordinator forgot this neuron — re-registering')
      neuronId = null
      register()
    } else if (/consecutive failed jobs|cooling down/i.test(msg)) {
      bad(msg)
      neuronId = null
      if (requestTimer) clearTimeout(requestTimer)
      if (watchdog) clearTimeout(watchdog)
      requestTimer = watchdog = null
      scheduleRegister(cool ? Number(cool[1]) * 1000 + 500 : 30_000, 'cooling down')
    } else if (/unknown or expired job/i.test(msg)) {
      warn('result arrived after the job expired — requesting a fresh one')
      requestJob(200)
    } else if (/pool is full/i.test(msg)) {
      scheduleRegister(Math.max(backoff(), 15_000), 'neuron pool is full')
    } else {
      const wait = backoff()
      warn(`coordinator: ${msg} — retry in ${Math.round(wait / 1000)} s`)
      if (neuronId) requestJob(wait)
      else scheduleRegister(wait, 'not registered')
    }
  }

  const connect = () => {
    if (stopping) return
    reconnectTimer = null
    info(`connecting to ${args.server}${attempt ? dim(` (attempt ${attempt + 1})`) : ''}`)
    const sock = new WebSocket(args.server, { handshakeTimeout: 10_000, perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 })
    ws = sock
    let registered = false
    const join = () => {
      if (registered) return
      registered = true
      register()
    }
    sock.on('open', () => {
      attempt = 0
      good('connected · registering')
      join()
    })
    sock.on('message', (data, isBinary) => {
      if (isBinary) return
      let msg: ServerMsg
      try {
        msg = JSON.parse(data.toString()) as ServerMsg
      } catch {
        return
      }
      try {
        switch (msg.t) {
          case 'hello':
            join() // greeting on every (re)connect; register once per socket
            return
          case 'neuron.ok': {
            const n: NeuronInfo = msg.neuron
            const first = neuronId === null
            neuronId = n.id
            errStreak = 0
            warmupLogged = false
            if (first) good(`registered neuron ${bone(shortId(n.id))} · ${hot(n.zone)} · ${fmtG(n.gflops)} GFLOPS · ${n.kind}${n.wallet ? ` · ${shortAddr(n.wallet)}` : ''}`)
            requestJob(0)
            return
          }
          case 'job':
            handleJob(msg.job)
            return
          case 'ink':
            handleInk(msg.event)
            return
          case 'error':
            handleError(msg.msg || 'unknown error')
            return
          case 'neurons': {
            const now = Date.now()
            if (!neuronId || now - lastNeuronsLog < 60_000) return
            lastNeuronsLog = now
            const ranked = msg.neurons.slice().sort((x, y) => y.ink - x.ink)
            const pos = ranked.findIndex((x) => x.id === neuronId)
            const pooled = ranked.reduce((s, x) => s + x.gflops, 0)
            if (pos >= 0) info(dim(`rank #${pos + 1} of ${ranked.length} neurons · pool ${fmtG(pooled)} GFLOPS`))
            return
          }
          default:
            return // crawl firehose (agents, pages, traces…) — not ours
        }
      } catch (e) {
        warn(`message handler failed: ${(e as Error)?.message ?? e}`)
      }
    })
    sock.on('error', (e: Error & { code?: string }) => {
      if (stopping) return
      if (e.code === 'ECONNREFUSED') warn(`coordinator unreachable at ${args.server} — is the server running? (npm run server)`)
      else warn(`socket error: ${e.message}`)
    })
    sock.on('close', (code) => {
      if (ws === sock) ws = null
      clearTimers()
      const had = neuronId !== null
      neuronId = null
      if (stopping) return
      attempt++
      const wait = Math.round(Math.min(30_000, 1000 * 2 ** Math.min(attempt - 1, 5) * (0.8 + Math.random() * 0.4)))
      ;(had ? bad : warn)(`${had ? 'connection lost' : 'disconnected'}${code && code !== 1006 ? ` (code ${code})` : ''} — reconnecting in ${(wait / 1000).toFixed(1)} s`)
      reconnectTimer = setTimeout(connect, wait)
    })
  }

  const shutdown = async (why: string) => {
    if (stopping) return
    stopping = true
    clearTimers()
    if (reconnectTimer) clearTimeout(reconnectTimer)
    line(dim('·'), why, true)
    const sock = ws
    if (sock && sock.readyState === WebSocket.OPEN) {
      send({ t: 'neuron.leave' })
      await new Promise<void>((resolve) => {
        const done = setTimeout(resolve, 1500)
        sock.once('close', () => {
          clearTimeout(done)
          resolve()
        })
        sock.close(1000, 'neuron leaving')
      })
    } else if (sock) {
      sock.terminate()
    }
    process.stdout.write(`\n  ${dim('session')} ${summary()}\n\n`)
    process.exit(0)
  }

  process.on('SIGINT', () => void shutdown('Ctrl-C — leaving the pool'))
  process.on('SIGTERM', () => void shutdown('terminated — leaving the pool'))
  process.on('unhandledRejection', (r) => warn(`unhandled rejection: ${String(r)}`))
  connect()
}

void main()
