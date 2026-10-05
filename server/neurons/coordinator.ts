// GPU neuron coordinator.
//
// Browser / desktop "neurons" do REAL, verifiable work for the crawl: semantic
// near-duplicate detection. Each job is a block cosine-similarity problem —
// a group of page vectors (rows) against a block of OLDER corpus pages (cols) —
// and the neuron returns, per row, the best-matching column and its
// similarity. Every result is spot-checked on the CPU against the reference
// implementation in shared/vectorize.ts before any INK is issued, and verified
// matches above the duplicate threshold are reported back to the crawler.
//
// Work is never paid twice. The coordinator tracks coverage per row page (the
// next corpus column it still has to be compared against, up to its own corpus
// index), leases rows exclusively to one job at a time and advances coverage
// only on a verified result, so every paid (row, col) pair is novel and
// concurrent neurons always get disjoint tiles. When every pair is covered no
// job is issued; the request stays queued until new pages arrive.
//
// Trust: the zone a client claims (its benchmark GFLOPS) is only an upper
// bound. Job size starts at EPI and ramps one zone per verified job while the
// a GPU-speed proof from server-measured end-to-end throughput on large jobs
// predicts the next size finishes well inside the timeout. The INK zone bonus
// is frozen at issue time from min(claimed, measured × 3) once 3 jobs have been
// measured (capped at MESO before that). Strikes and cooldowns are keyed by
// adapter.deviceId / wallet / remote IP (never by connection id) and survive
// leave + re-register and reconnects.
//
// The INK ledger (per wallet / device / label) and lifetime network totals are
// persisted to <dataDir>/ledger.json (fsync'd tmp file + rename, previous copy
// kept as ledger.json.bak) a couple of seconds after every change.

import fs from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { randomInt } from 'node:crypto'
import { ZONES, zoneFor } from '../../shared/protocol.ts'
import type { ClientMsg, InkEvent, NeuronInfo, ServerMsg, SimJob, Zone } from '../../shared/protocol.ts'
import { VEC_DIM, bestMatchesCPU } from '../../shared/vectorize.ts'
import { f32ToB64 } from '../../shared/b64.ts'
import type { CoordinatorApi, CoordinatorOptions, NeuronConn } from '../contracts.ts'

// ─── tunables ────────────────────────────────────────────────────────────────

/** Rows (page vectors) per job, by depth zone. */
export const JOB_ROWS: Record<Zone, number> = { EPI: 16, MESO: 32, BATHY: 64, ABYSSO: 128, HADAL: 256 }
/** Corpus columns per job, by depth zone (capped by the uncovered range). */
export const JOB_COLS: Record<Zone, number> = { EPI: 512, MESO: 1024, BATHY: 2048, ABYSSO: 4096, HADAL: 8192 }

/** Absolute tolerance for similarity agreement between GPU (f32) and CPU reference. */
export const SIM_TOLERANCE = 2e-3
/** Rows recomputed on the CPU per job (all rows when the job has fewer). */
export const SPOT_CHECK_ROWS = 4
/** Verified cosine similarity at/above which two distinct pages are near-duplicates. */
export const DUP_THRESHOLD = 0.92

/**
 * Proof of GPU-class speed. End-to-end time (send → result) is dominated by transfer on small
 * jobs, so only large jobs count: on a ≥0.25 GFLOP job a GPU answers at well over 3 GFLOPS
 * end-to-end while the JavaScript CPU path manages ~1–2. A neuron that claims a tier deeper
 * than MESO earns that tier's INK bonus only after BIG_MIN_JOBS large jobs averaging at least
 * GPU_GATE_GFLOPS; until then (or if it measures slower) the bonus is capped at MESO.
 */
export const BIG_JOB_FLOPS = 2.5e8
export const BIG_MIN_JOBS = 2
export const GPU_GATE_GFLOPS = 3
/** Verified jobs measured before job sizing trusts the measured throughput. */
export const MEASURED_MIN_JOBS = 3
/** Highest INK bonus zone before a neuron has proven GPU-class speed. */
export const UNMEASURED_INK_CAP: Zone = 'MESO'

const MIN_JOB_GAP_MS = 120          // per-neuron minimum spacing between job issues
const JOB_TIMEOUT_MS = 20_000       // an unanswered job counts as failed
const MAX_CONSEC_FAILS = 3          // per identity (device / wallet / ip), then cooldown
const IP_MAX_CONSEC_FAILS = 12      // per remote IP across identities, then cooldown
const KICK_COOLDOWN_MS = 30_000     // first cooldown; doubles per repeat offence
const MAX_KICK_COOLDOWN_MS = 15 * 60_000
const IDENT_TTL_MS = 60 * 60_000    // strike / measurement records expire after an idle hour
const MAX_IDENTS = 100_000
const MIN_CORPUS = 8                // below this, jobs are issued after a short delay
const SMALL_CORPUS_DELAY_MS = 600
const WARMUP_RETRY_MS = 1_500       // re-check cadence while the corpus is empty
const IDLE_RETRY_MS = 2_000         // re-check cadence while every pair is covered
const BUDGET_RETRY_MS = 250         // re-check cadence while an issuance budget is exhausted
const NEURONS_THROTTLE_MS = 500     // ≤ 2 'neurons' broadcasts per second on change
const NEURONS_HEARTBEAT_MS = 5_000  // plus an unconditional broadcast every 5 s
const LEDGER_SAVE_MS = 30_000       // fallback save cadence
const LEDGER_DEBOUNCE_MS = 2_000    // save this long after any change
const MAX_NEURONS = 1_024
const MAX_NEURONS_PER_IP = 8
const REGISTER_WINDOW_MS = 60_000
const MAX_REGISTERS_PER_IP = 20     // neuron.register messages per IP per minute
const ACCOUNT_SWITCH_MS = 60_000    // a live neuron may change its ledger account at most once a minute
const NEW_ACCOUNT_WINDOW_MS = 60 * 60_000
const MAX_NEW_ACCOUNTS_PER_IP = 30  // new ledger accounts per IP per hour
const MAX_BROADCAST_NEURONS = 500   // keep the 'neurons' payload bounded
const MAX_ACCOUNTS = 50_000
const LEADERBOARD_SIZE = 100
const MAX_MARKED_PAIRS = 100_000
const GFLOPS_MIN = 1
const GFLOPS_MAX = 200_000
const EWMA_KEEP = 0.7
const RAMP_UP_BUDGET_MS = JOB_TIMEOUT_MS / 4   // step up only if the next size is predicted to take < 5 s
const RAMP_DOWN_BUDGET_MS = JOB_TIMEOUT_MS / 2 // step down when the current size is predicted to take > 10 s
const ROW_POOL = 4_096              // newest pages tracked for coverage
const MAX_PENDING_BYTES = 256 * 1024 * 1024 // vectors held for outstanding jobs, all neurons
const MAX_BIG_JOBS = 8              // concurrent ABYSSO / HADAL sized jobs
const MAX_SEND_BACKLOG = 1024 * 1024 // don't issue while the neuron's socket is this far behind
const ISSUE_BYTES_PER_SEC = 48 * 1024 * 1024
const ISSUE_BYTES_BURST = 96 * 1024 * 1024
const VERIFY_MS_PER_SEC = 200       // ≤ 20% of the main thread on CPU spot-checks, sustained
const VERIFY_MS_BURST = 1_000
const COL_CACHE_SIZE = 4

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

export function zoneAt(idx: number): Zone {
  return ZONES[Math.max(0, Math.min(ZONES.length - 1, Math.floor(idx)))]?.zone ?? 'EPI'
}

/**
 * INK for a verified job: 1 INK per 100 MFLOP of verified work, with a 15%
 * bonus per depth zone. Verified work always earns at least 0.01 so tiny
 * warm-up jobs still register on the ledger.
 */
export function inkFor(flops: number, zoneIdx: number): number {
  return Math.max(0.01, round2((flops / 1e8) * (1 + 0.15 * zoneIdx)))
}

/**
 * Zone used for the INK bonus: the claimed (benchmarked) zone, except that a claim deeper than
 * UNMEASURED_INK_CAP is capped there until the neuron has proven GPU-class speed on large jobs.
 */
export function bonusZoneFor(claimedGflops: number, bigGflops: number, bigJobs: number): Zone {
  const claimedIdx = zoneIndex(zoneFor(claimedGflops))
  const capIdx = zoneIndex(UNMEASURED_INK_CAP)
  if (claimedIdx <= capIdx) return zoneAt(claimedIdx)
  if (bigJobs >= BIG_MIN_JOBS && bigGflops >= GPU_GATE_GFLOPS) return zoneAt(claimedIdx)
  return zoneAt(capIdx)
}

/** Server-measured end-to-end throughput of one job in GFLOPS (flops over send → result wall time). */
export function measuredGflops(flops: number, rttMs: number): number {
  return flops / (Math.max(1, rttMs) * 1e6)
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

function errCode(e: unknown): string {
  return (e as NodeJS.ErrnoException)?.code ?? ''
}

/** Synchronous sleep (boot-time retries and the exit-path flush only). */
function sleepSync(ms: number) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    /* not available: retry immediately */
  }
}

const RETRYABLE_FS = new Set(['EPERM', 'EBUSY', 'EACCES', 'EAGAIN', 'EMFILE', 'ENFILE'])

/** Per-key sliding-window counter (count() never consumes). */
class WindowCounter {
  private readonly hits = new Map<string, number[]>()
  private readonly windowMs: number
  constructor(windowMs: number) {
    this.windowMs = windowMs
  }
  count(key: string, now = Date.now()): number {
    const ts = this.hits.get(key)
    if (!ts) return 0
    const cut = now - this.windowMs
    let i = 0
    while (i < ts.length && ts[i] <= cut) i++
    if (i) ts.splice(0, i)
    if (!ts.length) {
      this.hits.delete(key)
      return 0
    }
    return ts.length
  }
  /** ms until count(key) drops by one (0 when nothing is recorded). */
  retryIn(key: string, now = Date.now()): number {
    const ts = this.hits.get(key)
    return ts && ts.length ? Math.max(0, ts[0] + this.windowMs - now) : 0
  }
  add(key: string, now = Date.now()) {
    const ts = this.hits.get(key)
    if (ts) ts.push(now)
    else this.hits.set(key, [now])
  }
  sweep(now = Date.now()) {
    const cut = now - this.windowMs
    for (const [k, ts] of this.hits) if (!ts.length || ts[ts.length - 1] <= cut) this.hits.delete(k)
  }
}

/** Token bucket: `level()` refills, `take()` may drive the level negative (debt). */
function tokenBucket(perSec: number, burst: number) {
  let level = burst
  let at = Date.now()
  const refill = () => {
    const now = Date.now()
    level = Math.min(burst, level + ((now - at) / 1000) * perSec)
    at = now
  }
  return {
    level() {
      refill()
      return level
    },
    take(n: number) {
      refill()
      level -= n
    },
  }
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

/** Parse ledger.json content. Throws on anything that is not a ledger object. */
function parseLedger(raw: string): { totals: LedgerTotals; accounts: Map<string, LedgerAccount> } {
  const f = JSON.parse(raw) as Partial<LedgerFile> | null
  if (!f || typeof f !== 'object' || Array.isArray(f)) throw new Error('not a ledger object')
  const t = (f.totals ?? {}) as Partial<LedgerTotals>
  const totals: LedgerTotals = {
    jobsDone: num(t.jobsDone),
    jobsVerified: num(t.jobsVerified),
    jobsFailed: num(t.jobsFailed),
    inkIssued: num(t.inkIssued),
    flopsVerified: num(t.flopsVerified),
    dupsFound: num(t.dupsFound),
  }
  const accs = f.accounts && typeof f.accounts === 'object' ? f.accounts : {}
  const accounts = new Map<string, LedgerAccount>()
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
  return { totals, accounts }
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
  /** Real page ids, server-side only (the wire carries positional placeholders). */
  rowIds: string[]
  colIds: string[]
  /** Corpus column index the rows' coverage advances to on a verified result. */
  colEnd: number
  flops: number
  /** INK bonus zone index, frozen at issue time. */
  zoneIdx: number
  /** Job-size zone index (for the big-job budget). */
  sizeIdx: number
  bytes: number
  issuedAt: number
  /** Wall clock right before the job was handed to the socket (server-side throughput). */
  sentAt: number
  timer: NodeJS.Timeout
}

type BuiltJob = Omit<PendingJob, 'timer' | 'sentAt'> & { b64b: string }

interface Peer {
  conn: NeuronConn
  info: NeuronInfo
  ip: string
  /** Ledger account key (wallet → device → label). */
  account: string
  accountKind: LedgerAccount['kind']
  accountSetAt: number
  /** Strike / measurement identity (device → wallet → ip). */
  strikeKey: string
  claimed: number
  claimedIdx: number
  /** Job-size ramp: starts at EPI, ±1 zone per verdict. */
  rampIdx: number
  pending: PendingJob | null
  wants: boolean            // a job.request is waiting to be served
  requestedAt: number
  timer: NodeJS.Timeout | null   // deferred pump (gap / warm-up / idle / budget)
  lastIssueAt: number
  warned: boolean           // the current request was already told it is queued
  warnedAccount: boolean
}

/** Strike + throughput record of one identity (device / wallet / ip) or one remote IP. */
interface Ident {
  fails: number             // consecutive failures
  kicks: number             // cooldowns served (exponential backoff)
  until: number             // cooldown end
  lastAt: number
  ewma: number              // measured end-to-end GFLOPS (all jobs; drives job sizing)
  measured: number          // verified jobs measured
  bigEwma: number           // measured end-to-end GFLOPS on large jobs only (GPU-speed proof)
  bigMeasured: number       // large jobs measured
}

interface RowState {
  /** The page's corpus index when first seen: it is compared against columns [0, limit). */
  limit: number
  /** Next column index still to compare against. */
  next: number
  /** Job holding this row, if any. */
  lease: string | null
}

export function createCoordinator(opts: CoordinatorOptions & CoordinatorExtraOptions): LuscaCoordinator {
  const { crawler, emit } = opts
  const dataDir = path.resolve(opts.dataDir ?? process.env.LUSCA_DATA ?? path.join('server', 'data'))
  const ledgerPath = path.join(dataDir, 'ledger.json')
  const ledgerBak = `${ledgerPath}.bak`
  const logFn = opts.log ?? ((level, msg) => (level === 'error' ? console.error : level === 'warn' ? console.warn : console.log)(`[neurons] ${msg}`))

  const peers = new Map<string, Peer>()
  const idents = new Map<string, Ident>()       // 'device:…' | 'wallet:…' | 'ip:…' → strikes + measured throughput
  const ipStrikes = new Map<string, Ident>()    // remote ip → strikes across identities
  const registers = new WindowCounter(REGISTER_WINDOW_MS)
  const newAccounts = new WindowCounter(NEW_ACCOUNT_WINDOW_MS)
  const markedRows = new Set<string>()          // page ids already reported as semantic dups
  const rowStates = new Map<string, RowState>() // coverage of the newest ROW_POOL pages
  const colCache: { key: string; b: Float32Array; ids: string[]; b64: string }[] = []
  const issueBytes = tokenBucket(ISSUE_BYTES_PER_SEC, ISSUE_BYTES_BURST)
  const verifyBudget = tokenBucket(VERIFY_MS_PER_SEC, VERIFY_MS_BURST)
  const BIG_IDX = zoneIndex('ABYSSO')
  let pendingBytes = 0
  let bigJobs = 0
  let seq = 0
  let stopped = false

  // ── ledger state ──
  let totals = emptyTotals()
  let accounts = new Map<string, LedgerAccount>()
  let ledgerDirty = false
  let loadFailed = false // ledger.json exists but could not be loaded: never overwrite it
  let saving: Promise<void> | null = null
  let saveTimer: NodeJS.Timeout | null = null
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

  /** Read a file, retrying transient lock errors (antivirus / backup on Windows). */
  function readWithRetry(file: string): { ok: true; raw: string } | { ok: false; code: string; msg: string } {
    let last: unknown = null
    for (let i = 0; i < 6; i++) {
      try {
        return { ok: true, raw: fs.readFileSync(file, 'utf8') }
      } catch (e) {
        last = e
        if (!RETRYABLE_FS.has(errCode(e))) break
        sleepSync(100 * 2 ** i)
      }
    }
    return { ok: false, code: errCode(last) || 'EUNKNOWN', msg: (last as Error)?.message ?? String(last) }
  }

  function applyLedger(l: { totals: LedgerTotals; accounts: Map<string, LedgerAccount> }, from: string) {
    totals = l.totals
    accounts = l.accounts
    log('info', `ledger loaded${from === ledgerPath ? '' : ` from ${path.basename(from)}`}: ${accounts.size} accounts, ${round2(totals.inkIssued)} INK issued lifetime`)
  }

  /** Recovery candidates after a corrupt ledger.json: the .bak, then leftover tmp files (newest first). */
  function fallbackFiles(): string[] {
    const out = [ledgerBak]
    try {
      const base = path.basename(ledgerPath)
      const tmps = fs
        .readdirSync(dataDir)
        .filter((f) => f.startsWith(`${base}.`) && f.endsWith('.tmp'))
        .map((f) => path.join(dataDir, f))
        .map((f) => ({ f, t: fs.statSync(f).mtimeMs }))
        .sort((x, y) => y.t - x.t)
        .map((x) => x.f)
      out.push(...tmps)
    } catch {
      /* no directory listing: .bak only */
    }
    return out
  }

  function loadLedger() {
    const reset = process.env.LUSCA_LEDGER_RESET === '1'
    const read = readWithRetry(ledgerPath)
    if (!read.ok) {
      if (read.code === 'ENOENT') return // first run
      if (reset) {
        log('warn', `ledger.json unreadable (${read.code}); LUSCA_LEDGER_RESET=1 → starting a fresh ledger`)
        return
      }
      loadFailed = true
      log('error', `ledger.json exists but cannot be read (${read.code}: ${read.msg}). Running WITHOUT ledger saves so it is never overwritten — fix the file or restart with LUSCA_LEDGER_RESET=1.`)
      return
    }
    try {
      applyLedger(parseLedger(read.raw), ledgerPath)
      return
    } catch (e) {
      // Keep the unreadable file for forensics, then try the backups.
      const aside = `${ledgerPath}.corrupt-${Date.now()}`
      try {
        fs.renameSync(ledgerPath, aside)
      } catch {
        /* keep it where it is */
      }
      log('error', `ledger.json unreadable (${(e as Error).message}); moved to ${path.basename(aside)}`)
    }
    for (const f of fallbackFiles()) {
      const r = readWithRetry(f)
      if (!r.ok) continue
      try {
        applyLedger(parseLedger(r.raw), f)
        ledgerDirty = true // rewrite ledger.json from the recovered copy
        return
      } catch {
        /* next candidate */
      }
    }
    if (reset) {
      log('warn', 'no usable ledger backup; LUSCA_LEDGER_RESET=1 → starting a fresh ledger')
      return
    }
    loadFailed = true
    log('error', 'no usable ledger backup found. Running WITHOUT ledger saves — restore ledger.json or restart with LUSCA_LEDGER_RESET=1.')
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

  /** Only empty, offline accounts are ever evicted — a balance is never deleted. */
  function pruneAccounts() {
    if (accounts.size <= MAX_ACCOUNTS) return
    const live = new Set([...peers.values()].map((p) => p.account))
    const victims = [...accounts.values()].filter((a) => !live.has(a.key) && !(a.ink > 0)).sort((x, y) => x.lastSeen - y.lastSeen)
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

  function fsyncDirSync() {
    try {
      const fd = fs.openSync(dataDir, 'r')
      try {
        fs.fsyncSync(fd)
      } finally {
        fs.closeSync(fd)
      }
    } catch {
      /* not supported (Windows) */
    }
  }

  /** tmp (fsync'd) → copy current to .bak → rename over ledger.json (retrying locks). Never writes ledger.json in place. */
  async function writeLedgerAsync(data: string): Promise<void> {
    await fs.promises.mkdir(dataDir, { recursive: true })
    const tmp = `${ledgerPath}.${process.pid}.tmp`
    const fh = await fs.promises.open(tmp, 'w')
    try {
      await fh.writeFile(data, 'utf8')
      await fh.sync()
    } finally {
      await fh.close()
    }
    try {
      await fs.promises.copyFile(ledgerPath, ledgerBak)
    } catch (e) {
      if (errCode(e) !== 'ENOENT') log('warn', `ledger backup failed: ${(e as Error).message}`)
    }
    for (let i = 0; ; i++) {
      try {
        await fs.promises.rename(tmp, ledgerPath)
        break
      } catch (e) {
        if (i >= 8 || !RETRYABLE_FS.has(errCode(e))) {
          await fs.promises.rm(tmp, { force: true }).catch(() => undefined)
          throw e
        }
        await new Promise((r) => setTimeout(r, 100 * (i + 1)))
      }
    }
    fsyncDirSync()
  }

  function writeLedgerSync(data: string) {
    fs.mkdirSync(dataDir, { recursive: true })
    const tmp = `${ledgerPath}.${process.pid}.sync.tmp`
    const fd = fs.openSync(tmp, 'w')
    try {
      fs.writeFileSync(fd, data, 'utf8')
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    try {
      fs.copyFileSync(ledgerPath, ledgerBak)
    } catch {
      /* first save */
    }
    for (let i = 0; ; i++) {
      try {
        fs.renameSync(tmp, ledgerPath)
        break
      } catch (e) {
        if (i >= 5 || !RETRYABLE_FS.has(errCode(e))) {
          try {
            fs.rmSync(tmp, { force: true })
          } catch {
            /* ignore */
          }
          throw e
        }
        sleepSync(50 * (i + 1))
      }
    }
    fsyncDirSync()
  }

  function markDirty() {
    ledgerDirty = true
    if (saveTimer || stopped || loadFailed) return
    saveTimer = setTimeout(() => {
      saveTimer = null
      void saveLedger()
    }, LEDGER_DEBOUNCE_MS)
    saveTimer.unref?.()
  }

  async function saveLedger(force = false): Promise<void> {
    if (loadFailed) return
    if (!ledgerDirty && !force) return
    if (saving) return saving
    ledgerDirty = false
    const data = serializeLedger()
    saving = (async () => {
      try {
        await writeLedgerAsync(data)
      } catch (e) {
        ledgerDirty = true // retry on the next tick
        log('error', `ledger save failed: ${(e as Error).message}`)
      } finally {
        saving = null
        if (ledgerDirty && !stopped) markDirty()
      }
    })()
    return saving
  }

  function flushSync() {
    if (!ledgerDirty || loadFailed) return
    try {
      writeLedgerSync(serializeLedger())
      ledgerDirty = false
    } catch (e) {
      log('error', `ledger flush failed: ${(e as Error).message}`)
    }
  }

  function canCreateAccount(ip: string): boolean {
    return accounts.size < MAX_ACCOUNTS && newAccounts.count(ip) < MAX_NEW_ACCOUNTS_PER_IP
  }

  /** Ledger accounts are created on the first VERIFIED job only (never at register). */
  function accountForPeer(peer: Peer, create: boolean): LedgerAccount | null {
    let a = accounts.get(peer.account)
    if (!a && create && canCreateAccount(peer.ip)) {
      const now = Date.now()
      a = { key: peer.account, kind: peer.accountKind, wallet: peer.info.wallet, label: peer.info.label, ink: 0, flops: 0, jobs: 0, verified: 0, failed: 0, firstSeen: now, lastSeen: now }
      accounts.set(peer.account, a)
      newAccounts.add(peer.ip, now)
    }
    return a ?? null
  }

  // ── identities: strikes, cooldowns, measured throughput ──

  function identOf(map: Map<string, Ident>, key: string): Ident {
    let id = map.get(key)
    if (!id) {
      id = { fails: 0, kicks: 0, until: 0, lastAt: Date.now(), ewma: 0, measured: 0, bigEwma: 0, bigMeasured: 0 }
      map.set(key, id)
    }
    return id
  }

  function cooldownFor(kicks: number): number {
    return Math.min(MAX_KICK_COOLDOWN_MS, KICK_COOLDOWN_MS * 2 ** Math.max(0, kicks - 1))
  }

  /**
   * Keys a cooldown is recorded under besides the strike identity: the socket (so a
   * re-register with another identity on the same connection is refused) and the
   * wallet / device ledger account (so rotating the device id keeps the wallet cooling).
   * Label accounts are shared by everyone with the same GPU label, so they are left out.
   */
  function cooldownKeys(strikeKey: string, connId: string, account: string): string[] {
    const keys = new Set([strikeKey, `conn:${connId}`])
    if (account.startsWith('wallet:') || account.startsWith('device:')) keys.add(account)
    return [...keys]
  }

  function coolingUntil(strikeKey: string, ip: string, connId = '', account = ''): number {
    let until = ipStrikes.get(ip)?.until ?? 0
    for (const k of cooldownKeys(strikeKey, connId, account)) until = Math.max(until, idents.get(k)?.until ?? 0)
    return until
  }

  function sweepIdents(now: number) {
    const liveKeys = new Set<string>()
    const liveIps = new Set<string>()
    for (const p of peers.values()) {
      liveKeys.add(p.strikeKey)
      liveIps.add(p.ip)
    }
    const sweep = (map: Map<string, Ident>, live: Set<string>) => {
      for (const [k, id] of map) if (!live.has(k) && id.until <= now && now - id.lastAt > IDENT_TTL_MS) map.delete(k)
      if (map.size > MAX_IDENTS) {
        // oldest insertions first; never forget an active cooldown
        let n = map.size - MAX_IDENTS
        for (const [k, id] of map) {
          if (n <= 0) break
          if (id.until > now || live.has(k)) continue
          map.delete(k)
          n--
        }
      }
    }
    sweep(idents, liveKeys)
    sweep(ipStrikes, liveIps)
    registers.sweep(now)
    newAccounts.sweep(now)
  }

  /** Pooled-compute GFLOPS of a neuron: its benchmark once its INK zone is proven, else capped at the unproven zone. */
  function effectiveGflops(peer: Peer): number {
    if (zoneIndex(zoneFor(peer.claimed)) === bonusIdx(peer)) return peer.claimed
    const next = ZONES[zoneIndex(UNMEASURED_INK_CAP) + 1]
    const cap = next ? Math.max(GFLOPS_MIN, next.minGflops - 0.1) : GFLOPS_MAX
    return Math.min(peer.claimed, cap)
  }

  function bonusIdx(peer: Peer): number {
    const id = idents.get(peer.strikeKey)
    return zoneIndex(bonusZoneFor(peer.claimed, id?.bigEwma ?? 0, id?.bigMeasured ?? 0))
  }

  /** Keep the public NeuronInfo in step: zone = INK bonus zone, gflops = the benchmarked speed. */
  function refreshInfo(peer: Peer) {
    peer.info.zone = zoneAt(bonusIdx(peer))
    peer.info.gflops = peer.claimed
  }

  function flopsForZone(idx: number): number {
    const z = zoneAt(idx)
    return 2 * (JOB_ROWS[z] ?? JOB_ROWS.EPI) * (JOB_COLS[z] ?? JOB_COLS.EPI) * VEC_DIM
  }

  function bytesForZone(idx: number): number {
    const z = zoneAt(idx)
    return ((JOB_ROWS[z] ?? JOB_ROWS.EPI) + (JOB_COLS[z] ?? JOB_COLS.EPI)) * VEC_DIM * 4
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
      sweepIdents(Date.now())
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

  const placeholderCache = new Map<string, string[]>()
  /** Positional, per-job ids for the wire ('r0', 'c17', …): real page ids stay server-side. */
  function placeholders(prefix: string, n: number): string[] {
    let arr = placeholderCache.get(prefix)
    if (!arr || arr.length < n) {
      arr = Array.from({ length: Math.max(n, arr?.length ?? 0) }, (_, i) => `${prefix}${i}`)
      placeholderCache.set(prefix, arr)
    }
    return arr.slice(0, n)
  }

  /** Track coverage for the newest pages; returns the pool (newest first). */
  function refreshRows(count: number): { ids: string[]; vecs: Float32Array[] } | null {
    let pool: { ids: string[]; vecs: Float32Array[] }
    try {
      pool = crawler.newestVectors(Math.min(ROW_POOL, count))
    } catch (e) {
      log('error', `crawler.newestVectors failed: ${(e as Error).message}`)
      return null
    }
    if (!pool || !Array.isArray(pool.ids)) return null
    for (let k = 0; k < pool.ids.length; k++) {
      const id = pool.ids[k]
      if (typeof id !== 'string' || rowStates.has(id)) continue
      // newestVectors is newest first: entry k sits at corpus index count-1-k and
      // only has to be compared against the OLDER pages [0, index).
      rowStates.set(id, { limit: Math.max(0, count - 1 - k), next: 0, lease: null })
    }
    if (rowStates.size > ROW_POOL * 1.25) {
      const keep = new Set(pool.ids)
      for (const [id, st] of rowStates) if (!keep.has(id) && !st.lease) rowStates.delete(id)
    }
    return pool
  }

  type BuildResult = { kind: 'job'; job: BuiltJob } | { kind: 'idle' } | { kind: 'error' }

  /**
   * Build a job from uncovered pairs only: up to JOB_ROWS[zone] unleased rows
   * that share the same coverage position `start`, against the column block
   * [start, min(start + JOB_COLS[zone], max row limit)), excluding the row
   * pages themselves (a page matches itself at 1.0).
   */
  function buildJob(peer: Peer, count: number, sizeIdx: number): BuildResult {
    const zone = zoneAt(sizeIdx)
    const wantRows = Math.max(1, JOB_ROWS[zone] ?? JOB_ROWS.EPI)
    const wantCols = Math.max(1, JOB_COLS[zone] ?? JOB_COLS.EPI)
    const pool = refreshRows(count)
    if (!pool) return { kind: 'error' }

    for (let attempt = 0; attempt < 4; attempt++) {
      let start = -1
      let maxLimit = 0
      const rowIds: string[] = []
      const rowVecs: ArrayLike<number>[] = []
      for (let k = 0; k < pool.ids.length && rowIds.length < wantRows; k++) {
        const id = pool.ids[k]
        const st = typeof id === 'string' ? rowStates.get(id) : undefined
        if (!st || st.lease) continue
        const limit = Math.min(st.limit, count)
        if (st.next >= limit) continue
        const v = pool.vecs?.[k]
        if (!isVec(v)) {
          st.next = st.limit // unusable vector: never a row
          continue
        }
        if (start < 0) start = st.next
        else if (st.next !== start) continue
        rowIds.push(id)
        rowVecs.push(v)
        maxLimit = Math.max(maxLimit, limit)
      }
      if (rowIds.length === 0) return { kind: 'idle' }
      const colEnd = Math.min(start + wantCols, maxLimit)
      const rowSet = new Set(rowIds)

      let colsRes: { ids: string[]; vecs: Float32Array[] }
      try {
        colsRes = crawler.vectors(start, colEnd - start)
      } catch (e) {
        log('error', `crawler.vectors failed: ${(e as Error).message}`)
        return { kind: 'error' }
      }
      if (!colsRes || !Array.isArray(colsRes.ids)) return { kind: 'error' }

      const cacheKey = colsRes.ids.length ? `${start}:${colEnd}:${colsRes.ids[0]}:${colsRes.ids[colsRes.ids.length - 1]}:${colsRes.ids.length}` : ''
      let b: Float32Array | null = null
      let colIds: string[] = []
      let b64b = ''
      let excluded = 0
      for (const id of colsRes.ids) if (rowSet.has(id)) excluded++
      const hit = excluded === 0 && cacheKey ? colCache.find((c) => c.key === cacheKey) : undefined
      if (hit) {
        b = hit.b
        colIds = hit.ids
        b64b = hit.b64
      } else {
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
        if (colIds.length) {
          b = new Float32Array(colIds.length * VEC_DIM)
          for (let c = 0; c < colIds.length; c++) packInto(b, c * VEC_DIM, colVecs[c])
          b64b = encodeF32(b)
          if (excluded === 0 && cacheKey && colIds.length === colsRes.ids.length) {
            colCache.unshift({ key: cacheKey, b, ids: colIds, b64: b64b })
            if (colCache.length > COL_CACHE_SIZE) colCache.length = COL_CACHE_SIZE
          }
        }
      }
      if (!b || colIds.length === 0) {
        // Nothing comparable in this block (only the rows themselves): mark it covered, unpaid.
        for (const id of rowIds) {
          const st = rowStates.get(id)
          if (st && !st.lease) st.next = Math.max(st.next, colEnd)
        }
        continue
      }

      const rows = rowIds.length
      const cols = colIds.length
      const dim = VEC_DIM
      const a = new Float32Array(rows * dim)
      for (let r = 0; r < rows; r++) packInto(a, r * dim, rowVecs[r])
      return {
        kind: 'job',
        job: {
          id: `j${(++seq).toString(36)}-${peer.conn.id.slice(0, 6)}`,
          rows,
          cols,
          dim,
          a,
          b,
          rowIds,
          colIds,
          colEnd,
          flops: 2 * rows * cols * dim,
          zoneIdx: bonusIdx(peer),
          sizeIdx,
          bytes: a.byteLength + b.byteLength,
          issuedAt: Date.now(),
          b64b,
        },
      }
    }
    return { kind: 'idle' }
  }

  /** Release a job's resources and row leases exactly once; advance coverage when verified. */
  function settle(p: PendingJob, verified: boolean) {
    clearTimeout(p.timer)
    pendingBytes = Math.max(0, pendingBytes - p.bytes)
    if (p.sizeIdx >= BIG_IDX) bigJobs = Math.max(0, bigJobs - 1)
    for (const id of p.rowIds) {
      const st = rowStates.get(id)
      if (!st || st.lease !== p.id) continue
      st.lease = null
      if (verified) st.next = Math.max(st.next, p.colEnd)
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

  function tellQueued(peer: Peer, msg: string) {
    if (peer.warned) return
    peer.warned = true
    safeSend(peer.conn, { t: 'error', msg })
  }

  /** Serve a waiting job.request if spacing / corpus / budgets allow, otherwise re-arm. */
  function pump(peer: Peer) {
    if (!live(peer) || !peer.wants || peer.pending || peer.timer) return
    const now = Date.now()
    const count = corpusSize()

    if (count < 2) {
      tellQueued(peer, 'corpus warming up')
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

    // A neuron that could never be credited (ledger full / too many new accounts
    // from this address) gets no work rather than unpaid work.
    if (!accounts.has(peer.account) && !canCreateAccount(peer.ip)) {
      if (!peer.warnedAccount) {
        peer.warnedAccount = true
        const wait = Math.max(60_000, newAccounts.retryIn(peer.ip, now))
        safeSend(peer.conn, { t: 'error', msg: `the INK ledger is not accepting new accounts from this address right now — retry in ${Math.ceil(wait / 1000)} s` })
      }
      schedule(peer, 60_000)
      return
    }

    // Never pile jobs onto a socket that is not reading.
    let backlog = 0
    try {
      backlog = peer.conn.buffered?.() ?? 0
    } catch {
      backlog = 0
    }
    if (backlog > MAX_SEND_BACKLOG) {
      schedule(peer, BUDGET_RETRY_MS)
      return
    }

    let sizeIdx = Math.min(peer.claimedIdx, peer.rampIdx)
    if (sizeIdx >= BIG_IDX && bigJobs >= MAX_BIG_JOBS) sizeIdx = BIG_IDX - 1
    const est = bytesForZone(sizeIdx)
    if (pendingBytes + est > MAX_PENDING_BYTES || issueBytes.level() < est || verifyBudget.level() < 0) {
      schedule(peer, BUDGET_RETRY_MS)
      return
    }

    const built = buildJob(peer, count, sizeIdx)
    if (built.kind === 'error') {
      schedule(peer, WARMUP_RETRY_MS)
      return
    }
    if (built.kind === 'idle') {
      // Every current page pair is verified: no paid work exists until new pages arrive.
      tellQueued(peer, 'corpus warming up — every current page pair is already verified; the request stays queued for new pages')
      schedule(peer, IDLE_RETRY_MS)
      return
    }
    issue(peer, built.job)
  }

  function issue(peer: Peer, built: BuiltJob) {
    const { b64b, ...rest } = built
    const timer = setTimeout(() => onTimeout(peer, built.id), JOB_TIMEOUT_MS)
    timer.unref?.()
    const pending: PendingJob = { ...rest, timer, sentAt: Date.now() }
    for (const id of built.rowIds) {
      const st = rowStates.get(id)
      if (st) st.lease = built.id
    }
    pendingBytes += built.bytes
    if (built.sizeIdx >= BIG_IDX) bigJobs++
    peer.pending = pending
    peer.wants = false
    peer.warned = false
    peer.warnedAccount = false
    peer.lastIssueAt = built.issuedAt
    peer.info.jobs++
    const acc = accounts.get(peer.account)
    if (acc) {
      acc.jobs++
      acc.lastSeen = built.issuedAt
      markDirty()
    }

    const job: SimJob = {
      id: built.id,
      kind: 'simmatrix',
      dim: built.dim,
      rows: built.rows,
      cols: built.cols,
      a: encodeF32(built.a),
      b: b64b,
      rowIds: placeholders('r', built.rows),
      colIds: placeholders('c', built.cols),
      flops: built.flops,
      issuedAt: built.issuedAt,
    }
    const wireBytes = job.a.length + job.b.length
    issueBytes.take(wireBytes)
    pending.sentAt = Date.now()
    safeSend(peer.conn, { t: 'job', job })
    neuronsChanged()
  }

  function onTimeout(peer: Peer, jobId: string) {
    try {
      if (!live(peer) || peer.pending?.id !== jobId) return
      const p = peer.pending
      peer.pending = null
      settle(p, false)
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

  /** Count a failed / abandoned job and record the strike. Returns true when a cooldown tripped. */
  function recordFailure(peer: Peer, p: PendingJob, reason: string): { tripped: boolean; waitMs: number } {
    const now = Date.now()
    peer.info.failed++
    totals.jobsDone++
    totals.jobsFailed++
    const acc = accounts.get(peer.account)
    if (acc) acc.failed++
    markDirty()
    inkEvent(peer, p.id, 0, false, reason)

    peer.rampIdx = Math.max(0, peer.rampIdx - 1)
    const id = identOf(idents, peer.strikeKey)
    const ipi = identOf(ipStrikes, peer.ip)
    id.lastAt = ipi.lastAt = now
    if (id.measured > 0) id.ewma *= 0.5
    id.fails++
    ipi.fails++
    let tripped = false
    if (id.fails >= MAX_CONSEC_FAILS) {
      id.fails = 0
      id.kicks++
      id.until = now + cooldownFor(id.kicks)
      tripped = true
    }
    if (ipi.fails >= IP_MAX_CONSEC_FAILS) {
      ipi.fails = 0
      ipi.kicks++
      ipi.until = now + cooldownFor(ipi.kicks)
      tripped = true
    }
    if (tripped) {
      const until = Math.max(id.until, ipi.until)
      for (const k of cooldownKeys(peer.strikeKey, peer.conn.id, peer.account)) {
        const rec = identOf(idents, k)
        rec.until = Math.max(rec.until, until)
        rec.lastAt = now
      }
    }
    refreshInfo(peer)
    neuronsChanged()
    return { tripped, waitMs: Math.max(0, coolingUntil(peer.strikeKey, peer.ip, peer.conn.id, peer.account) - now) }
  }

  function fail(peer: Peer, p: PendingJob, reason: string) {
    const r = recordFailure(peer, p, reason)
    if (!r.tripped) return
    const secs = Math.ceil(r.waitMs / 1000)
    const msg = `neuron disconnected: ${MAX_CONSEC_FAILS} consecutive failed jobs (last: ${reason}). Re-register in ${secs} s.`
    // Every live connection of the same identity goes too.
    for (const other of [...peers.values()]) if (other !== peer && other.strikeKey === peer.strikeKey) kick(other, msg)
    kick(peer, msg)
  }

  /** Update the identity's measured throughput and the job-size ramp after a verified job. */
  function measure(peer: Peer, p: PendingJob, receivedAt: number) {
    const id = identOf(idents, peer.strikeKey)
    const m = measuredGflops(p.flops, receivedAt - p.sentAt)
    id.ewma = id.measured === 0 ? m : EWMA_KEEP * id.ewma + (1 - EWMA_KEEP) * m
    id.measured++
    if (p.flops >= BIG_JOB_FLOPS) {
      id.bigEwma = id.bigMeasured === 0 ? m : EWMA_KEEP * id.bigEwma + (1 - EWMA_KEEP) * m
      id.bigMeasured++
    }
    id.lastAt = receivedAt
    const predictMs = (idx: number) => flopsForZone(idx) / (Math.max(id.ewma, 1e-6) * 1e6)
    if (p.sizeIdx >= peer.rampIdx && peer.rampIdx < peer.claimedIdx && predictMs(peer.rampIdx + 1) < RAMP_UP_BUDGET_MS) peer.rampIdx++
    else if (peer.rampIdx > 0 && predictMs(peer.rampIdx) > RAMP_DOWN_BUDGET_MS) peer.rampIdx--
    refreshInfo(peer)
  }

  function pass(peer: Peer, p: PendingJob, reason: string): number {
    const ink = inkFor(p.flops, p.zoneIdx)
    peer.info.verified++
    peer.info.ink += ink
    const id = identOf(idents, peer.strikeKey)
    id.fails = 0
    id.lastAt = Date.now()
    const ipi = ipStrikes.get(peer.ip)
    if (ipi) ipi.fails = 0
    totals.jobsDone++
    totals.jobsVerified++
    totals.inkIssued += ink
    totals.flopsVerified += p.flops
    const acc = accountForPeer(peer, true)
    if (acc) {
      acc.verified++
      acc.ink += ink
      acc.flops += p.flops
      acc.lastSeen = Date.now()
    }
    markDirty()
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
    const receivedAt = Date.now()
    const p = peer.pending
    const id = raw && typeof raw === 'object' ? (raw as { id?: unknown }).id : undefined
    if (!p || id !== p.id) {
      // Late result for a timed-out job, or a stray message: not a failure, just stale.
      safeSend(peer.conn, { t: 'error', msg: 'unknown or expired job' })
      return
    }
    peer.pending = null

    const shapeErr = validateResultShape(raw, p.rows, p.cols)
    if (shapeErr) {
      settle(p, false)
      fail(peer, p, `malformed result: ${shapeErr}`)
      return
    }
    const result = raw as { best: number[]; sim: number[]; ms?: number }
    const t0 = performance.now()
    const v = verifySimResult(p, result, pickCheckRows(p.rows))
    const ms = typeof result.ms === 'number' ? Math.round(result.ms) : receivedAt - p.sentAt
    if (!v.ok) {
      verifyBudget.take(performance.now() - t0)
      settle(p, false)
      fail(peer, p, `spot-check failed row ${v.failRow} (Δ ${fmtDelta(v.delta)})`)
      return
    }
    settle(p, true)
    pass(peer, p, `verified ${v.passed}/${v.checked} rows · ${fmtFlops(p.flops)} · ${ms} ms`)
    measure(peer, p, receivedAt)
    reportDups(p, result)
    verifyBudget.take(performance.now() - t0)
  }

  // ── registration ──

  function kick(peer: Peer, msg: string) {
    safeSend(peer.conn, { t: 'error', msg })
    remove(peer.conn.id, null)
    try {
      peer.conn.close?.(1008, 'neuron cooling down')
    } catch {
      /* already closed */
    }
    log('warn', `kicked ${peer.info.label} (${peer.conn.id} · ${peer.strikeKey}): ${msg}`)
  }

  /**
   * Drop a neuron from the pool. With `abandoned` set and a job outstanding, the
   * job counts as a failed timeout (leaving or disconnecting is no escape hatch).
   */
  function remove(connId: string, abandoned: string | null): boolean {
    const peer = peers.get(connId)
    if (!peer) return false
    if (peer.timer) clearTimeout(peer.timer)
    const p = peer.pending
    peer.timer = null
    peer.pending = null
    peer.wants = false
    peers.delete(connId)
    if (p) {
      settle(p, false)
      if (abandoned) recordFailure(peer, p, abandoned)
    }
    const acc = accounts.get(peer.account)
    if (acc) {
      acc.lastSeen = Date.now()
      markDirty()
    }
    neuronsChanged()
    return true
  }

  function refuse(conn: NeuronConn, msg: string) {
    safeSend(conn, { t: 'error', msg })
  }

  function register(conn: NeuronConn, msg: Extract<ClientMsg, { t: 'neuron.register' }>) {
    const now = Date.now()
    const ip = typeof conn.ip === 'string' && conn.ip ? conn.ip : 'unknown'
    if (registers.count(ip, now) >= MAX_REGISTERS_PER_IP) {
      refuse(conn, `too many neuron registrations from this address — retry in ${Math.ceil(registers.retryIn(ip, now) / 1000)} s`)
      return
    }
    registers.add(ip, now)

    const adapter = sanitizeAdapter(msg.adapter)
    const label = sanitizeLabel(msg.label, adapter)
    const wallet = sanitizeWallet(msg.wallet)
    const claimed = clampGflops(msg.gflops)
    const claimedIdx = zoneIndex(zoneFor(claimed)) // never trust the client's zone
    const kind: NeuronInfo['kind'] = msg.kind === 'desktop' ? 'desktop' : 'browser'
    const rawDevice = adapter?.deviceId ?? adapter?.device
    const device = typeof rawDevice === 'string' && /^[A-Za-z0-9_-]{6,64}$/.test(rawDevice) ? rawDevice : null

    // Strikes / cooldowns / measurements: device → wallet → remote ip.
    const strikeKey = device ? `device:${device}` : wallet ? `wallet:${wallet}` : `ip:${ip}`

    // Ledger key: wallet → device id → label.
    let key: string
    let accKind: LedgerAccount['kind']
    if (wallet) {
      key = `wallet:${wallet}`
      accKind = 'wallet'
    } else if (device) {
      key = `device:${device}`
      accKind = 'device'
    } else {
      key = `label:${label.toLowerCase()}`
      accKind = 'label'
    }

    const until = coolingUntil(strikeKey, ip, conn.id, key)
    if (until > now) {
      refuse(conn, `cooling down after failed jobs — retry in ${Math.ceil((until - now) / 1000)} s`)
      return
    }

    const existing = peers.get(conn.id)
    if (existing) {
      // Re-register on the same connection: update identity, keep counters and any job in flight.
      if (key !== existing.account && now - existing.accountSetAt < ACCOUNT_SWITCH_MS) {
        refuse(conn, `ledger account switch too frequent — retry in ${Math.ceil((existing.accountSetAt + ACCOUNT_SWITCH_MS - now) / 1000)} s`)
        return
      }
      if (key !== existing.account) existing.accountSetAt = now
      existing.account = key
      existing.accountKind = accKind
      existing.strikeKey = strikeKey
      existing.claimed = claimed
      existing.claimedIdx = claimedIdx
      existing.info = { ...existing.info, label, kind, wallet }
      refreshInfo(existing)
      const acc = accounts.get(key)
      if (acc) {
        acc.label = label
        acc.lastSeen = now
        markDirty()
      }
      safeSend(conn, { t: 'neuron.ok', neuron: { ...existing.info, ink: round2(existing.info.ink) } })
      neuronsChanged()
      return
    }

    if (peers.size >= MAX_NEURONS) {
      refuse(conn, 'neuron pool is full — try again shortly')
      return
    }
    let fromIp = 0
    for (const p of peers.values()) if (p.ip === ip) fromIp++
    if (fromIp >= MAX_NEURONS_PER_IP) {
      refuse(conn, `too many neurons from this address (max ${MAX_NEURONS_PER_IP}) — retry in 60 s`)
      return
    }

    const acc = accounts.get(key)
    if (acc) {
      acc.label = label
      acc.lastSeen = now
      markDirty()
    }

    const info: NeuronInfo = {
      id: conn.id,
      label,
      zone: 'EPI',
      gflops: claimed,
      jobs: 0,
      verified: 0,
      failed: 0,
      ink: 0,
      wallet,
      connectedAt: now,
      kind,
    }
    const peer: Peer = {
      conn,
      info,
      ip,
      account: key,
      accountKind: accKind,
      accountSetAt: now,
      strikeKey,
      claimed,
      claimedIdx,
      rampIdx: 0,
      pending: null,
      wants: false,
      requestedAt: 0,
      timer: null,
      lastIssueAt: 0,
      warned: false,
      warnedAccount: false,
    }
    identOf(idents, strikeKey).lastAt = now
    refreshInfo(peer)
    peers.set(conn.id, peer)
    safeSend(conn, { t: 'neuron.ok', neuron: { ...info } })
    log('info', `+ neuron ${label} · claims ${zoneAt(claimedIdx)} (${claimed} GFLOPS) · ink zone ${info.zone}${wallet ? ` · ${wallet.slice(0, 4)}…${wallet.slice(-4)}` : ''}`)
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
          if (remove(conn.id, 'abandoned — left with a job outstanding')) log('info', `- neuron ${conn.id} left`)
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
      // Cooldowns live on the identity / ip records and are never cleared here.
      if (conn && remove(conn.id, 'abandoned — disconnected with a job outstanding')) log('info', `- neuron ${conn.id} disconnected`)
    } catch (e) {
      log('error', `disconnect failed: ${(e as Error).message}`)
    }
  }

  function stats() {
    let gflops = 0
    for (const p of peers.values()) gflops += effectiveGflops(p)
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
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = null
    for (const p of peers.values()) {
      if (p.timer) clearTimeout(p.timer)
      if (p.pending) settle(p.pending, false)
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
