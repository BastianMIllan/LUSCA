// Live connection to the LUSCA server. Falls back to replaying a recorded real
// session (public/replay/session.json) when no server is reachable, so the site
// always shows real crawl data.
import type { ClientMsg, Hello, ServerMsg } from '@shared/protocol'
import { bus } from './bus'
import { useLive } from './store'
import { startSynth, stopSynth } from './synth'

let ws: WebSocket | null = null
let started = false
let retry = 0
let replayTimer: number | null = null
let everLive = false

function dispatch(msg: ServerMsg) {
  useLive.getState().apply(msg)
  bus.emit(msg)
}

function wsUrl() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws'
  return `${proto}://${location.host}/ws`
}

function connect() {
  // static builds have no server: go straight to the recorded replay
  if (import.meta.env.VITE_STATIC === '1') {
    void startReplay()
    return
  }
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
    }
    dispatch(msg)
  }
  sock.onclose = () => {
    window.clearTimeout(giveUp)
    if (ws === sock) ws = null
    // first failure without ever being live -> replay real recorded data meanwhile
    if (!everLive && replayTimer === null) void startReplay()
    else if (everLive && useLive.getState().conn === 'live') useLive.getState().setConn('connecting')
    retry = Math.min(retry + 1, 6)
    // retry quickly after a live drop; back off to 30 s while replaying/simulating
    const delay = everLive ? 1000 * 2 ** Math.min(retry, 4) : Math.min(30_000, 2000 * 2 ** retry)
    window.setTimeout(connect, delay)
  }
  sock.onerror = () => sock.close()
}

export function startLive() {
  if (started) return
  started = true
  if (new URLSearchParams(location.search).has('synth')) {
    useLive.getState().setConn('offline')
    startSynth(dispatch)
    return
  }
  connect()
}

export function send(msg: ClientMsg): boolean {
  if (ws && ws.readyState === WebSocket.OPEN) {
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
