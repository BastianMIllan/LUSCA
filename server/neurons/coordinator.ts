// GPU neuron coordinator.
//
// Browser / desktop "neurons" do REAL, verifiable work for the crawl: semantic
// near-duplicate detection. Each job is a block cosine-similarity problem —
// the newest crawled page vectors (rows) against a cycling block of the corpus
// (cols) — and the neuron returns, per row, the best-matching column and its
// similarity. Every result is spot-checked on the CPU against the reference
// implementation in shared/vectorize.ts before any INK is issued, and verified
// matches above the duplicate threshold are reported back to the crawler.
//
// The INK ledger (per wallet / device / label) and lifetime network totals are
// persisted to <dataDir>/ledger.json so balances survive restarts.

import fs from 'node:fs'
import path from 'node:path'
import { randomInt } from 'node:crypto'
import { ZONES, zoneFor } from '../../shared/protocol.ts'
import type { ClientMsg, InkEvent, NeuronInfo, ServerMsg, SimJob, Zone } from '../../shared/protocol.ts'
import { VEC_DIM, bestMatchesCPU } from '../../shared/vectorize.ts'
import { f32ToB64 } from '../../shared/b64.ts'
import type { CoordinatorApi, CoordinatorOptions, NeuronConn } from '../contracts.ts'

// ─── tunables ────────────────────────────────────────────────────────────────

/** Rows (newest page vectors) per job, by depth zone. */
export const JOB_ROWS: Record<Zone, number> = { EPI: 16, MESO: 32, BATHY: 64, ABYSSO: 128, HADAL: 256 }
/** Corpus columns per job, by depth zone (capped by the corpus size). */
export const JOB_COLS: Record<Zone, number> = { EPI: 512, MESO: 1024, BATHY: 2048, ABYSSO: 4096, HADAL: 8192 }

/** Absolute tolerance for similarity agreement between GPU (f32) and CPU reference. */
export const SIM_TOLERANCE = 2e-3
/** Rows recomputed on the CPU per job (all rows when the job has fewer). */
export const SPOT_CHECK_ROWS = 4
/** Verified cosine similarity at/above which two distinct pages are near-duplicates. */
export const DUP_THRESHOLD = 0.92

const MIN_JOB_GAP_MS = 120          // per-neuron minimum spacing between job issues
const JOB_TIMEOUT_MS = 20_000       // an unanswered job counts as failed
const MAX_CONSEC_FAILS = 3          // then the neuron is dropped from the pool
const KICK_COOLDOWN_MS = 30_000     // a dropped connection may not re-register for this long
const MIN_CORPUS = 8                // below this, jobs are issued after a short delay
const SMALL_CORPUS_DELAY_MS = 600
const WARMUP_RETRY_MS = 1_500       // re-check cadence while the corpus is empty
const NEURONS_THROTTLE_MS = 500     // ≤ 2 'neurons' broadcasts per second on change
const NEURONS_HEARTBEAT_MS = 5_000  // plus an unconditional broadcast every 5 s
const LEDGER_SAVE_MS = 30_000
const MAX_NEURONS = 1_024
const MAX_BROADCAST_NEURONS = 500   // keep the 'neurons' payload bounded
const MAX_ACCOUNTS = 50_000
const LEADERBOARD_SIZE = 100
const MAX_MARKED_PAIRS = 100_000
const GFLOPS_MIN = 1
const GFLOPS_MAX = 200_000

// ─── pure helpers (exported for tests) ──────────────────────────────────────

/**
 * Float32Array → base64. Output is byte-for-byte identical to f32ToB64 from
 * shared/b64.ts (asserted in server/neurons/_test.ts) but uses Node's native
 * encoder: ~2 ms instead of ~160 ms for an 8 MB HADAL column block.
 */
export function encodeF32(arr: Float32Array): string {
  if (typeof Buffer !== 'undefined') return Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength).toString('base64')
  return f32ToB64(arr)
}

export function round2(x: number): number {
  return Math.round(x * 100) / 100
}

export function zoneIndex(zone: Zone): number {
  const i = ZONES.findIndex((z) => z.zone === zone)
  return i < 0 ? 0 : i
}

/**
 * INK for a verified job: 1 INK per 100 MFLOP of verified work, with a 15%
 * bonus per depth zone. Verified work always earns at least 0.01 so tiny
 * warm-up jobs still register on the ledger.
 */
export function inkFor(flops: number, zoneIdx: number): number {
  return Math.max(0.01, round2((flops / 1e8) * (1 + 0.15 * zoneIdx)))
}

/** Distinct random row indices to spot-check (all rows when rows ≤ k). Uses a CSPRNG. */
export function pickCheckRows(rows: number, k = SPOT_CHECK_ROWS): number[] {
  if (rows <= k) return Array.from({ length: rows }, (_, i) => i)
  const picked = new Set<number>()
  while (picked.size < k) picked.add(randomInt(rows))
  return [...picked].sort((x, y) => x - y)
}

/** Structural validation of a job.result against the job it answers. Returns an error or null. */
export function validateResultShape(result: unknown, rows: number, cols: number): string | null {
  if (!result || typeof result !== 'object') return 'result is not an object'
  const r = result as { best?: unknown; sim?: unknown; ms?: unknown }
  if (!Array.isArray(r.best) || !Array.isArray(r.sim)) return 'best/sim must be arrays'
  if (r.best.length !== rows || r.sim.length !== rows) return `expected ${rows} rows, got best=${r.best.length} sim=${r.sim.length}`
  for (let i = 0; i < rows; i++) {
    const b = r.best[i]
    if (typeof b !== 'number' || !Number.isInteger(b) || b < 0 || b >= cols) return `row ${i}: best index out of range`
    const s = r.sim[i]
    if (typeof s !== 'number' || !Number.isFinite(s) || s < -1.01 || s > 1.01) return `row ${i}: similarity not a finite cosine`
  }
  if (r.ms !== undefined && (typeof r.ms !== 'number' || !Number.isFinite(r.ms) || r.ms < 0)) return 'ms must be a non-negative number'
  return null
}

export interface VerifiableJob {
  a: Float32Array
  b: Float32Array
  rows: number
  cols: number
  dim: number
}

export interface VerifyOutcome {
  ok: boolean
  checked: number
  passed: number
  failRow: number | null
  delta: number
}

function dot(a: Float32Array, ao: number, b: Float32Array, bo: number, dim: number): number {
  let d = 0
  for (let k = 0; k < dim; k++) d += a[ao + k] * b[bo + k]
  return d
}

/**
 * Recompute `rowsToCheck` on the CPU and compare with the neuron's claim.
 * A row passes when the claimed similarity is within SIM_TOLERANCE of the
 * reference best similarity AND either the claimed index is the reference
 * index, or the claimed index is a tie (its true similarity is also within
 * tolerance of the reference best). Assumes the shape was validated first.
 */
export function verifySimResult(
  job: VerifiableJob,
  result: { best: number[]; sim: number[] },
  rowsToCheck: number[],
): VerifyOutcome {
  const ref = bestMatchesCPU(job.a, job.b, job.rows, job.cols, job.dim, rowsToCheck)
  let passed = 0
  for (let i = 0; i < ref.rows.length; i++) {
    const r = ref.rows[i]
    const refSim = ref.sim[i]
    const claimedSim = result.sim[r]
    const claimedBest = result.best[r]
    const dSim = Math.abs(claimedSim - refSim)
    // `!(x < tol)` also rejects NaN
    if (!(dSim < SIM_TOLERANCE)) return { ok: false, checked: ref.rows.length, passed, failRow: r, delta: dSim }
    if (claimedBest !== ref.best[i]) {
      const actual = dot(job.a, r * job.dim, job.b, claimedBest * job.dim, job.dim)
      const dTie = Math.abs(actual - refSim)
      if (!(dTie < SIM_TOLERANCE)) return { ok: false, checked: ref.rows.length, passed, failRow: r, delta: dTie }
    }
    passed++
  }
  return { ok: true, checked: ref.rows.length, passed, failRow: null, delta: 0 }
}

function fmtFlops(flops: number): string {
  const g = flops / 1e9
  if (g >= 10) return `${g.toFixed(1)} GFLOP`
  if (g >= 0.1) return `${g.toFixed(2)} GFLOP`
  return `${g.toFixed(3)} GFLOP`
}

function fmtDelta(d: number): string {
  if (!Number.isFinite(d)) return 'NaN'
  return d >= 0.01 ? d.toFixed(2) : d.toExponential(1)
}

function sanitizeLabel(v: unknown, adapter: Record<string, string> | null): string {
  let s = typeof v === 'string' ? v : ''
  if (!s.trim() && adapter) s = [adapter.vendor, adapter.architecture].filter((x) => typeof x === 'string' && x).join(' · ')
  // strip control characters (intentional control-char regex), collapse whitespace
  // eslint-disable-next-line no-control-regex
  s = s.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').replace(/\s+/g, ' ').trim()
  return s.slice(0, 48) || 'anonymous neuron'
}

function sanitizeWallet(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const w = v.trim()
  // Solana base58 (32–44), EVM 0x-hex, or similar compact address formats.
  return /^[A-Za-z0-9:._-]{8,96}$/.test(w) ? w : null
}

function sanitizeAdapter(v: unknown): Record<string, string> | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const out: Record<string, string> = {}
  let n = 0
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val !== 'string' || n++ >= 16) continue
    out[k.slice(0, 32)] = val.slice(0, 96)
  }
  return out
}

function clampGflops(v: unknown): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : GFLOPS_MIN
  return Math.round(Math.min(GFLOPS_MAX, Math.max(GFLOPS_MIN, n)) * 10) / 10
}

// ─── ledger ─────────────────────────────────────────────────────────────────

export interface LedgerAccount {
  key: string
  kind: 'wallet' | 'device' | 'label'
  wallet: string | null
  label: string
  ink: number
  flops: number            // verified FLOPs contributed
  jobs: number
  verified: number
  failed: number
  firstSeen: number
  lastSeen: number
}

export interface LedgerTotals {
  jobsDone: number         // jobs that reached a verdict (verified + failed, incl. timeouts)
  jobsVerified: number
  jobsFailed: number
  inkIssued: number
  flopsVerified: number
  dupsFound: number        // semantic near-duplicates reported to the crawler
}

export interface LeaderRow {
  rank: number
  key: string
  name: string
  wallet: string | null
  ink: number
  verified: number
  flops: number
  lastSeen: number
}

export interface LedgerSnapshot {
  updatedAt: number
  totals: LedgerTotals
  leaderboard: LeaderRow[]
}

interface LedgerFile extends LedgerSnapshot {
  version: 1
  accounts: Record<string, LedgerAccount>
}

const num = (v: unknown, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d)

function emptyTotals(): LedgerTotals {
  return { jobsDone: 0, jobsVerified: 0, jobsFailed: 0, inkIssued: 0, flopsVerified: 0, dupsFound: 0 }
}

function displayName(a: LedgerAccount): string {
  if (a.wallet) return `${a.wallet.slice(0, 4)}…${a.wallet.slice(-4)}`
  return a.label
}

// ─── coordinator ────────────────────────────────────────────────────────────

export interface CoordinatorExtraOptions {
  /** Directory for ledger.json (defaults to $LUSCA_DATA or ./server/data). */
  dataDir?: string
  /** Log sink (defaults to console). */
  log?: (level: 'info' | 'warn' | 'error', msg: string) => void
}

/** CoordinatorApi plus lifecycle and ledger accessors used by server/index.ts and http.ts. */
export interface LuscaCoordinator extends CoordinatorApi {
  /** Stop timers and persist the ledger. */
  stop(): Promise<void>
  /** Synchronous ledger flush (for last-chance saves on process exit). */
  flushSync(): void
  /** Lifetime totals + leaderboard. */
  ledger(): LedgerSnapshot
  /** Lifetime account for a wallet address (or full ledger key), if any. */
  balance(walletOrKey: string): LedgerAccount | null
}

interface PendingJob {
  id: string
  rows: number
  cols: number
  dim: number
  a: Float32Array
  b: Float32Array
  rowIds: string[]
  colIds: string[]
  flops: number
  zoneIdx: number
  issuedAt: number
  timer: NodeJS.Timeout
}

interface Peer {
  conn: NeuronConn
  info: NeuronInfo
  account: string
  pending: PendingJob | null
  wants: boolean            // a job.request is waiting to be served
  requestedAt: number
  timer: NodeJS.Timeout | null   // deferred pump (gap / warm-up / small-corpus delay)
  lastIssueAt: number
  consecFails: number
  warnedWarmup: boolean
}

export function createCoordinator(opts: CoordinatorOptions & CoordinatorExtraOptions): LuscaCoordinator {
  const { crawler, emit } = opts
  const dataDir = path.resolve(opts.dataDir ?? process.env.LUSCA_DATA ?? path.join('server', 'data'))
  const ledgerPath = path.join(dataDir, 'ledger.json')
  const logFn = opts.log ?? ((level, msg) => (level === 'error' ? console.error : level === 'warn' ? console.warn : console.log)(`[neurons] ${msg}`))

  const peers = new Map<string, Peer>()
  const kicked = new Map<string, number>()      // conn id → cooldown-until
  const markedRows = new Set<string>()          // page ids already reported as semantic dups
  let cursor = 0                                // corpus column cursor (cycles)
  let seq = 0
  let stopped = false

  // ── ledger state ──
  let totals = emptyTotals()
  let accounts = new Map<string, LedgerAccount>()
  let ledgerDirty = false
  let saving: Promise<void> | null = null
  loadLedger()

  function log(level: 'info' | 'warn' | 'error', msg: string) {
    try {
      logFn(level, msg)
    } catch {
      /* logging must never throw */
    }
  }

  function safeEmit(msg: ServerMsg) {
    try {
      emit(msg)
    } catch (e) {
      log('error', `emit(${msg.t}) failed: ${(e as Error)?.message ?? e}`)
    }
  }

  function safeSend(conn: NeuronConn, msg: ServerMsg) {
    try {
      conn.send(msg)
    } catch (e) {
      log('warn', `send(${msg.t}) to ${conn.id} failed: ${(e as Error)?.message ?? e}`)
    }
  }

  // ── ledger persistence ──

  function loadLedger() {
    let raw: string
    try {
      raw = fs.readFileSync(ledgerPath, 'utf8')
    } catch {
      return // first run
    }
    try {
      const f = JSON.parse(raw) as Partial<LedgerFile>
      const t = (f.totals ?? {}) as Partial<LedgerTotals>
      totals = {
        jobsDone: num(t.jobsDone),
        jobsVerified: num(t.jobsVerified),
        jobsFailed: num(t.jobsFailed),
        inkIssued: num(t.inkIssued),
        flopsVerified: num(t.flopsVerified),
        dupsFound: num(t.dupsFound),
      }
      const accs = f.accounts && typeof f.accounts === 'object' ? f.accounts : {}
      accounts = new Map()
      for (const [key, a] of Object.entries(accs)) {
        if (!a || typeof a !== 'object') continue
        const kind = a.kind === 'wallet' || a.kind === 'device' ? a.kind : 'label'
        accounts.set(key, {
          key,
          kind,
          wallet: typeof a.wallet === 'string' ? a.wallet : null,
          label: typeof a.label === 'string' ? a.label : key,
          ink: num(a.ink),
          flops: num(a.flops),
          jobs: num(a.jobs),
          verified: num(a.verified),
          failed: num(a.failed),
          firstSeen: num(a.firstSeen, Date.now()),
          lastSeen: num(a.lastSeen, Date.now()),
        })
      }
      log('info', `ledger loaded: ${accounts.size} accounts, ${round2(totals.inkIssued)} INK issued lifetime`)
    } catch (e) {
      // Keep the unreadable file for forensics and start fresh rather than crash.
      const aside = `${ledgerPath}.corrupt-${Date.now()}`
      try {
        fs.renameSync(ledgerPath, aside)
      } catch {
        /* ignore */
      }
      log('error', `ledger unreadable (${(e as Error).message}); moved to ${aside}`)
    }
  }

  function leaderboard(): LeaderRow[] {
    return [...accounts.values()]
      .filter((a) => a.ink > 0)
      .sort((x, y) => y.ink - x.ink || y.verified - x.verified)
      .slice(0, LEADERBOARD_SIZE)
      .map((a, i) => ({
        rank: i + 1,
        key: a.key,
        name: displayName(a),
        wallet: a.wallet,
        ink: round2(a.ink),
        verified: a.verified,
        flops: a.flops,
        lastSeen: a.lastSeen,
      }))
  }

  function pruneAccounts() {
    if (accounts.size <= MAX_ACCOUNTS) return
    // Drop the smallest, stalest balances first; never drop a connected account.
    const live = new Set([...peers.values()].map((p) => p.account))
    const victims = [...accounts.values()]
      .filter((a) => !live.has(a.key))
      .sort((x, y) => x.ink - y.ink || x.lastSeen - y.lastSeen)
    const excess = accounts.size - Math.floor(MAX_ACCOUNTS * 0.9)
    for (let i = 0; i < excess && i < victims.length; i++) accounts.delete(victims[i].key)
  }

  function serializeLedger(): string {
    pruneAccounts()
    const file: LedgerFile = {
      version: 1,
      updatedAt: Date.now(),
      totals: { ...totals, inkIssued: round2(totals.inkIssued) },
      leaderboard: leaderboard(),
      accounts: Object.fromEntries([...accounts].map(([k, a]) => [k, { ...a, ink: round2(a.ink) }])),
    }
    return JSON.stringify(file, null, 1)
  }

  async function saveLedger(force = false): Promise<void> {
    if (!ledgerDirty && !force) return
    if (saving) return saving
    ledgerDirty = false
    const data = serializeLedger()
    const tmp = `${ledgerPath}.${process.pid}.tmp`
    saving = (async () => {
      try {
        await fs.promises.mkdir(dataDir, { recursive: true })
        await fs.promises.writeFile(tmp, data, 'utf8')
        try {
          await fs.promises.rename(tmp, ledgerPath)
        } catch {
          // Windows can refuse to replace a file another process holds open; fall back to a direct write.
          await fs.promises.writeFile(ledgerPath, data, 'utf8')
          await fs.promises.rm(tmp, { force: true })
        }
      } catch (e) {
        ledgerDirty = true // retry on the next tick
        log('error', `ledger save failed: ${(e as Error).message}`)
      } finally {
        saving = null
      }
    })()
    return saving
  }

  function flushSync() {
    if (!ledgerDirty) return
    try {
      fs.mkdirSync(dataDir, { recursive: true })
      fs.writeFileSync(ledgerPath, serializeLedger(), 'utf8')
      ledgerDirty = false
    } catch (e) {
      log('error', `ledger flush failed: ${(e as Error).message}`)
    }
  }

  function accountFor(key: string, kind: LedgerAccount['kind'], wallet: string | null, label: string): LedgerAccount {
    let a = accounts.get(key)
    const now = Date.now()
    if (!a) {
      a = { key, kind, wallet, label, ink: 0, flops: 0, jobs: 0, verified: 0, failed: 0, firstSeen: now, lastSeen: now }
      accounts.set(key, a)
    } else {
      a.label = label
      a.lastSeen = now
    }
    ledgerDirty = true
    return a
  }

  // ── neurons broadcast (throttled on change + heartbeat) ──

  let lastNeuronsAt = 0
  let neuronsTimer: NodeJS.Timeout | null = null

  function neuronList(): NeuronInfo[] {
    const list = [...peers.values()].map((p) => ({ ...p.info, ink: round2(p.info.ink) }))
    list.sort((x, y) => x.connectedAt - y.connectedAt)
    return list
  }

  function broadcastNeurons() {
    lastNeuronsAt = Date.now()
    if (neuronsTimer) {
      clearTimeout(neuronsTimer)
      neuronsTimer = null
    }
    safeEmit({ t: 'neurons', neurons: neuronList().slice(0, MAX_BROADCAST_NEURONS) })
  }

  function neuronsChanged() {
    if (stopped || neuronsTimer) return
    const wait = Math.max(0, lastNeuronsAt + NEURONS_THROTTLE_MS - Date.now())
    neuronsTimer = setTimeout(broadcastNeurons, wait)
    neuronsTimer.unref?.()
  }

  const heartbeat = setInterval(() => {
    try {
      // Skip if a change-driven broadcast just went out, so the total stays ≤ 2/s.
      if (Date.now() - lastNeuronsAt >= 1_000) broadcastNeurons()
      // expire kick cooldowns
      const now = Date.now()
      for (const [id, until] of kicked) if (until <= now) kicked.delete(id)
    } catch (e) {
      log('error', `heartbeat: ${(e as Error).message}`)
    }
  }, NEURONS_HEARTBEAT_MS)
  heartbeat.unref?.()

  const saver = setInterval(() => void saveLedger(), LEDGER_SAVE_MS)
  saver.unref?.()

  // ── corpus access (crawler is written independently — never trust it blindly) ──

  function corpusSize(): number {
    try {
      const n = crawler.vectorCount()
      return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
    } catch (e) {
      log('error', `crawler.vectorCount failed: ${(e as Error).message}`)
      return 0
    }
  }

  /** Contract says Float32Array(VEC_DIM); tolerate any numeric array of the right length. */
  function isVec(v: unknown): v is ArrayLike<number> {
    return (ArrayBuffer.isView(v) || Array.isArray(v)) && (v as ArrayLike<number>).length === VEC_DIM
  }

  /** Copy a vector into a packed buffer, zeroing non-finite values. Returns false on a bad shape. */
  function packInto(dst: Float32Array, offset: number, v: unknown): boolean {
    if (!isVec(v)) return false
    for (let k = 0; k < VEC_DIM; k++) {
      const x = v[k]
      dst[offset + k] = Number.isFinite(x) ? x : 0
    }
    return true
  }

  function buildJob(peer: Peer, count: number): Omit<PendingJob, 'timer'> | null {
    const zone = peer.info.zone
    // Keep at least half the corpus available as columns when it is small.
    const wantRows = Math.min(JOB_ROWS[zone], Math.max(1, Math.floor(count / 2)))
    const wantCols = Math.min(JOB_COLS[zone], count)

    let rowsRes: { ids: string[]; vecs: Float32Array[] }
    let colsRes: { ids: string[]; vecs: Float32Array[] }
    try {
      rowsRes = crawler.newestVectors(wantRows)
      if (cursor >= count) cursor = 0
      colsRes = crawler.vectors(cursor, wantCols)
      cursor = (cursor + wantCols) % Math.max(1, count)
    } catch (e) {
      log('error', `crawler vectors failed: ${(e as Error).message}`)
      return null
    }
    if (!rowsRes || !colsRes || !Array.isArray(rowsRes.ids) || !Array.isArray(colsRes.ids)) return null

    // Rows: newest pages, de-duplicated, valid shape only.
    const rowIds: string[] = []
    const rowVecs: ArrayLike<number>[] = []
    const rowSet = new Set<string>()
    for (let i = 0; i < rowsRes.ids.length && rowIds.length < wantRows; i++) {
      const id = rowsRes.ids[i]
      const v = rowsRes.vecs?.[i]
      if (typeof id !== 'string' || rowSet.has(id) || !isVec(v)) continue
      rowSet.add(id)
      rowIds.push(id)
      rowVecs.push(v)
    }
    // Cols: a corpus block, excluding the row pages themselves — a page always
    // matches itself at 1.0, which would mask its real nearest neighbour.
    const colIds: string[] = []
    const colVecs: ArrayLike<number>[] = []
    const colSet = new Set<string>()
    for (let i = 0; i < colsRes.ids.length; i++) {
      const id = colsRes.ids[i]
      const v = colsRes.vecs?.[i]
      if (typeof id !== 'string' || rowSet.has(id) || colSet.has(id) || !isVec(v)) continue
      colSet.add(id)
      colIds.push(id)
      colVecs.push(v)
    }
    if (rowIds.length === 0 || colIds.length === 0) return null

    const rows = rowIds.length
    const cols = colIds.length
    const dim = VEC_DIM
    const a = new Float32Array(rows * dim)
    const b = new Float32Array(cols * dim)
    for (let r = 0; r < rows; r++) packInto(a, r * dim, rowVecs[r])
    for (let c = 0; c < cols; c++) packInto(b, c * dim, colVecs[c])

    return {
      id: `j${(++seq).toString(36)}-${peer.conn.id.slice(0, 6)}`,
      rows,
      cols,
      dim,
      a,
      b,
      rowIds,
      colIds,
      flops: 2 * rows * cols * dim,
      zoneIdx: zoneIndex(zone),
      issuedAt: Date.now(),
    }
  }

  // ── job scheduling ──

  function live(peer: Peer): boolean {
    return !stopped && peers.get(peer.conn.id) === peer
  }

  function schedule(peer: Peer, ms: number) {
    if (peer.timer) return
    peer.timer = setTimeout(() => {
      peer.timer = null
      try {
        pump(peer)
      } catch (e) {
        log('error', `pump: ${(e as Error).message}`)
      }
    }, Math.max(0, ms))
    peer.timer.unref?.()
  }

  /** Serve a waiting job.request if spacing / corpus allow, otherwise re-arm. */
  function pump(peer: Peer) {
    if (!live(peer) || !peer.wants || peer.pending || peer.timer) return
    const now = Date.now()
    const count = corpusSize()

    if (count < 2) {
      if (!peer.warnedWarmup) {
        peer.warnedWarmup = true
        safeSend(peer.conn, { t: 'error', msg: 'corpus warming up' })
      }
      schedule(peer, WARMUP_RETRY_MS) // keep the request queued; the job follows automatically
      return
    }

    const notBefore = Math.max(
      peer.lastIssueAt + MIN_JOB_GAP_MS,
      count < MIN_CORPUS ? peer.requestedAt + SMALL_CORPUS_DELAY_MS : 0,
    )
    if (notBefore > now) {
      schedule(peer, notBefore - now)
      return
    }

    const built = buildJob(peer, count)
    if (!built) {
      schedule(peer, WARMUP_RETRY_MS)
      return
    }
    issue(peer, built)
  }

  function issue(peer: Peer, built: Omit<PendingJob, 'timer'>) {
    const timer = setTimeout(() => onTimeout(peer, built.id), JOB_TIMEOUT_MS)
    timer.unref?.()
    const pending: PendingJob = { ...built, timer }
    peer.pending = pending
    peer.wants = false
    peer.warnedWarmup = false
    peer.lastIssueAt = built.issuedAt
    peer.info.jobs++
    const acc = accounts.get(peer.account)
    if (acc) {
      acc.jobs++
      acc.lastSeen = built.issuedAt
    }
    ledgerDirty = true

    const job: SimJob = {
      id: built.id,
      kind: 'simmatrix',
      dim: built.dim,
      rows: built.rows,
      cols: built.cols,
      a: encodeF32(built.a),
      b: encodeF32(built.b),
      rowIds: built.rowIds,
      colIds: built.colIds,
      flops: built.flops,
      issuedAt: built.issuedAt,
    }
    safeSend(peer.conn, { t: 'job', job })
    neuronsChanged()
  }

  function onTimeout(peer: Peer, jobId: string) {
    try {
      if (!live(peer) || peer.pending?.id !== jobId) return
      const p = peer.pending
      peer.pending = null
      fail(peer, p, `timed out after ${JOB_TIMEOUT_MS / 1000} s`)
      pump(peer)
    } catch (e) {
      log('error', `timeout handler: ${(e as Error).message}`)
    }
  }

  // ── verdicts ──

  function inkEvent(peer: Peer, jobId: string, ink: number, verified: boolean, reason: string) {
    const event: InkEvent = { neuronId: peer.info.id, jobId, ink, verified, reason, ts: Date.now() }
    safeEmit({ t: 'ink', event })
  }

  function fail(peer: Peer, p: PendingJob, reason: string) {
    peer.info.failed++
    peer.consecFails++
    totals.jobsDone++
    totals.jobsFailed++
    const acc = accounts.get(peer.account)
    if (acc) acc.failed++
    ledgerDirty = true
    inkEvent(peer, p.id, 0, false, reason)
    neuronsChanged()
    if (peer.consecFails >= MAX_CONSEC_FAILS) {
      kick(peer, `neuron disconnected: ${MAX_CONSEC_FAILS} consecutive failed jobs (last: ${reason}). Re-register in ${KICK_COOLDOWN_MS / 1000} s.`)
    }
  }

  function pass(peer: Peer, p: PendingJob, reason: string): number {
    const ink = inkFor(p.flops, p.zoneIdx)
    peer.info.verified++
    peer.info.ink += ink
    peer.consecFails = 0
    totals.jobsDone++
    totals.jobsVerified++
    totals.inkIssued += ink
    totals.flopsVerified += p.flops
    const acc = accounts.get(peer.account)
    if (acc) {
      acc.verified++
      acc.ink += ink
      acc.flops += p.flops
      acc.lastSeen = Date.now()
    }
    ledgerDirty = true
    inkEvent(peer, p.id, ink, true, reason)
    neuronsChanged()
    return ink
  }

  /**
   * Report near-duplicates from a verified job. Every candidate pair is
   * re-scored on the CPU (one 256-d dot product), so a neuron that passed the
   * spot-check still cannot fabricate duplicates on unchecked rows.
   */
  function reportDups(p: PendingJob, result: { best: number[]; sim: number[] }) {
    for (let r = 0; r < p.rows; r++) {
      if (!(result.sim[r] >= DUP_THRESHOLD - SIM_TOLERANCE)) continue
      const c = result.best[r]
      const rowId = p.rowIds[r]
      const colId = p.colIds[c]
      if (!rowId || !colId || rowId === colId || markedRows.has(rowId)) continue
      const sim = dot(p.a, r * p.dim, p.b, c * p.dim, p.dim)
      if (!(sim >= DUP_THRESHOLD)) continue
      if (markedRows.size >= MAX_MARKED_PAIRS) markedRows.clear()
      markedRows.add(rowId)
      totals.dupsFound++
      try {
        crawler.markSemanticDup(rowId, colId, Math.round(sim * 10_000) / 10_000)
      } catch (e) {
        log('error', `crawler.markSemanticDup failed: ${(e as Error).message}`)
      }
    }
  }

  function onResult(peer: Peer, raw: unknown) {
    const p = peer.pending
    const id = raw && typeof raw === 'object' ? (raw as { id?: unknown }).id : undefined
    if (!p || id !== p.id) {
      // Late result for a timed-out job, or a stray message: not a failure, just stale.
      safeSend(peer.conn, { t: 'error', msg: 'unknown or expired job' })
      return
    }
    clearTimeout(p.timer)
    peer.pending = null

    const shapeErr = validateResultShape(raw, p.rows, p.cols)
    if (shapeErr) {
      fail(peer, p, `malformed result: ${shapeErr}`)
      return
    }
    const result = raw as { best: number[]; sim: number[]; ms?: number }
    const checkRows = pickCheckRows(p.rows)
    const v = verifySimResult(p, result, checkRows)
    const ms = typeof result.ms === 'number' ? Math.round(result.ms) : Date.now() - p.issuedAt
    if (!v.ok) {
      fail(peer, p, `spot-check failed row ${v.failRow} (Δ ${fmtDelta(v.delta)})`)
      return
    }
    pass(peer, p, `verified ${v.passed}/${v.checked} rows · ${fmtFlops(p.flops)} · ${ms} ms`)
    reportDups(p, result)
  }

  // ── registration ──

  function kick(peer: Peer, msg: string) {
    kicked.set(peer.conn.id, Date.now() + KICK_COOLDOWN_MS)
    safeSend(peer.conn, { t: 'error', msg })
    remove(peer.conn.id)
    log('warn', `kicked ${peer.info.label} (${peer.conn.id}): ${msg}`)
  }

  function remove(connId: string): boolean {
    const peer = peers.get(connId)
    if (!peer) return false
    if (peer.timer) clearTimeout(peer.timer)
    if (peer.pending) clearTimeout(peer.pending.timer)
    peer.timer = null
    peer.pending = null
    peer.wants = false
    peers.delete(connId)
    const acc = accounts.get(peer.account)
    if (acc) acc.lastSeen = Date.now()
    ledgerDirty = true
    neuronsChanged()
    return true
  }

  function register(conn: NeuronConn, msg: Extract<ClientMsg, { t: 'neuron.register' }>) {
    const until = kicked.get(conn.id)
    if (until && until > Date.now()) {
      safeSend(conn, { t: 'error', msg: `cooling down after failed jobs — retry in ${Math.ceil((until - Date.now()) / 1000)} s` })
      return
    }
    const existing = peers.get(conn.id)
    if (!existing && peers.size >= MAX_NEURONS) {
      safeSend(conn, { t: 'error', msg: 'neuron pool is full — try again shortly' })
      return
    }

    const adapter = sanitizeAdapter(msg.adapter)
    const label = sanitizeLabel(msg.label, adapter)
    const wallet = sanitizeWallet(msg.wallet)
    const gflops = clampGflops(msg.gflops)
    const zone = zoneFor(gflops) // never trust the client's zone
    const kind: NeuronInfo['kind'] = msg.kind === 'desktop' ? 'desktop' : 'browser'

    // Ledger key: wallet → device id (if the client sends adapter.deviceId) → label.
    const device = adapter?.deviceId ?? adapter?.device
    let key: string
    let accKind: LedgerAccount['kind']
    if (wallet) {
      key = `wallet:${wallet}`
      accKind = 'wallet'
    } else if (typeof device === 'string' && /^[A-Za-z0-9_-]{6,64}$/.test(device)) {
      key = `device:${device}`
      accKind = 'device'
    } else {
      key = `label:${label.toLowerCase()}`
      accKind = 'label'
    }
    accountFor(key, accKind, wallet, label)

    if (existing) {
      // Re-register on the same connection: update identity, keep counters and any job in flight.
      existing.info = { ...existing.info, label, zone, gflops, kind, wallet }
      existing.account = key
      safeSend(conn, { t: 'neuron.ok', neuron: { ...existing.info, ink: round2(existing.info.ink) } })
      neuronsChanged()
      return
    }

    const info: NeuronInfo = {
      id: conn.id,
      label,
      zone,
      gflops,
      jobs: 0,
      verified: 0,
      failed: 0,
      ink: 0,
      wallet,
      connectedAt: Date.now(),
      kind,
    }
    const peer: Peer = {
      conn,
      info,
      account: key,
      pending: null,
      wants: false,
      requestedAt: 0,
      timer: null,
      lastIssueAt: 0,
      consecFails: 0,
      warnedWarmup: false,
    }
    peers.set(conn.id, peer)
    safeSend(conn, { t: 'neuron.ok', neuron: { ...info } })
    log('info', `+ neuron ${label} · ${zone} · ${gflops} GFLOPS${wallet ? ` · ${wallet.slice(0, 4)}…${wallet.slice(-4)}` : ''}`)
    neuronsChanged()
  }

  // ── public API ──

  function handle(conn: NeuronConn, msg: ClientMsg) {
    if (stopped || !conn || typeof conn.id !== 'string') return
    try {
      if (!msg || typeof msg !== 'object') return
      switch (msg.t) {
        case 'neuron.register':
          register(conn, msg)
          return
        case 'job.request': {
          const peer = peers.get(conn.id)
          if (!peer) {
            safeSend(conn, { t: 'error', msg: 'register as a neuron first (neuron.register)' })
            return
          }
          if (peer.pending) return // one job at a time; the outstanding one is still valid
          if (!peer.wants) {
            peer.wants = true
            peer.requestedAt = Date.now()
          }
          pump(peer)
          return
        }
        case 'job.result': {
          const peer = peers.get(conn.id)
          if (!peer) {
            safeSend(conn, { t: 'error', msg: 'register as a neuron first (neuron.register)' })
            return
          }
          onResult(peer, (msg as { result?: unknown }).result)
          return
        }
        case 'neuron.leave':
          if (remove(conn.id)) log('info', `- neuron ${conn.id} left`)
          return
        default:
          return // 'ping' and anything unknown
      }
    } catch (e) {
      log('error', `handle(${(msg as { t?: unknown })?.t}) failed: ${(e as Error)?.stack ?? e}`)
    }
  }

  function disconnect(conn: NeuronConn) {
    try {
      if (conn && remove(conn.id)) log('info', `- neuron ${conn.id} disconnected`)
      if (conn) kicked.delete(conn.id) // cooldown is per connection; a new socket gets a new id
    } catch (e) {
      log('error', `disconnect failed: ${(e as Error).message}`)
    }
  }

  function stats() {
    let gflops = 0
    for (const p of peers.values()) gflops += p.info.gflops
    return {
      neurons: peers.size,
      gflops: Math.round(gflops * 10) / 10,
      jobsDone: totals.jobsDone,
      jobsVerified: totals.jobsVerified,
      inkIssued: round2(totals.inkIssued),
    }
  }

  async function stop() {
    if (stopped) return
    stopped = true
    clearInterval(heartbeat)
    clearInterval(saver)
    if (neuronsTimer) clearTimeout(neuronsTimer)
    for (const p of peers.values()) {
      if (p.timer) clearTimeout(p.timer)
      if (p.pending) clearTimeout(p.pending.timer)
      p.timer = null
      p.pending = null
    }
    if (saving) await saving
    await saveLedger(true)
  }

  return {
    handle,
    disconnect,
    neurons: neuronList,
    stats,
    stop,
    flushSync,
    ledger: () => ({ updatedAt: Date.now(), totals: { ...totals, inkIssued: round2(totals.inkIssued) }, leaderboard: leaderboard() }),
    balance: (walletOrKey: string) => {
      const a = accounts.get(walletOrKey) ?? accounts.get(`wallet:${walletOrKey}`)
      return a ? { ...a, ink: round2(a.ink) } : null
    },
  }
}
