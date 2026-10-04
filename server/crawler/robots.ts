// robots.txt cache (per origin, 1 h TTL) built on robots-parser.
// Policy: 2xx → parse; 4xx (except 429) → allow all; 429 / 5xx / timeout /
// network failure → "unavailable" (the caller pauses the host for 10 minutes).
import robotsParser from 'robots-parser'
import { readCapped, decodeBody, describeFetchError } from './fetcher.ts'
import { ROBOTS_UA, USER_AGENT } from './util.ts'

type Robot = ReturnType<typeof robotsParser>

export const ROBOTS_TTL_MS = 60 * 60_000
export const ROBOTS_UNAVAILABLE_PAUSE_MS = 10 * 60_000
const ROBOTS_TIMEOUT_MS = 10_000
const ROBOTS_MAX_BYTES = 512 * 1024

interface Entry {
  robot: Robot | null // null = allow all
  fetchedAt: number
  status: number
  crawlDelayMs: number
}

export type RobotsFetch =
  | { ok: true; status: number; allowAll: boolean; crawlDelayMs: number; ms: number }
  | { ok: false; status: number | null; reason: string; ms: number }

export class RobotsCache {
  private cache = new Map<string, Entry>()
  private pending = new Map<string, Promise<RobotsFetch>>()

  /** Is there a fresh entry for this origin? */
  has(origin: string, now = Date.now()): boolean {
    const e = this.cache.get(origin)
    return !!e && now - e.fetchedAt < ROBOTS_TTL_MS
  }

  crawlDelayMs(origin: string): number {
    return this.cache.get(origin)?.crawlDelayMs ?? 0
  }

  /**
   * Allowed by the cached rules? Unknown origins are treated as allowed — callers
   * always call `ensure()` first, this is only a defensive default.
   */
  isAllowed(url: string): boolean {
    let origin: string
    try {
      origin = new URL(url).origin
    } catch {
      return false
    }
    const e = this.cache.get(origin)
    if (!e || !e.robot) return true
    try {
      return e.robot.isAllowed(url, ROBOTS_UA) !== false
    } catch {
      return true
    }
  }

  /** Fetch robots.txt for an origin unless a fresh copy is cached. Never throws. */
  ensure(origin: string, stop: AbortSignal): Promise<RobotsFetch | null> {
    if (this.has(origin)) return Promise.resolve(null)
    let p = this.pending.get(origin)
    if (!p) {
      p = this.fetchRobots(origin, stop).finally(() => this.pending.delete(origin))
      this.pending.set(origin, p)
    }
    return p
  }

  private async fetchRobots(origin: string, stop: AbortSignal): Promise<RobotsFetch> {
    const t0 = Date.now()
    const robotsUrl = `${origin}/robots.txt`
    try {
      const signal = AbortSignal.any([stop, AbortSignal.timeout(ROBOTS_TIMEOUT_MS)])
      const res = await fetch(robotsUrl, {
        redirect: 'follow',
        signal,
        headers: { 'User-Agent': USER_AGENT, Accept: 'text/plain,*/*;q=0.5' },
      })
      const status = res.status
      if (status >= 200 && status < 300) {
        const { bytes } = await readCapped(res.body, ROBOTS_MAX_BYTES)
        const text = decodeBody(bytes, res.headers.get('content-type'))
        // A site that answers robots.txt with an HTML page has no rules for us.
        const looksHtml = /^\s*<(!doctype|html|head|body)/i.test(text)
        const robot = looksHtml ? null : robotsParser(robotsUrl, text)
        const delay = robot?.getCrawlDelay(ROBOTS_UA)
        const crawlDelayMs = typeof delay === 'number' && Number.isFinite(delay) && delay > 0 ? Math.round(delay * 1000) : 0
        this.cache.set(origin, { robot, fetchedAt: Date.now(), status, crawlDelayMs })
        return { ok: true, status, allowAll: !robot, crawlDelayMs, ms: Date.now() - t0 }
      }
      await res.body?.cancel().catch(() => {})
      if (status >= 400 && status < 500 && status !== 429) {
        this.cache.set(origin, { robot: null, fetchedAt: Date.now(), status, crawlDelayMs: 0 })
        return { ok: true, status, allowAll: true, crawlDelayMs: 0, ms: Date.now() - t0 }
      }
      return { ok: false, status, reason: `HTTP ${status}`, ms: Date.now() - t0 }
    } catch (e) {
      const info = describeFetchError(e, ROBOTS_TIMEOUT_MS)
      return { ok: false, status: null, reason: info.msg, ms: Date.now() - t0 }
    }
  }
}
