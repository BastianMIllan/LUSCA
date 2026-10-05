// Live connection to the LUSCA server. Falls back to replaying a recorded real
// session (public/replay/session.json) when no server is reachable, so the site
// always shows real crawl data.
//
// Bandwidth: a tab that stays hidden for VITE_LUSCA_HIDDEN_CLOSE_S (default 60 s)
// closes its socket and stops retrying; it reconnects the moment it is visible
// again (the server re-sends the full 'hello' snapshot, and a running neuron
// re-registers on it). Reconnect delays carry ±VITE_LUSCA_RECONNECT_JITTER
// (default 0.5 = ±50 %) random jitter so a server restart is not met by every
// tab at the same instant.
import type { ClientMsg, Hello, ServerMsg } from '@shared/protocol'
import { bus } from './bus'
import { useLive } from './store'
import { startSynth, stopSynth } from './synth'

function envNum(v: unknown, fallback: number, lo: number, hi: number): number {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback
}

/** Close the socket after this long in a hidden tab. 0 disables. */
const HIDDEN_CLOSE_MS = envNum(import.meta.env.VITE_LUSCA_HIDDEN_CLOSE_S, 60, 0, 86_400) * 1000
/** Reconnect delay is multiplied by a random factor in [1 - J, 1 + J]. */
const JITTER = envNum(import.meta.env.VITE_LUSCA_RECONNECT_JITTER, 0.5, 0, 0.9)
/** Never park while GPU job traffic is this recent: an unanswered job counts as a failure. */
const JOB_GRACE_MS = 15_000

let ws: WebSocket | null = null
let started = false
let retry = 0
let replayTimer: number | null = null
let everLive = false
let reconnectTimer: number | null = null
let hiddenTimer: number | null = null
let parked = false // socket closed on purpose because the tab is hidden
let lastJobAt = -Infinity

function dispatch(msg: ServerMsg) {
  useLive.getState().apply(msg)
  bus.emit(msg)
}

function wsUrl() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws'
  return `${proto}://${location.host}/ws`
}

function withJitter(ms: number): number {
  return Math.max(250, Math.round(ms * (1 + JITTER * (2 * Math.random() - 1))))
}

function scheduleReconnect(ms: number) {
  if (reconnectTimer !== null) window.clearTimeout(reconnectTimer)
  reconnectTimer = window.setTimeout(() => {
    reconnectTimer = null
    connect()
  }, ms)
}

function connect() {
  // static builds have no server: go straight to the recorded replay
  if (import.meta.env.VITE_STATIC === '1') {
    void startReplay()
    return
  }
  // parked (hidden tab): the visibility handler reconnects; one socket at a time
  if (parked) return
  if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return
  const st = useLive.getState()
  // only show LINKING before we have anything to show; replay/SIM keep their label while we retry
  if (!everLive && st.conn === 'connecting') st.setConn('connecting')
  let opened = false
  const sock = new WebSocket(wsUrl())
  ws = sock
  const giveUp = window.setTimeout(() => {
    if (!opened) sock.close()
  }, 2500)

  sock.onopen = () => {
    opened = true
    window.clearTimeout(giveUp)
    retry = 0
  }
  sock.onmessage = (ev) => {
    let msg: ServerMsg
    try {
      msg = JSON.parse(ev.data as string) as ServerMsg
    } catch {
      return
    }
    if (msg.t === 'hello') {
      stopReplay()
      stopSynth()
      everLive = true
      useLive.getState().setConn('live')
    } else if (msg.t === 'job') {
      lastJobAt = performance.now()
    }
    dispatch(msg)
  }
  sock.onclose = () => {
    window.clearTimeout(giveUp)
    // a socket replaced by a newer one (e.g. closed while parking) must not touch state
    if (ws !== sock) return
    ws = null
    // first failure without ever being live -> replay real recorded data meanwhile
    if (!everLive && replayTimer === null) void startReplay()
    else if (everLive && useLive.getState().conn === 'live') useLive.getState().setConn('connecting')
    if (parked) return // hidden tab: reconnect when visible again
    retry = Math.min(retry + 1, 6)
    // retry quickly after a live drop; back off to 30 s while replaying/simulating
    const delay = everLive ? 1000 * 2 ** Math.min(retry, 4) : Math.min(30_000, 2000 * 2 ** retry)
    scheduleReconnect(withJitter(delay))
  }
  sock.onerror = () => sock.close()
}

// ─── hidden-tab parking ─────────────────────────────────────

function park() {
  hiddenTimer = null
  if (parked || !document.hidden) return
  // a neuron finishing a job in the background: wait for it rather than fail the job
  if (performance.now() - lastJobAt < JOB_GRACE_MS) {
    hiddenTimer = window.setTimeout(park, JOB_GRACE_MS)
    return
  }
  parked = true
  if (reconnectTimer !== null) {
    window.clearTimeout(reconnectTimer)
    reconnectTimer = null
  }
  // onclose sees `parked` and does not schedule a retry
  ws?.close(1000, 'tab hidden')
}

function onVisibility() {
  if (document.hidden) {
    if (HIDDEN_CLOSE_MS > 0 && !parked && hiddenTimer === null) hiddenTimer = window.setTimeout(park, HIDDEN_CLOSE_MS)
    return
  }
  if (hiddenTimer !== null) {
    window.clearTimeout(hiddenTimer)
    hiddenTimer = null
  }
  if (parked) {
    parked = false
    retry = 0
    connect()
  }
}

export function startLive() {
  if (started) return
  started = true
  if (new URLSearchParams(location.search).has('synth')) {
    useLive.getState().setConn('offline')
    startSynth(dispatch)
    return
  }
  // static builds have no socket to park; the replay keeps running regardless
  if (import.meta.env.VITE_STATIC !== '1' && typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibility)
    onVisibility() // opened in a background tab: start the clock now
  }
  connect()
}

export function send(msg: ClientMsg): boolean {
  if (ws && ws.readyState === WebSocket.OPEN) {
    if (msg.t === 'job.request' || msg.t === 'job.result') lastJobAt = performance.now()
    ws.send(JSON.stringify(msg))
    return true
  }
  return false
}

export function isLive() {
  return useLive.getState().conn === 'live'
}

// ─── replay ─────────────────────────────────────────────────

interface ReplayFile {
  hello: Hello
  events: { dt: number; msg: ServerMsg }[]
}

let replayData: ReplayFile | null = null

async function startReplay() {
  if (useLive.getState().conn === 'live') return
  try {
    if (!replayData) {
      const res = await fetch(`${import.meta.env.BASE_URL}replay/session.json`)
      if (!res.ok) throw new Error('no replay')
      replayData = (await res.json()) as ReplayFile
    }
  } catch {
    // no server, no recording: run the labelled synthetic feed so the site still breathes
    useLive.getState().setConn('offline')
    startSynth(dispatch)
    return
  }
  if (useLive.getState().conn === 'live') return
  useLive.getState().setConn('replay')
  playFrom(replayData)
}

function playFrom(data: ReplayFile) {
  const t0 = performance.now()
  const now = Date.now()
  const shift = now - data.hello.serverTime
  dispatch({ ...data.hello, mode: 'replay', serverTime: now })
  let i = 0
  const step = () => {
    replayTimer = null
    if (useLive.getState().conn === 'live') return
    const elapsed = performance.now() - t0
    while (i < data.events.length && data.events[i].dt <= elapsed) {
      dispatch(retime(data.events[i].msg, shift))
      i++
    }
    if (i >= data.events.length) {
      replayTimer = window.setTimeout(() => playFrom(data), 1500)
      return
    }
    replayTimer = window.setTimeout(step, Math.max(16, Math.min(250, data.events[i].dt - elapsed)))
  }
  step()
}

// shift recorded timestamps so "ago" labels read naturally during replay
function retime(msg: ServerMsg, shift: number): ServerMsg {
  switch (msg.t) {
    case 'agent':
      return { ...msg, agent: { ...msg.agent, since: msg.agent.since + shift } }
    case 'trace':
      return { ...msg, trace: { ...msg.trace, ts: msg.trace.ts + shift } }
    case 'page':
      return { ...msg, page: { ...msg.page, ts: msg.page.ts + shift } }
    case 'reject':
    case 'discover':
      return { ...msg, ts: msg.ts + shift }
    default:
      return msg
  }
}

function stopReplay() {
  if (replayTimer !== null) {
    window.clearTimeout(replayTimer)
    replayTimer = null
  }
}
