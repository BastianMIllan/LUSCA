// LUSCA server entry.
//
//   crawler (8 arms × agents) ──onText──▶ trainer (SEPIA-0)
//      │  vectors / markSemanticDup             │
//      ▼                                        │
//   coordinator (GPU neurons, INK ledger)       │
//      └────────────── emit ─────────────┬──────┘
//                                        ▼
//                          hub (REST + /ws + static dist/)
//
// Env: PORT (8787) · LUSCA_AGENTS (24) · LUSCA_PACE (1) · LUSCA_DATA (server/data)
//      LUSCA_DATASET_MAX_MB (2048; rotate dataset.jsonl into an archive past this, 0 = never)
//      LUSCA_DATASET_KEEP (0 = keep every archive; else delete the oldest beyond N)
//      HOST (127.0.0.1) · LUSCA_CORS_ORIGINS (comma list)
//      LUSCA_TRUST_PROXY (0; N = number of reverse proxies in front, X-Forwarded-For is read
//      N entries from the right) · LUSCA_TRUSTED_PROXIES (comma list; default loopback)
//      LUSCA_LEDGER_RESET=1 (start a fresh INK ledger when ledger.json is unreadable)
//      NODE_ENV=development disables static serving of dist/.
//
// One process per data directory: <data>/.lock holds the owner's pid (refreshed every
// 10 s); a second server pointed at the same directory waits up to 20 s, then refuses.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCrawler } from './crawler/crawler.ts'
import { createTrainer } from './trainer/trainer.ts'
import { createCoordinator } from './neurons/coordinator.ts'
import { createHub, ansi, log } from './http.ts'
import type { CrawlerApi, TrainerApi } from './contracts.ts'
import type { LuscaCoordinator } from './neurons/coordinator.ts'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function intEnv(name: string, def: number, min: number, max: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return def
  const n = Number(raw)
  if (!Number.isFinite(n)) {
    log.warn('env', `${name}=${raw} is not a number; using ${def}`)
    return def
  }
  return Math.min(max, Math.max(min, Math.round(n)))
}

function floatEnv(name: string, def: number, min: number, max: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return def
  const n = Number(raw)
  if (!Number.isFinite(n)) {
    log.warn('env', `${name}=${raw} is not a number; using ${def}`)
    return def
  }
  return Math.min(max, Math.max(min, n))
}

const PORT = intEnv('PORT', 8787, 0, 65535)
const TRUST_PROXY = /^(true|yes)$/i.test(process.env.LUSCA_TRUST_PROXY?.trim() ?? '') ? 1 : intEnv('LUSCA_TRUST_PROXY', 0, 0, 16)
const TRUSTED_PROXIES = (process.env.LUSCA_TRUSTED_PROXIES ?? '').split(',').map((s) => s.trim()).filter(Boolean)
const AGENTS = intEnv('LUSCA_AGENTS', 24, 1, 64) // the crawler caps agents at 64
const PACE = floatEnv('LUSCA_PACE', 1, 0, 20)
const DATASET_MAX_MB = intEnv('LUSCA_DATASET_MAX_MB', 2048, 0, 1_048_576)
const DATASET_KEEP = intEnv('LUSCA_DATASET_KEEP', 0, 0, 100_000)
const DATA_DIR = path.resolve(process.env.LUSCA_DATA?.trim() || path.join(ROOT, 'server', 'data'))
const DIST_DIR = path.join(ROOT, 'dist')
// default to loopback; set HOST=0.0.0.0 to expose on your LAN
const HOST = process.env.HOST?.trim() || '127.0.0.1'
const DEV = process.env.NODE_ENV === 'development'

// ─── process robustness ─────────────────────────────────────────────────────

process.on('unhandledRejection', (reason) => {
  log.error('process', 'unhandled rejection:', reason instanceof Error ? (reason.stack ?? reason.message) : reason)
})
process.on('uncaughtException', (err) => {
  log.error('process', 'uncaught exception:', err?.stack ?? err)
})

// ─── data-dir lock ──────────────────────────────────────────────────────────

const LOCK_WAIT_MS = 20_000 // a restarting server (tsx watch) may still be shutting down
const LOCK_REFRESH_MS = 10_000
const LOCK_STALE_MS = 35_000 // not refreshed for this long → the owner is gone (or its pid was reused)

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function sleepSync(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * Exclusive lock on the data directory so two servers never overwrite each other's
 * ledger.json / sepia.ckpt / dataset.jsonl. Returns a release function.
 */
function lockDataDir(dir: string): () => void {
  const lockPath = path.join(dir, '.lock')
  const deadline = Date.now() + LOCK_WAIT_MS
  let warned = false
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, 'wx')
      try {
        fs.writeSync(fd, `${process.pid}\n${new Date().toISOString()}\n`)
      } finally {
        fs.closeSync(fd)
      }
      break
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    }
    let pid = NaN
    let age = 0
    try {
      pid = parseInt(fs.readFileSync(lockPath, 'utf8'), 10)
      age = Date.now() - fs.statSync(lockPath).mtimeMs
    } catch {
      continue // vanished meanwhile: retry
    }
    const fresh = age < LOCK_STALE_MS
    // An empty / half-written lock that is seconds old belongs to a server starting right now.
    const held = Number.isInteger(pid) && pid > 0 ? pid !== process.pid && pidAlive(pid) && fresh : age < 5_000
    if (!held) {
      log.warn('boot', `removing stale lock ${lockPath} (pid ${Number.isNaN(pid) ? '?' : pid})`)
      try {
        fs.rmSync(lockPath, { force: true })
      } catch {
        /* retry */
      }
      continue
    }
    if (Date.now() >= deadline) throw new Error(`data directory ${dir} is in use by another LUSCA server (pid ${pid}); set LUSCA_DATA to a different directory`)
    if (!warned) {
      warned = true
      log.warn('boot', `data directory locked by pid ${pid} — waiting up to ${LOCK_WAIT_MS / 1000} s for it to exit…`)
    }
    sleepSync(500)
  }
  const refresh = setInterval(() => {
    try {
      const now = new Date()
      fs.utimesSync(lockPath, now, now)
    } catch {
      /* removed by an operator: nothing to refresh */
    }
  }, LOCK_REFRESH_MS)
  refresh.unref()
  let released = false
  return () => {
    if (released) return
    released = true
    clearInterval(refresh)
    try {
      if (parseInt(fs.readFileSync(lockPath, 'utf8'), 10) === process.pid) fs.rmSync(lockPath, { force: true })
    } catch {
      /* already gone */
    }
  }
}

// ─── boot ───────────────────────────────────────────────────────────────────

function banner(port: number, serving: boolean) {
  const art = [
    '  _      _    _  _____  _____          ',
    ' | |    | |  | |/ ____|/ ____|   /\\    ',
    ' | |    | |  | | (___ | |       /  \\   ',
    ' | |    | |  | |\\___ \\| |      / /\\ \\  ',
    ' | |____| |__| |____) | |____ / ____ \\ ',
    ' |______|\\____/|_____/ \\_____/_/    \\_\\',
  ]
  const lan: string[] = []
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list ?? []) if (ni.family === 'IPv4' && !ni.internal) lan.push(ni.address)
  }
  const row = (k: string, v: string) => `   ${ansi.dim('>')} ${k.padEnd(9)} ${v}`
  const lines = [
    '',
    ...art.map((l) => ansi.orange(l)),
    '',
    `   ${ansi.bold('the crypto web, tasted by eight arms')}  ${ansi.dim(`· ${AGENTS} agents · pace ${PACE} · node ${process.version}`)}`,
    '',
    serving
      ? row('App', ansi.orange(`http://localhost:${port}`))
      : row('App', `${ansi.orange('http://localhost:5173')} ${ansi.dim('(vite dev — npm run dev:web; or npm run build to serve here)')}`),
    row('API', `http://localhost:${port}/api/hello`),
    row('Health', `http://localhost:${port}/api/health`),
    row('Socket', `ws://localhost:${port}/ws`),
    ...(HOST && HOST !== '0.0.0.0' && HOST !== '::' ? [] : lan.slice(0, 3).map((ip) => row('Network', `http://${ip}:${port}`))),
    row('Data', DATA_DIR),
    '',
  ]
  console.log(lines.join('\n'))
}

async function main() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true })
  } catch (e) {
    log.error('boot', `cannot create data dir ${DATA_DIR}:`, (e as Error).message)
    process.exit(1)
  }
  let releaseLock: () => void
  try {
    releaseLock = lockDataDir(DATA_DIR)
  } catch (e) {
    log.error('boot', (e as Error).message)
    process.exit(1)
  }

  const hub = createHub({
    distDir: DIST_DIR,
    trustProxy: TRUST_PROXY,
    trustedProxies: TRUSTED_PROXIES,
    corsOrigins: (process.env.LUSCA_CORS_ORIGINS ?? '').split(',').filter(Boolean),
  })

  let trainer: TrainerApi
  let crawler: CrawlerApi
  let coordinator: LuscaCoordinator
  try {
    trainer = createTrainer({ dataDir: DATA_DIR, emit: hub.emit })
    crawler = createCrawler({
      agents: AGENTS,
      dataDir: DATA_DIR,
      pace: PACE,
      datasetMaxMB: DATASET_MAX_MB,
      datasetKeep: DATASET_KEEP,
      emit: hub.emit,
      onText: (text) => {
        try {
          trainer.feed(text)
        } catch (e) {
          log.error('trainer', 'feed failed:', (e as Error)?.message ?? e)
        }
      },
    })
    coordinator = createCoordinator({
      crawler,
      emit: hub.emit,
      dataDir: DATA_DIR,
      log: (level, msg) => log[level]('neurons', msg),
    })
  } catch (e) {
    // A module that cannot even be constructed is a deployment bug, not a runtime hiccup.
    log.error('boot', 'failed to construct modules:', (e as Error)?.stack ?? e)
    process.exit(1)
  }
  hub.bind({ crawler, trainer, coordinator })

  let port: number
  try {
    port = await hub.listen(PORT, HOST)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'EADDRINUSE') log.error('boot', `port ${PORT} is already in use — is another LUSCA server running? (set PORT=...)`)
    else log.error('boot', 'listen failed:', (e as Error)?.message ?? e)
    await coordinator.stop().catch(() => undefined)
    releaseLock()
    process.exit(1)
  }

  banner(port, !DEV && fs.existsSync(path.join(DIST_DIR, 'index.html')))

  try {
    trainer.start()
  } catch (e) {
    log.error('trainer', 'start failed:', (e as Error)?.stack ?? e)
  }
  try {
    crawler.start()
  } catch (e) {
    log.error('crawler', 'start failed:', (e as Error)?.stack ?? e)
  }

  // ── graceful shutdown ──
  let stopping = false
  const shutdown = async (signal: string) => {
    if (stopping) {
      log.warn('process', `${signal} again — forcing exit`)
      coordinator.flushSync()
      process.exit(1)
    }
    stopping = true
    log.info('process', `${signal} — checkpointing and shutting down…`)
    const force = setTimeout(() => {
      log.error('process', 'shutdown took too long — forcing exit')
      coordinator.flushSync()
      process.exit(1)
    }, 12_000)
    force.unref()
    const step = async (name: string, fn: () => Promise<void> | void) => {
      try {
        await fn()
      } catch (e) {
        log.error('process', `${name} failed during shutdown:`, (e as Error)?.message ?? e)
      }
    }
    await step('hub', () => hub.close())
    await Promise.all([step('crawler', () => crawler.stop()), step('trainer', () => trainer.stop())])
    await step('coordinator', () => coordinator.stop())
    log.info('process', 'bye.')
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  if (process.platform === 'win32') process.on('SIGBREAK', () => void shutdown('SIGBREAK'))
  // Last-chance ledger save if something calls process.exit elsewhere; then free the data dir.
  process.on('exit', () => {
    coordinator.flushSync()
    releaseLock()
  })
}

void main().catch((e) => {
  log.error('boot', 'fatal:', (e as Error)?.stack ?? e)
  process.exit(1)
})
