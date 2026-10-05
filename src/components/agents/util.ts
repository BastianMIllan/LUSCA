// Shared helpers for the Agents page (roster table, spawn panel, dossier).
import type { AgentInfo, AgentState, PageRecord, Trace } from '@shared/protocol'
import { useSampled } from '@/lib/hooks'
import { useLive, type ConnState, type RejectEvent } from '@/lib/store'

/** States in which an agent is actually working a page. */
export const WORKING: ReadonlySet<AgentState> = new Set<AgentState>(['seek', 'fetch', 'parse', 'taste', 'dedupe', 'store'])

/** Pipeline order, used for the state ladder and for sorting by state. */
export const LADDER: { key: AgentState; label: string; hint: string }[] = [
  { key: 'seek', label: 'SEEK', hint: 'pick a link' },
  { key: 'fetch', label: 'FETCH', hint: 'download' },
  { key: 'parse', label: 'PARSE', hint: 'read text' },
  { key: 'taste', label: 'TASTE', hint: 'score 0–1' },
  { key: 'dedupe', label: 'DEDUPE', hint: 'skip copies' },
  { key: 'store', label: 'STORE', hint: 'keep it' },
]

export const STAGE: Record<AgentState, number> = {
  seek: 0, fetch: 1, parse: 2, taste: 3, dedupe: 4, store: 5, reject: 6, error: 7, sleep: 8, idle: 9,
}

/** Accept threshold used by the taste stage. */
export const TASTE_MIN = 0.35

export const NAME_RE = /^[a-z0-9-]{2,16}$/

/** Server-side cap on total agents (server/crawler MAX_AGENTS). */
export const MAX_AGENTS = 64

export function acceptRate(a: { pages: number; rejected: number }): number | null {
  const n = a.pages + a.rejected
  return n > 0 ? a.pages / n : null
}

/** Per-agent counters this tab has watched happen (pages kept, tokens, drops). */
export interface Seen {
  pages: number
  tokens: number
  rejected: number
}

export function seenByAgent(pages: PageRecord[], rejects: RejectEvent[]): Map<number, Seen> {
  const m = new Map<number, Seen>()
  const get = (id: number) => {
    let s = m.get(id)
    if (!s) m.set(id, (s = { pages: 0, tokens: 0, rejected: 0 }))
    return s
  }
  for (const p of pages) {
    const s = get(p.agentId)
    s.pages++
    s.tokens += p.tokens
  }
  for (const r of rejects) get(r.agentId).rejected++
  return m
}

/**
 * Lifetime counters never read lower than what this tab saw on the wire. The
 * server's totals win whenever they are larger (always, when live); a feed that
 * does not report per-agent totals (the synthetic one) falls back to what was
 * observed instead of a column of zeros.
 */
export function withSeen(a: AgentInfo, s: Seen | undefined): AgentInfo {
  if (!s || (s.pages <= a.pages && s.tokens <= a.tokens && s.rejected <= a.rejected)) return a
  return { ...a, pages: Math.max(a.pages, s.pages), tokens: Math.max(a.tokens, s.tokens), rejected: Math.max(a.rejected, s.rejected) }
}

export function byCode(a: AgentInfo, b: AgentInfo): number {
  return a.sector - b.sector || a.slot - b.slot || a.id - b.id
}

/** Slot a newly spawned agent would take on an arm (mirrors the server). */
export function nextSlot(agents: AgentInfo[], sector: number): number {
  let m = 0
  for (const a of agents) if (a.sector === sector) m = Math.max(m, a.slot + 1)
  return m
}

export function connWord(c: ConnState): string {
  if (c === 'live') return 'live'
  if (c === 'replay') return 'replay of a real recorded crawl'
  if (c === 'offline') return 'synthetic demo feed'
  return 'linking'
}

export function connShort(c: ConnState): string {
  if (c === 'live') return 'LIVE'
  if (c === 'replay') return 'REPLAY'
  if (c === 'offline') return 'SIM'
  return 'LINK'
}

export function traceKey(t: Trace): string {
  return `${t.ts}|${t.step}|${t.msg}`
}

/**
 * A page headline worth reading: the real title, else words recovered from the
 * url path ("/t/aave-v4-roadmap/18899" → "aave v4 roadmap"), else the host. A
 * "title" that is just a fragment of the url (no spaces, contained in it) does
 * not count as a title.
 */
export function readableTitle(title: string | null | undefined, url: string | null | undefined, host: string | null | undefined): string {
  const t = title?.trim()
  if (t && !(url && !/\s/.test(t) && url.includes(t))) return t
  if (url) {
    try {
      const segs = new URL(url).pathname.split('/').filter(Boolean)
      for (let i = segs.length - 1; i >= 0; i--) {
        let seg = segs[i]
        try {
          seg = decodeURIComponent(seg)
        } catch {
          /* keep raw */
        }
        if (/[a-z]{3,}/i.test(seg)) return seg.replace(/\.(html?|php|md)$/i, '').replace(/[-_+]+/g, ' ').trim()
      }
    } catch {
      /* not a url */
    }
  }
  return host ? cleanHost(host) : 'untitled page'
}

export function cleanHost(h: string | null | undefined): string {
  return h ? h.replace(/^www\./, '') : '—'
}

// last settled (non-'connecting') mode, tracked outside React
let settled: ConnState = useLive.getState().conn
useLive.subscribe((st) => {
  if (st.conn !== 'connecting') settled = st.conn
})

/**
 * Connection mode for labels. Without a server the client keeps retrying, which
 * briefly flips the mode to 'connecting' every few seconds; hold the last settled
 * replay/sim mode through those retries so copy does not flicker. A dropped live
 * link is real news and shows as 'connecting'. Gate actions on the raw `conn`.
 */
export function useSettledConn(): ConnState {
  const conn = useSampled((s) => s.conn, 300)
  return conn === 'connecting' && (settled === 'replay' || settled === 'offline') ? settled : conn
}
