// LUSCA hub: REST API, production static hosting and the /ws broadcast socket.
//
// server/index.ts creates the hub first (so its `emit` can be handed to the
// crawler / trainer / coordinator), then binds the modules and listens.
// Everything here is defensive: a throwing module degrades one field of one
// response, never the process.

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { WebSocketServer, WebSocket, type RawData } from 'ws'
import type { ClientMsg, Hello, ModelInfo, SectorInfo, ServerMsg, Stats } from '../shared/protocol.ts'
import { SECTORS } from '../shared/sectors.ts'
import { SPAWN_TTL_MS, type CoordinatorApi, type CrawlerApi, type Emit, type NeuronConn, type TrainerApi } from './contracts.ts'
import type { LuscaCoordinator } from './neurons/coordinator.ts'
import { parseV6 } from './crawler/netguard.ts'

// ─── logging ────────────────────────────────────────────────────────────────

const useColor = !process.env.NO_COLOR && (!!process.stdout.isTTY || (!!process.env.FORCE_COLOR && process.env.FORCE_COLOR !== '0'))
const paint = (code: string, s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s)
export const ansi = {
  orange: (s: string) => paint('38;2;255;77;0', s),
  dim: (s: string) => paint('2', s),
  bold: (s: string) => paint('1', s),
  red: (s: string) => paint('31', s),
  yellow: (s: string) => paint('33', s),
}

function stamp() {
  return ansi.dim(new Date().toISOString().slice(11, 19))
}

export const log = {
  info: (tag: string, ...a: unknown[]) => console.log(stamp(), ansi.orange(`[${tag}]`), ...a),
  warn: (tag: string, ...a: unknown[]) => console.warn(stamp(), ansi.yellow(`[${tag}]`), ...a),
  error: (tag: string, ...a: unknown[]) => console.error(stamp(), ansi.red(`[${tag}]`), ...a),
}

/** Log a recurring failure at most once per 30 s per key (e.g. a stats() that throws every tick). */
const lastLogged = new Map<string, number>()
function logThrottled(key: string, err: unknown) {
  const now = Date.now()
  if ((lastLogged.get(key) ?? 0) + 30_000 > now) return
  lastLogged.set(key, now)
  log.error('hub', `${key}:`, err instanceof Error ? (err.stack ?? err.message) : err)
}

function safe<T>(key: string, fn: () => T, fallback: T): T {
  try {
    const v = fn()
    return v === undefined || v === null ? fallback : v
  } catch (e) {
    logThrottled(key, e)
    return fallback
  }
}

// ─── types / defaults ───────────────────────────────────────────────────────

export type HubCoordinator = CoordinatorApi & Partial<Pick<LuscaCoordinator, 'ledger' | 'balance'>>

export interface Modules {
  crawler: CrawlerApi
  trainer: TrainerApi
  coordinator: HubCoordinator
}

export interface HubOptions {
  /** Built client (vite build output). Served when it contains index.html. */
  distDir: string | null
  /** Serve dist/ even when NODE_ENV=development. */
  forceStatic?: boolean
  /**
   * Trust X-Forwarded-For for client IPs (behind a reverse proxy): `true` / 1 = take
   * the rightmost entry (appended by our proxy), N = the N-th from the right (N
   * proxies in a chain). Honoured only for requests arriving from `trustedProxies`.
   */
  trustProxy?: boolean | number
  /** Addresses of the reverse proxies allowed to set X-Forwarded-For (default: loopback). */
  trustedProxies?: string[]
  /** Extra allowed CORS origins in addition to localhost ones. */
  corsOrigins?: string[]
}

export interface Hub {
  emit: Emit
  bind(m: Modules): void
  listen(port: number, host?: string): Promise<number>
  close(): Promise<void>
  clientCount(): number
  server: http.Server
}

const ZERO_CRAWL: ReturnType<CrawlerApi['stats']> = {
  pages: 0, tokens: 0, bytes: 0, domains: 0, frontier: 0, rejected: 0, dupes: 0, errors: 0,
  agentsActive: 0, agentsTotal: 0, pagesPerMin: 0, tokensPerMin: 0, uptime: 0,
}
const ZERO_NEURONS: ReturnType<CoordinatorApi['stats']> = { neurons: 0, gflops: 0, jobsDone: 0, jobsVerified: 0, inkIssued: 0 }
const EMPTY_MODEL: ModelInfo = { name: 'SEPIA-0', params: 0, arch: '—', vocab: 0, step: 0, loss: 0, val: null, corpusChars: 0, stepsPerSec: 0 }
const emptySectors = (): SectorInfo[] => SECTORS.map((s) => ({ id: s.id, pages: 0, tokens: 0, frontier: 0, agents: 0 }))

// ─── limits ─────────────────────────────────────────────────────────────────

const BODY_LIMIT = 16 * 1024
const WS_MAX_PAYLOAD = 1024 * 1024        // inbound; job results are a few KB
const SOFT_BUFFER = 4 * 1024 * 1024       // above this, skip non-essential / snapshot messages for that client
const HARD_BUFFER = 20 * 1024 * 1024      // above this the client is hopelessly behind → terminate (largest job ≈ 11.6 MB)
const SLOW_CLIENT_MS = 30_000             // continuously above SOFT_BUFFER this long → terminate
const TOTAL_BUFFER_LIMIT = 512 * 1024 * 1024 // all clients together: shed non-essential traffic, defer neuron jobs
const HEARTBEAT_MS = 30_000
const STATS_MS = 1_000
const MAX_CLIENTS = 2_000
const MAX_CLIENTS_PER_IP = 64
const NON_ESSENTIAL = new Set<ServerMsg['t']>(['trace', 'agent', 'discover', 'reject'])
/** Snapshots replaced by the next one: skipped (not queued) for a backed-up client. */
const SNAPSHOT = new Set<ServerMsg['t']>(['stats', 'neurons'])
const DIRECT_ONLY = new Set<ServerMsg['t']>(['job', 'neuron.ok'])
const AGENT_COALESCE_MS = 100             // 'agent' snapshots: latest per agent id within this window
const SEND_BUDGET_PER_SEC = 60_000        // ws sends/s across clients before non-essential traffic is sampled out
const HELLO_CACHE_MS = 1_000
const GENERATE_CONCURRENCY = 2
const GENERATE_TIMEOUT_MS = 20_000
const MSG_RATE = 30                        // inbound ws messages per second (sustained)
const MSG_BURST = 90
const SPAWNS_PER_IP_LIVE = 2               // spawned agents per IP within SPAWN_TTL_MS (they retire after it)
const SPAWNS_PER_HOUR = 10                 // all clients together

/** Sliding-window per-key limiter. take() → 0 when allowed (and recorded), else ms until allowed. */
function createLimiter(windowMs: number, max: number) {
  const hits = new Map<string, number[]>()
  const sweep = setInterval(() => {
    const cutoff = Date.now() - windowMs
    for (const [k, ts] of hits) if (!ts.length || ts[ts.length - 1] <= cutoff) hits.delete(k)
  }, 60_000)
  sweep.unref?.()
  const live = (key: string, now: number) => {
    const ts = (hits.get(key) ?? []).filter((t) => t > now - windowMs)
    hits.set(key, ts)
    return ts
  }
  return {
    /** ms until a take() would be allowed (0 = now); records nothing. */
    check(key: string): number {
      const now = Date.now()
      const ts = live(key, now)
      return ts.length >= max ? ts[0] + windowMs - now : 0
    },
    take(key: string): number {
      const now = Date.now()
      const ts = live(key, now)
      if (ts.length >= max) return ts[0] + windowMs - now
      ts.push(now)
      return 0
    },
    stop: () => clearInterval(sweep),
  }
}

/** Limiter key for an address: IPv4-mapped IPv6 unwrapped, IPv6 reduced to its /64 (one subscriber). */
export function ipKey(raw: string): string {
  let ip = raw.trim().replace(/^\[|\]$/g, '')
  if (/^::ffff:\d{1,3}(\.\d{1,3}){3}$/i.test(ip)) ip = ip.slice(7)
  if (isIP(ip) === 6) {
    const h = parseV6(ip)
    if (h) return `${h.slice(0, 4).map((x) => x.toString(16)).join(':')}::/64`
  }
  return ip || 'unknown'
}

function isLoopbackAddr(ip: string): boolean {
  const s = ip.replace(/^::ffff:/i, '')
  return s === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(s)
}

class HttpError extends Error {
  status: number
  headers?: Record<string, string>
  constructor(status: number, message: string, headers?: Record<string, string>) {
    super(message)
    this.status = status
    this.headers = headers
  }
}

// ─── static files ───────────────────────────────────────────────────────────

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream',
  '.ktx2': 'image/ktx2',
  '.hdr': 'application/octet-stream',
}
const COMPRESSIBLE = /^(text\/|application\/(json|javascript|xml|manifest\+json|wasm)|image\/svg\+xml|model\/gltf\+json)/

/** In-memory gzip cache for static assets (keyed by path, invalidated by mtime/size). */
const gzCache = new Map<string, { mtimeMs: number; size: number; gz: Buffer }>()
let gzBytes = 0
const GZ_CACHE_MAX = 64 * 1024 * 1024

function gzipCached(file: string, st: fs.Stats): Promise<Buffer> {
  const hit = gzCache.get(file)
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return Promise.resolve(hit.gz)
  return fs.promises.readFile(file).then(
    (buf) =>
      new Promise<Buffer>((resolve, reject) =>
        zlib.gzip(buf, { level: 6 }, (err, gz) => {
          if (err) return reject(err)
          if (hit) gzBytes -= hit.gz.length
          if (gz.length < GZ_CACHE_MAX / 4) {
            while (gzBytes + gz.length > GZ_CACHE_MAX && gzCache.size) {
              const [k, v] = gzCache.entries().next().value as [string, { gz: Buffer }]
              gzCache.delete(k)
              gzBytes -= v.gz.length
            }
            gzCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, gz })
            gzBytes += gz.length
          }
          resolve(gz)
        }),
      ),
  )
}

function acceptsGzip(req: http.IncomingMessage): boolean {
  const ae = req.headers['accept-encoding']
  return typeof ae === 'string' && /\bgzip\b/.test(ae)
}

// ─── hub ────────────────────────────────────────────────────────────────────

interface Client {
  id: string
  ws: WebSocket
  ip: string
  alive: boolean
  conn: NeuronConn
  tokens: number
  refillAt: number
  dropped: number
  connectedAt: number
  /** Since when the socket has been continuously above SOFT_BUFFER (0 = not). */
  overSoftSince: number
}

export function createHub(opts: HubOptions): Hub {
  let modules: Modules | null = null
  const clients = new Set<Client>()
  const perIp = new Map<string, number>()
  const spawnLimit = createLimiter(10_000, 1)
  const spawnLiveLimit = createLimiter(SPAWN_TTL_MS, SPAWNS_PER_IP_LIVE)
  const spawnGlobalLimit = createLimiter(60 * 60_000, SPAWNS_PER_HOUR)
  const generateLimit = createLimiter(60_000, 30)
  const pagesLimit = createLimiter(60_000, 60)
  const helloLimit = createLimiter(60_000, 60)
  const statsLimit = createLimiter(60_000, 120)
  const wsConnectLimit = createLimiter(10_000, 20)
  const limiters = [spawnLimit, spawnLiveLimit, spawnGlobalLimit, generateLimit, pagesLimit, helloLimit, statsLimit, wsConnectLimit]
  let generating = 0
  let shuttingDown = false
  let statsTimer: NodeJS.Timeout | null = null
  let heartbeatTimer: NodeJS.Timeout | null = null
  let agentTimer: NodeJS.Timeout | null = null
  const pendingAgents = new Map<number, ServerMsg>()
  let totalBuffered = 0
  let sendWindowAt = 0
  let sendWindowCount = 0
  let helloCache: { at: number; json: string } | null = null
  let loopbackOnly = false
  const startedAt = Date.now()

  const corsExtra = new Set((opts.corsOrigins ?? []).map((o) => o.trim().replace(/\/$/, '')).filter(Boolean))
  const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|[a-z0-9-]+\.localhost)(:\d{1,5})?$/i
  const LOCAL_HOST_HEADER = /^(localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\]|[a-z0-9-]+\.localhost)(:\d{1,5})?$/i
  const trustHops = typeof opts.trustProxy === 'number' ? Math.max(0, Math.floor(opts.trustProxy)) : opts.trustProxy ? 1 : 0
  const trustedProxies = new Set((opts.trustedProxies ?? []).map((s) => s.trim().replace(/^::ffff:/i, '')).filter(Boolean))

  const distDir = opts.distDir ? path.resolve(opts.distDir) : null
  const staticEnabled = !!distDir && (opts.forceStatic || process.env.NODE_ENV !== 'development')
  let distCheck = { at: 0, ok: false }
  function distReady(): boolean {
    if (!staticEnabled || !distDir) return false
    const now = Date.now()
    if (now - distCheck.at > 2_000) distCheck = { at: now, ok: fs.existsSync(path.join(distDir, 'index.html')) }
    return distCheck.ok
  }

  // ── payload builders ──

  function buildStats(): Stats {
    if (!modules) return { ...ZERO_CRAWL, ...ZERO_NEURONS }
    const m = modules
    return { ...ZERO_CRAWL, ...safe('crawler.stats', () => m.crawler.stats(), ZERO_CRAWL), ...safe('coordinator.stats', () => m.coordinator.stats(), ZERO_NEURONS) }
  }

  function buildSectors(): SectorInfo[] {
    if (!modules) return emptySectors()
    const m = modules
    return safe('crawler.sectors', () => m.crawler.sectors(), emptySectors())
  }

  function buildHello(): Hello {
    const m = modules
    if (!m) {
      return {
        t: 'hello', mode: 'live', serverTime: Date.now(), agents: [], stats: buildStats(), sectors: emptySectors(), domains: [],
        recent: [], traces: [], loss: [], model: EMPTY_MODEL, samples: [], neurons: [],
      }
    }
    return {
      t: 'hello',
      mode: 'live',
      serverTime: Date.now(),
      agents: safe('crawler.agents', () => m.crawler.agents(), []),
      stats: buildStats(),
      sectors: buildSectors(),
      domains: safe('crawler.domains', () => m.crawler.domains(), []),
      recent: safe('crawler.recent', () => m.crawler.recent(60), []),
      traces: safe('crawler.traces', () => m.crawler.traces(120), []),
      loss: safe('trainer.lossHistory', () => m.trainer.lossHistory(), []),
      model: safe('trainer.info', () => m.trainer.info(), EMPTY_MODEL),
      samples: safe('trainer.samples', () => m.trainer.samples(), []),
      neurons: safe('coordinator.neurons', () => m.coordinator.neurons(), []),
    }
  }

  /** Serialized hello, rebuilt at most once per second and shared by REST and every ws greeting. */
  function helloJson(): string {
    const now = Date.now()
    if (helloCache && now - helloCache.at < HELLO_CACHE_MS && modules) return helloCache.json
    const json = JSON.stringify(buildHello())
    helloCache = { at: now, json }
    return json
  }

  // ── websocket fan-out ──

  function sendRaw(c: Client, data: string) {
    if (c.ws.readyState !== WebSocket.OPEN) return
    if (c.ws.bufferedAmount > HARD_BUFFER) {
      log.warn('ws', `terminating ${c.id} (${c.ip}): ${(c.ws.bufferedAmount / 1048576).toFixed(0)} MB backlog`)
      c.ws.terminate()
      return
    }
    c.ws.send(data, (err) => {
      if (err) logThrottled('ws.send', err)
    })
  }

  function sendTo(c: Client, msg: ServerMsg) {
    let data: string
    try {
      data = JSON.stringify(msg)
    } catch (e) {
      logThrottled(`serialize(${msg.t})`, e)
      return
    }
    sendRaw(c, data)
  }

  /** Account `cost` sends in the current 1 s window; false when the window budget is spent. */
  function budget(cost: number, essential: boolean): boolean {
    const now = Date.now()
    if (now - sendWindowAt >= 1000) {
      sendWindowAt = now
      sendWindowCount = 0
    }
    if (!essential && sendWindowCount + cost > SEND_BUDGET_PER_SEC) return false
    sendWindowCount += cost
    return true
  }

  function broadcast(msg: ServerMsg) {
    if (clients.size === 0) return
    const skippable = NON_ESSENTIAL.has(msg.t)
    const snapshot = SNAPSHOT.has(msg.t)
    // Shared CPU / memory pressure: sample out the live trace stream rather than stall the event loop.
    if (skippable && (totalBuffered > TOTAL_BUFFER_LIMIT || !budget(clients.size, false))) return
    if (!skippable) budget(clients.size, true)
    const data = JSON.stringify(msg) // serialize once for every client
    for (const c of clients) {
      if (c.ws.readyState !== WebSocket.OPEN) continue
      const buffered = c.ws.bufferedAmount
      if (buffered > HARD_BUFFER) {
        log.warn('ws', `terminating ${c.id} (${c.ip}): ${(buffered / 1048576).toFixed(0)} MB backlog`)
        c.ws.terminate()
        continue
      }
      if ((skippable || snapshot) && buffered > SOFT_BUFFER) {
        c.dropped++
        continue
      }
      sendRaw(c, data)
    }
  }

  function flushAgents() {
    agentTimer = null
    const list = [...pendingAgents.values()]
    pendingAgents.clear()
    for (const m of list) {
      try {
        broadcast(m)
      } catch (e) {
        logThrottled('broadcast(agent)', e)
      }
    }
  }

  const emit: Emit = (msg) => {
    try {
      if (!msg || typeof msg !== 'object' || shuttingDown) return
      if (DIRECT_ONLY.has(msg.t)) return // per-connection replies are never broadcast
      if (clients.size === 0) return
      if (msg.t === 'agent') {
        // An agent emits several snapshots per state change: send only the latest per window.
        pendingAgents.set(msg.agent.id, msg)
        if (!agentTimer) {
          agentTimer = setTimeout(flushAgents, AGENT_COALESCE_MS)
          agentTimer.unref?.()
        }
        return
      }
      broadcast(msg)
    } catch (e) {
      logThrottled(`broadcast(${(msg as { t?: string })?.t})`, e)
    }
  }

  const wss = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_PAYLOAD, perMessageDeflate: false, clientTracking: false })
  wss.on('error', (e) => log.error('ws', e))

  function rawToString(data: RawData): string {
    if (Buffer.isBuffer(data)) return data.toString('utf8')
    if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
    return Buffer.from(data).toString('utf8')
  }

  function takeToken(c: Client): boolean {
    const now = Date.now()
    c.tokens = Math.min(MSG_BURST, c.tokens + ((now - c.refillAt) / 1000) * MSG_RATE)
    c.refillAt = now
    if (c.tokens < 1) return false
    c.tokens -= 1
    return true
  }

  function onConnection(ws: WebSocket, ip: string) {
    const id = randomUUID()
    const client: Client = {
      id,
      ws,
      ip,
      alive: true,
      conn: {
        id,
        ip,
        send: (msg) => sendTo(client, msg),
        // Under server-wide buffer pressure every socket reports as backed up, so no jobs are issued.
        buffered: () => (totalBuffered > TOTAL_BUFFER_LIMIT ? Number.MAX_SAFE_INTEGER : ws.bufferedAmount),
        close: (code, reason) => {
          try {
            ws.close(code, reason)
          } catch {
            ws.terminate()
          }
        },
      },
      tokens: MSG_BURST,
      refillAt: Date.now(),
      dropped: 0,
      connectedAt: Date.now(),
      overSoftSince: 0,
    }
    clients.add(client)
    perIp.set(ip, (perIp.get(ip) ?? 0) + 1)

    ws.on('error', (e) => logThrottled('ws.client', e))
    // Liveness is proven only by answering pings: a client that writes but never reads still gets reaped.
    ws.on('pong', () => {
      client.alive = true
    })
    ws.on('message', (data, isBinary) => {
      if (isBinary) return
      if (!takeToken(client)) {
        // A client hammering far beyond the sustained rate is cut off.
        if (client.tokens < -MSG_BURST) ws.close(1008, 'rate limit')
        client.tokens -= 0.5
        return
      }
      let msg: unknown
      try {
        msg = JSON.parse(rawToString(data))
      } catch {
        return
      }
      if (!msg || typeof msg !== 'object') return
      const t = (msg as { t?: unknown }).t
      switch (t) {
        case 'neuron.register':
        case 'job.request':
        case 'job.result':
        case 'neuron.leave':
          if (modules) {
            const m = modules
            safe('coordinator.handle', () => m.coordinator.handle(client.conn, msg as ClientMsg), undefined)
          }
          return
        default:
          return // 'ping' and unknown messages are ignored
      }
    })
    ws.on('close', () => {
      clients.delete(client)
      const n = (perIp.get(ip) ?? 1) - 1
      if (n <= 0) perIp.delete(ip)
      else perIp.set(ip, n)
      if (modules) {
        const m = modules
        safe('coordinator.disconnect', () => m.coordinator.disconnect(client.conn), undefined)
      }
    })

    sendRaw(client, helloJson())
  }

  // ── http ──

  function clientIp(req: http.IncomingMessage): string {
    const peer = (req.socket.remoteAddress ?? 'unknown').replace(/^::ffff:/i, '')
    if (trustHops > 0 && (trustedProxies.size ? trustedProxies.has(peer) : isLoopbackAddr(peer))) {
      // Each proxy APPENDS the address it saw, so only the rightmost N entries are trustworthy;
      // anything further left is whatever the client chose to send.
      const xff = req.headers['x-forwarded-for']
      const list = (Array.isArray(xff) ? xff.join(',') : (xff ?? '')).split(',').map((s) => s.trim()).filter(Boolean)
      const pick = list[list.length - trustHops]
      if (pick && isIP(pick.replace(/^\[|\]$/g, ''))) return ipKey(pick)
    }
    return ipKey(peer)
  }

  /** Same-host, localhost, or explicitly configured origin. */
  function originAllowed(origin: string, hostHeader: string | undefined): boolean {
    const o = origin.trim().replace(/\/$/, '')
    if (LOCAL_ORIGIN.test(o) || corsExtra.has(o)) return true
    try {
      return !!hostHeader && new URL(o).host.toLowerCase() === hostHeader.toLowerCase()
    } catch {
      return false
    }
  }

  /** Bound to loopback: refuse foreign Host headers (DNS rebinding). */
  function hostAllowed(req: http.IncomingMessage): boolean {
    if (!loopbackOnly) return true
    const h = req.headers.host
    return !h || LOCAL_HOST_HEADER.test(h)
  }

  function applyCors(req: http.IncomingMessage, res: http.ServerResponse) {
    const origin = req.headers.origin
    if (!origin) return
    if (LOCAL_ORIGIN.test(origin) || corsExtra.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin)
      res.setHeader('Vary', 'Origin')
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
      res.setHeader('Access-Control-Max-Age', '600')
    }
  }

  function limit(lim: ReturnType<typeof createLimiter>, req: http.IncomingMessage, what: string) {
    const wait = lim.take(clientIp(req))
    if (wait > 0) throw new HttpError(429, `too many ${what} requests — slow down`, { 'Retry-After': String(Math.ceil(wait / 1000)) })
  }

  function requireJson(req: http.IncomingMessage) {
    // A cross-site form / no-cors fetch can only send text/plain, urlencoded or multipart
    // without a CORS preflight; insisting on JSON forces the preflight we refuse.
    const ct = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()
    if (ct !== 'application/json') throw new HttpError(415, 'Content-Type must be application/json')
  }

  function sendJson(req: http.IncomingMessage, res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
    let data: string
    try {
      data = JSON.stringify(body)
    } catch {
      status = 500
      data = '{"error":"serialization failed"}'
    }
    sendJsonText(req, res, status, data, headers)
  }

  function sendJsonText(req: http.IncomingMessage, res: http.ServerResponse, status: number, data: string, headers: Record<string, string> = {}) {
    const base: Record<string, string | number> = {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...headers,
    }
    if (data.length > 8192 && acceptsGzip(req)) {
      zlib.gzip(data, { level: 5 }, (err, gz) => {
        if (res.writableEnded || res.destroyed) return
        if (err) {
          res.writeHead(status, { ...base, 'Content-Length': Buffer.byteLength(data) })
          res.end(data)
          return
        }
        res.writeHead(status, { ...base, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding', 'Content-Length': gz.length })
        res.end(gz)
      })
      return
    }
    res.writeHead(status, { ...base, 'Content-Length': Buffer.byteLength(data) })
    res.end(data)
  }

  function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
    return new Promise((resolve, reject) => {
      // Oversized bodies are rejected with 413 but still drained (so the client
      // reliably reads the response) up to a hard cap, beyond which we hang up.
      const DRAIN_CAP = 1024 * 1024
      const chunks: Buffer[] = []
      let size = 0
      let done = false
      const tooLarge = () => {
        done = true
        reject(new HttpError(413, `body exceeds ${BODY_LIMIT} bytes`, { Connection: 'close' }))
      }
      req.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (done) {
          if (size > DRAIN_CAP) req.destroy()
          return
        }
        if (size > BODY_LIMIT) return tooLarge()
        chunks.push(chunk)
      })
      const declared = Number(req.headers['content-length'] ?? 0)
      if (declared > BODY_LIMIT) {
        tooLarge() // the data listener keeps draining and hangs up past DRAIN_CAP
        return
      }
      req.on('end', () => {
        if (done) return
        done = true
        const text = Buffer.concat(chunks).toString('utf8')
        if (!text.trim()) return resolve({})
        try {
          resolve(JSON.parse(text))
        } catch {
          reject(new HttpError(400, 'invalid JSON body'))
        }
      })
      req.on('error', (e) => {
        if (done) return
        done = true
        reject(e)
      })
    })
  }

  function requireModules(): Modules {
    if (!modules) throw new HttpError(503, 'server is starting')
    return modules
  }

  async function handleApi(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    const method = req.method ?? 'GET'
    const p = url.pathname.replace(/\/+$/, '') || '/'
    if (method === 'OPTIONS') {
      res.writeHead(204, { 'Content-Length': 0 })
      res.end()
      return
    }
    const allow = (methods: string[]) => {
      if (!methods.includes(method)) throw new HttpError(405, 'method not allowed', { Allow: methods.join(', ') })
    }

    if (p === '/api/hello') {
      allow(['GET', 'HEAD'])
      limit(helloLimit, req, 'hello')
      return sendJsonText(req, res, 200, helloJson())
    }

    if (p === '/api/health') {
      allow(['GET', 'HEAD'])
      const mem = process.memoryUsage()
      return sendJson(req, res, 200, {
        ok: !!modules && !shuttingDown,
        uptime: Math.round((Date.now() - startedAt) / 1000),
        clients: clients.size,
        stats: buildStats(),
        model: modules ? safe('trainer.info', () => modules!.trainer.info(), EMPTY_MODEL) : EMPTY_MODEL,
        memory: { rssMB: Math.round(mem.rss / 1048576), heapMB: Math.round(mem.heapUsed / 1048576) },
        node: process.version,
        ts: Date.now(),
      })
    }

    if (p === '/api/stats') {
      allow(['GET', 'HEAD'])
      limit(statsLimit, req, 'stats')
      return sendJson(req, res, 200, { stats: buildStats(), sectors: buildSectors() })
    }

    const traceMatch = /^\/api\/agents\/(\d{1,6})\/traces$/.exec(p)
    if (traceMatch) {
      allow(['GET', 'HEAD'])
      const m = requireModules()
      const id = Number(traceMatch[1])
      const n = Math.min(200, Math.max(1, Number(url.searchParams.get('n')) || 200))
      return sendJson(req, res, 200, safe('crawler.agentTraces', () => m.crawler.agentTraces(id, n), []))
    }

    if (p === '/api/pages') {
      allow(['GET', 'HEAD'])
      const m = requireModules()
      limit(pagesLimit, req, 'page search')
      const sRaw = url.searchParams.get('sector')
      let sector: number | null = null
      if (sRaw !== null && sRaw !== '') {
        const s = Number(sRaw)
        if (!Number.isInteger(s) || s < 0 || s > 7) throw new HttpError(400, 'sector must be an integer 0..7')
        sector = s
      }
      const q = (url.searchParams.get('q') ?? '').slice(0, 200)
      const n = Math.min(200, Math.max(1, Number(url.searchParams.get('n')) || 200))
      return sendJson(req, res, 200, safe('crawler.searchPages', () => m.crawler.searchPages(q, sector, n), []))
    }

    if (p === '/api/generate') {
      allow(['POST'])
      requireJson(req)
      const m = requireModules()
      const body = (await readJsonBody(req)) as { prompt?: unknown; n?: unknown; temperature?: unknown }
      if (!body || typeof body !== 'object') throw new HttpError(400, 'expected a JSON object')
      if (body.prompt !== undefined && typeof body.prompt !== 'string') throw new HttpError(400, 'prompt must be a string')
      const prompt = (typeof body.prompt === 'string' ? body.prompt : '').replace(/\r\n?/g, '\n').slice(0, 200)
      const nRaw = body.n === undefined ? 240 : Number(body.n)
      if (!Number.isFinite(nRaw)) throw new HttpError(400, 'n must be a number')
      const n = Math.min(600, Math.max(1, Math.round(nRaw)))
      const tRaw = body.temperature === undefined ? 0.8 : Number(body.temperature)
      if (!Number.isFinite(tRaw)) throw new HttpError(400, 'temperature must be a number')
      const temperature = Math.min(2, Math.max(0.05, tRaw))

      const wait = generateLimit.take(clientIp(req))
      if (wait > 0) throw new HttpError(429, 'too many generations — slow down', { 'Retry-After': String(Math.ceil(wait / 1000)) })
      if (generating >= GENERATE_CONCURRENCY) throw new HttpError(503, 'SEPIA is busy — retry in a moment', { 'Retry-After': '1' })
      generating++
      let timer: NodeJS.Timeout | undefined
      try {
        const out = await Promise.race([
          Promise.resolve().then(() => m.trainer.generate(prompt, n, temperature)),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new HttpError(504, 'generation timed out')), GENERATE_TIMEOUT_MS)
          }),
        ])
        if (!out || typeof out.text !== 'string') throw new HttpError(500, 'generation failed')
        return sendJson(req, res, 200, { text: out.text, ms: Number.isFinite(out.ms) ? out.ms : 0 })
      } finally {
        if (timer) clearTimeout(timer)
        generating--
      }
    }

    if (p === '/api/spawn') {
      allow(['POST'])
      requireJson(req)
      const m = requireModules()
      const body = (await readJsonBody(req)) as { name?: unknown; owner?: unknown; sector?: unknown }
      if (!body || typeof body !== 'object') throw new HttpError(400, 'expected a JSON object')
      const name = typeof body.name === 'string' ? body.name.trim().toLowerCase() : ''
      if (!/^[a-z0-9-]{2,16}$/.test(name)) throw new HttpError(400, 'name must be 2–16 chars of a-z, 0-9 or -')
      const sector = Number(body.sector)
      if (!Number.isInteger(sector) || sector < 0 || sector > 7) throw new HttpError(400, 'sector must be an integer 0..7')
      let owner: string | null = null
      if (typeof body.owner === 'string') {
        // eslint-disable-next-line no-control-regex -- stripping control characters is the point
        owner = body.owner.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().slice(0, 64) || null
      } else if (body.owner !== undefined && body.owner !== null) {
        throw new HttpError(400, 'owner must be a string or null')
      }
      const ip = clientIp(req)
      const retry = (ms: number) => ({ 'Retry-After': String(Math.ceil(ms / 1000)) })
      const wait = spawnLimit.check(ip)
      if (wait > 0) throw new HttpError(429, `one spawn per 10 s — retry in ${Math.ceil(wait / 1000)} s`, retry(wait))
      const waitLive = spawnLiveLimit.check(ip)
      if (waitLive > 0) {
        throw new HttpError(429, `at most ${SPAWNS_PER_IP_LIVE} live spawned agents per address (they retire after ${Math.round(SPAWN_TTL_MS / 3_600_000)} h) — retry in ${Math.ceil(waitLive / 60_000)} min`, retry(waitLive))
      }
      const waitGlobal = spawnGlobalLimit.check('*')
      if (waitGlobal > 0) throw new HttpError(429, `the spawn budget for this hour is used up — retry in ${Math.ceil(waitGlobal / 60_000)} min`, retry(waitGlobal))
      let agent
      try {
        agent = m.crawler.spawn(name, owner, sector)
      } catch (e) {
        const code = (e as { code?: unknown })?.code
        const msg = ((e as Error)?.message || 'spawn failed').slice(0, 200)
        if (code === 'name-taken') throw new HttpError(409, msg)
        if (code === 'cap') throw new HttpError(429, msg, { 'Retry-After': '600' })
        throw new HttpError(400, msg)
      }
      // Budgets are charged only for spawns that happened.
      spawnLimit.take(ip)
      spawnLiveLimit.take(ip)
      spawnGlobalLimit.take('*')
      log.info('spawn', `${name} → arm ${SECTORS[sector]?.roman ?? sector}${owner ? ` (owner ${owner.slice(0, 12)})` : ''}`)
      return sendJson(req, res, 200, agent)
    }

    if (p === '/api/ledger') {
      allow(['GET', 'HEAD'])
      const m = requireModules()
      const wallet = url.searchParams.get('wallet')
      if (wallet) {
        const acc = m.coordinator.balance ? safe('coordinator.balance', () => m.coordinator.balance!(wallet.slice(0, 128)), null) : null
        return sendJson(req, res, 200, { wallet, account: acc })
      }
      const snap = m.coordinator.ledger ? safe('coordinator.ledger', () => m.coordinator.ledger!(), null) : null
      return sendJson(req, res, 200, snap ?? { updatedAt: Date.now(), totals: null, leaderboard: [] })
    }

    if (p === '/api/neurons') {
      allow(['GET', 'HEAD'])
      const m = requireModules()
      return sendJson(req, res, 200, safe('coordinator.neurons', () => m.coordinator.neurons(), []))
    }

    throw new HttpError(404, 'not found')
  }

  async function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    const method = req.method ?? 'GET'
    if (!distReady() || !distDir) {
      if (url.pathname === '/' && (method === 'GET' || method === 'HEAD')) {
        const html = `<!doctype html><meta charset="utf-8"><title>LUSCA server</title>
<body style="background:#0b0b0c;color:#ecebe6;font:15px/1.6 system-ui,sans-serif;padding:48px">
<h1 style="color:#ff4d00;letter-spacing:.08em">LUSCA</h1>
<p>The crawl server is running. The web client is not built here.</p>
<ul><li>Dev: <code>npm run dev</code> and open <a style="color:#ff4d00" href="http://localhost:5173">localhost:5173</a></li>
<li>Production: <code>npm run build</code>, then restart this server.</li>
<li>API: <a style="color:#ff4d00" href="/api/hello">/api/hello</a> · <a style="color:#ff4d00" href="/api/health">/api/health</a> · socket <code>/ws</code></li></ul></body>`
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(html), 'Cache-Control': 'no-store' })
        res.end(method === 'HEAD' ? undefined : html)
        return
      }
      throw new HttpError(404, 'not found')
    }
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'method not allowed', { Allow: 'GET, HEAD' })

    let rel: string
    try {
      rel = decodeURIComponent(url.pathname)
    } catch {
      throw new HttpError(400, 'bad path')
    }
    if (rel.includes('\0')) throw new HttpError(400, 'bad path')
    let file = path.resolve(distDir, '.' + path.posix.normalize('/' + rel))
    if (file !== distDir && !file.startsWith(distDir + path.sep)) throw new HttpError(403, 'forbidden')

    let st: fs.Stats | null = null
    try {
      st = await fs.promises.stat(file)
      if (st.isDirectory()) {
        file = path.join(file, 'index.html')
        st = await fs.promises.stat(file)
      }
    } catch {
      st = null
    }
    if (!st || !st.isFile()) {
      // SPA fallback for client routes (no extension, or the browser asks for html)
      const ext = path.extname(rel)
      const wantsHtml = (req.headers.accept ?? '').includes('text/html')
      if (ext && !wantsHtml) throw new HttpError(404, 'not found')
      file = path.join(distDir, 'index.html')
      try {
        st = await fs.promises.stat(file)
      } catch {
        throw new HttpError(404, 'not found')
      }
    }

    const ext = path.extname(file).toLowerCase()
    const type = MIME[ext] ?? 'application/octet-stream'
    const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`
    const immutable = /[\\/]assets[\\/]/.test(file.slice(distDir.length)) && ext !== '.html'
    const headers: Record<string, string | number> = {
      'Content-Type': type,
      'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : ext === '.html' ? 'no-cache' : 'public, max-age=300',
      ETag: etag,
      'Last-Modified': new Date(st.mtimeMs).toUTCString(),
      'X-Content-Type-Options': 'nosniff',
    }
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers)
      res.end()
      return
    }
    const compress = COMPRESSIBLE.test(type) && st.size > 1024 && acceptsGzip(req)
    if (compress) {
      const gz = await gzipCached(file, st)
      res.writeHead(200, { ...headers, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding', 'Content-Length': gz.length })
      res.end(method === 'HEAD' ? undefined : gz)
      return
    }
    res.writeHead(200, { ...headers, 'Content-Length': st.size })
    if (method === 'HEAD') {
      res.end()
      return
    }
    const stream = fs.createReadStream(file)
    stream.on('error', () => res.destroy())
    stream.pipe(res)
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      let url: URL
      try {
        url = new URL(req.url ?? '/', 'http://localhost')
      } catch {
        url = new URL('http://localhost/')
      }
      try {
        if (!hostAllowed(req)) throw new HttpError(421, 'unexpected Host header')
        applyCors(req, res)
        const isApi = url.pathname === '/api' || url.pathname.startsWith('/api/')
        // A foreign page must not drive the API from a visitor's browser (CSRF / DNS rebinding);
        // same-host, localhost and configured origins are fine, a missing Origin (curl, CLI) too.
        if (isApi && req.method !== 'OPTIONS' && req.headers.origin && !originAllowed(req.headers.origin, req.headers.host)) {
          throw new HttpError(403, 'origin not allowed')
        }
        if (isApi) await handleApi(req, res, url)
        else if (url.pathname === '/ws') throw new HttpError(426, 'websocket upgrade required', { Upgrade: 'websocket' })
        else await serveStatic(req, res, url)
      } catch (e) {
        const he = e instanceof HttpError ? e : null
        if (!he) logThrottled(`http ${req.method} ${url.pathname}`, e)
        if (res.headersSent || res.destroyed) {
          res.destroy()
          return
        }
        const status = he?.status ?? 500
        sendJson(req, res, status, { error: he?.message ?? 'internal error' }, he?.headers ?? {})
      }
    })()
  })
  server.requestTimeout = 30_000
  server.headersTimeout = 15_000
  server.keepAliveTimeout = 5_000
  server.on('clientError', (err, socket) => {
    if ((err as NodeJS.ErrnoException).code === 'ECONNRESET' || !socket.writable) {
      socket.destroy()
      return
    }
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
  })

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy())
    let pathname = ''
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname
    } catch {
      /* fallthrough → 404 */
    }
    const reject = (code: number, text: string) => {
      try {
        socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
      } catch {
        /* ignore */
      }
      socket.destroy()
    }
    if (pathname !== '/ws') return reject(404, 'Not Found')
    if (shuttingDown) return reject(503, 'Service Unavailable')
    if (!hostAllowed(req)) return reject(421, 'Misdirected Request')
    // WebSockets are not covered by CORS: check Origin here (no Origin = Node CLI neuron, allowed).
    const origin = req.headers.origin
    if (origin && !originAllowed(origin, req.headers.host)) return reject(403, 'Forbidden')
    const ip = clientIp(req)
    if (clients.size >= MAX_CLIENTS || (perIp.get(ip) ?? 0) >= MAX_CLIENTS_PER_IP) return reject(503, 'Service Unavailable')
    if (wsConnectLimit.take(ip) > 0) return reject(429, 'Too Many Requests')
    try {
      wss.handleUpgrade(req, socket, head, (ws) => {
        try {
          onConnection(ws, ip)
        } catch (e) {
          logThrottled('ws.connection', e)
          ws.terminate()
        }
      })
    } catch (e) {
      logThrottled('ws.upgrade', e)
      socket.destroy()
    }
  })

  function startTimers() {
    if (statsTimer) return
    statsTimer = setInterval(() => {
      // Slow-client accounting: total backlog (shared pressure) and per-client time above SOFT_BUFFER.
      const now = Date.now()
      let total = 0
      for (const c of clients) {
        const b = c.ws.bufferedAmount
        total += b
        if (b <= SOFT_BUFFER) c.overSoftSince = 0
        else if (!c.overSoftSince) c.overSoftSince = now
        else if (now - c.overSoftSince > SLOW_CLIENT_MS) {
          log.warn('ws', `terminating ${c.id} (${c.ip}): ${(b / 1048576).toFixed(1)} MB backlog for over ${SLOW_CLIENT_MS / 1000} s`)
          c.ws.terminate()
        }
      }
      totalBuffered = total
      if (clients.size === 0) return
      emit({ t: 'stats', stats: buildStats(), sectors: buildSectors() })
    }, STATS_MS)
    heartbeatTimer = setInterval(() => {
      for (const c of clients) {
        if (!c.alive) {
          c.ws.terminate()
          continue
        }
        c.alive = false
        try {
          c.ws.ping()
        } catch {
          c.ws.terminate()
        }
      }
    }, HEARTBEAT_MS)
  }

  return {
    emit,
    server,
    bind(m: Modules) {
      modules = m
    },
    clientCount: () => clients.size,
    listen(port: number, host?: string) {
      return new Promise<number>((resolve, reject) => {
        const onError = (e: Error) => {
          server.off('listening', onListening)
          reject(e)
        }
        const onListening = () => {
          server.off('error', onError)
          // Bound to loopback only: Host headers are checked against local names (DNS rebinding).
          loopbackOnly = !!host && /^(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|localhost|::1|\[::1\])$/i.test(host)
          server.on('error', (e) => log.error('http', e))
          startTimers()
          const addr = server.address()
          resolve(typeof addr === 'object' && addr ? addr.port : port)
        }
        server.once('error', onError)
        server.once('listening', onListening)
        if (host) server.listen(port, host)
        else server.listen(port)
      })
    },
    async close() {
      if (shuttingDown) return
      shuttingDown = true
      if (statsTimer) clearInterval(statsTimer)
      if (heartbeatTimer) clearInterval(heartbeatTimer)
      if (agentTimer) clearTimeout(agentTimer)
      agentTimer = null
      pendingAgents.clear()
      for (const l of limiters) l.stop()
      for (const c of clients) {
        try {
          c.ws.close(1001, 'server shutting down')
        } catch {
          c.ws.terminate()
        }
      }
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          for (const c of clients) c.ws.terminate()
          server.closeAllConnections?.()
          resolve()
        }, 2_000)
        t.unref?.()
        wss.close(() => undefined)
        server.close(() => {
          clearTimeout(t)
          resolve()
        })
        server.closeIdleConnections?.()
      })
    },
  }
}
