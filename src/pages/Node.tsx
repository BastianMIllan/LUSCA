import { useEffect, useRef, useState } from 'react'
import { ZONES } from '@shared/protocol'
import { useNeuron } from '@/lib/gpu'
import { useSampled, useTween } from '@/lib/hooks'
import { useWallet } from '@/lib/wallet'
import { fmtGflops, fmtInt } from '@/lib/format'
import { DepthRail } from '@/components/node/DepthRail'
import { DetectStage } from '@/components/node/DetectStage'
import { BenchStage } from '@/components/node/BenchStage'
import { ZoneStage } from '@/components/node/ZoneStage'
import { DiveStage } from '@/components/node/DiveStage'
import { NetworkPanel } from '@/components/node/NetworkPanel'
import { DesktopPanel } from '@/components/node/DesktopPanel'
import { ZonesTable } from '@/components/node/ZonesTable'
import type { StageState } from '@/components/node/Stage'
import { depthFor, fmtG, fmtInk, fmtM, scrollToId } from '@/components/node/util'
import '@/components/obs/parts.css'
import './node.css'

const wait = (ms: number) => new Promise<void>((r) => window.setTimeout(r, ms))

function connText(conn: string): string {
  if (conn === 'live') return 'coordinator live · server-verified INK'
  if (conn === 'replay') return 'no coordinator · replaying a recorded crawl · INK is a local estimate'
  if (conn === 'offline') return 'no coordinator · synthetic feed · INK is a local estimate'
  return 'linking to coordinator…'
}

const minG = (g: number) => (g >= 1000 ? `${g / 1000}k` : String(g))

/** Five-zone ladder: where a measured score lands, or that it has not been measured yet. */
function ZoneLadder({ zone }: { zone: string | null }) {
  const at = ZONES.findIndex((z) => z.zone === zone)
  return (
    <div className="dz">
      <div className="dz-head">
        <span>zones · min gflops</span>
        <span>{at < 0 ? 'unmeasured' : `${ZONES[at].name.toLowerCase()} · ${ZONES[at].depth}`}</span>
      </div>
      <ol className="dz-row">
        {ZONES.map((z, i) => (
          <li key={z.zone} className={`dz-z ${i === at ? 'on' : at >= 0 && i < at ? 'past' : ''}`} aria-current={i === at ? 'true' : undefined}>
            <i aria-hidden="true" />
            <span className="dz-n">{z.zone}</span>
            <span className="dz-g num">{minG(z.minGflops)}</span>
          </li>
        ))}
      </ol>
    </div>
  )
}

/** Small "dive computer" readout in the hero. */
function DiveComputer() {
  const status = useNeuron((s) => s.status)
  const det = useNeuron((s) => s.detect)
  const bench = useNeuron((s) => s.bench)
  const zone = useNeuron((s) => s.zone)
  const ink = useNeuron((s) => s.ink)
  const jobs = useNeuron((s) => s.jobs)
  const mode = useNeuron((s) => s.mode)
  const conn = useSampled((s) => s.conn, 500)
  const pool = useSampled((s) => s.stats, 1000)
  const live = conn === 'live'
  const depth = bench ? depthFor(bench.gflops) : 0
  const shownDepth = useTween(depth, 0.06)
  const zinfo = ZONES.find((z) => z.zone === zone)
  const running = status === 'running' || status === 'paused'
  return (
    <div className="dcomp" aria-label="Your neuron at a glance">
      <div className="dcomp-head">
        <span className={`led ${status === 'running' ? 'on pulse' : conn === 'live' ? 'white' : 'white pulse'}`} aria-hidden="true" />
        <span>dive computer</span>
        <span className="dcomp-r">{running ? (mode === 'live' ? 'live' : 'local') : status}</span>
      </div>
      <div className="dcomp-depth">
        <span className="num">{bench ? fmtInt(shownDepth) : '0'}</span>
        <span className="dcomp-u">m</span>
      </div>
      <dl className="dcomp-kv">
        <div>
          <dt>adapter</dt>
          <dd>{det ? (det.supported ? det.label : det.cpu.label) : 'not probed'}</dd>
        </div>
        <div>
          <dt>throughput</dt>
          <dd>{bench ? `${fmtG(bench.gflops)} GFLOPS` : '—'}</dd>
        </div>
        <div>
          <dt>zone</dt>
          <dd>{zinfo ? `${zinfo.zone} · ×${zinfo.bonus.toFixed(2)} ink` : '—'}</dd>
        </div>
        <div>
          <dt>jobs</dt>
          <dd>{fmtInt(jobs)}</dd>
        </div>
        <div>
          <dt>ink</dt>
          <dd className="hot">{fmtInk(ink)}</dd>
        </div>
      </dl>
      <ZoneLadder zone={zinfo?.zone ?? null} />
      <div className="dcomp-pool">
        <div className="dp">
          <span className="label">neurons online</span>
          <span className="dp-v num">{live ? fmtInt(pool.neurons) : '—'}</span>
        </div>
        <div className="dp">
          <span className="label">pooled compute</span>
          <span className="dp-v num">{live ? fmtGflops(pool.gflops) : '—'}</span>
        </div>
        <p className="dp-note mono">{live ? 'the pool you join · live from the coordinator' : 'pool totals need the live coordinator'}</p>
      </div>
    </div>
  )
}

function Stepper({ states, values }: { states: StageState[]; values: string[] }) {
  const items: [string, string, string][] = [
    ['01', 'Detect', 'detect'],
    ['02', 'Benchmark', 'bench'],
    ['03', 'Zone', 'zone'],
    ['04', 'Dive', 'dive'],
  ]
  return (
    <nav className="stepper" aria-label="Dive stages">
      <ol>
        {items.map(([n, name, id], i) => (
          <li key={id} className={`step step-${states[i]}`}>
            <a
              href={`#${id}`}
              onClick={(e) => {
                e.preventDefault()
                scrollToId(id)
              }}
            >
              <span className="step-n mono">{n}</span>
              <span className="step-name">{name}</span>
              <span className="step-st mono">{states[i] === 'busy' ? 'working' : states[i]}</span>
              <span className="step-v mono">{values[i]}</span>
            </a>
          </li>
        ))}
      </ol>
    </nav>
  )
}

export default function Node() {
  const root = useRef<HTMLDivElement>(null)
  const status = useNeuron((s) => s.status)
  const det = useNeuron((s) => s.detect)
  const bench = useNeuron((s) => s.bench)
  const zone = useNeuron((s) => s.zone)
  const jobs = useNeuron((s) => s.jobs)
  const conn = useSampled((s) => s.conn, 500)
  const [auto, setAuto] = useState(false)

  useEffect(() => {
    document.title = 'Node — LUSCA'
  }, [])

  const running = status === 'running' || status === 'paused'
  const states: StageState[] = [
    status === 'detecting' ? 'busy' : det ? 'done' : 'ready',
    !det ? 'locked' : status === 'benchmarking' ? 'busy' : bench ? 'done' : 'ready',
    !bench ? 'locked' : 'done',
    !bench ? 'locked' : running ? 'busy' : 'ready',
  ]
  const values = [
    det ? (det.supported ? det.label : 'no webgpu · cpu') : 'probe adapter',
    bench ? `${fmtG(bench.gflops)} GFLOPS` : status === 'benchmarking' ? 'measuring…' : 'time a real matmul',
    bench && zone ? `${zone} · ${fmtM(depthFor(bench.gflops))}` : 'find your depth',
    running ? `${status === 'paused' ? 'paused' : 'diving'} · ${fmtInt(jobs)} jobs` : jobs > 0 ? `${fmtInt(jobs)} jobs done` : 'verifiable work',
  ]

  const autoDive = async () => {
    if (auto) return
    setAuto(true)
    try {
      const n = useNeuron.getState()
      if (!n.bench) {
        scrollToId('bench')
        if (!n.detect) await n.runDetect()
        const b = await useNeuron.getState().benchmark()
        if (!b) return
        scrollToId('zone')
        await wait(2200)
      }
      scrollToId('dive')
      await useNeuron.getState().start({ wallet: useWallet.getState().address })
    } finally {
      setAuto(false)
    }
  }

  return (
    <div className="nd" ref={root}>
      <div className="nd-snow" aria-hidden="true" />
      <DepthRail root={root} />
      <div className="nd-main">
        <header className="nd-hero">
          <div className="hero-strip mono">
            <span>[ 03 ] node</span>
            <span className="hs-mid">plug in · get measured · do verifiable work</span>
            <span className="hs-r">
              <span className={`led ${conn === 'live' ? 'on pulse' : 'white pulse'}`} aria-hidden="true" />
              <span className="hs-t">{connText(conn)}</span>
            </span>
          </div>
          <div className="nd-hero-grid">
            <div className="nd-hero-copy">
              <h1 className="display nd-h1">
                <span>Plug your GPU</span>
                <span>into the creature</span>
              </h1>
              <p className="nd-hero-p">
                The arms crawl; your graphics card thinks. From this tab — no install, no account — LUSCA probes your adapter, times a real matrix
                multiply, drops you to your ocean depth, then feeds you dedupe jobs the server can check. Verified work earns <b className="hot">INK</b>.
              </p>
              <div className="nd-actions">
                {running ? (
                  <button type="button" className="btn primary lg" onClick={() => scrollToId('dive')}>
                    watch your neuron dive <span aria-hidden="true">↓</span>
                  </button>
                ) : (
                  <button type="button" className="btn primary lg" onClick={() => void autoDive()} disabled={auto || status === 'benchmarking'} aria-busy={auto}>
                    {auto ? 'descending…' : 'auto-dive · all four stages'} <span aria-hidden="true">↓</span>
                  </button>
                )}
                <button type="button" className="btn lg" onClick={() => scrollToId('detect')}>
                  step by step
                </button>
              </div>
              <p className="nd-fine mono">testnet · INK is points for verified work, not money · nothing leaves this tab until you start the dive</p>
            </div>
            <DiveComputer />
          </div>
          <Stepper states={states} values={values} />
        </header>

        <DetectStage state={states[0]} />
        <BenchStage state={states[1]} />
        <ZoneStage state={states[2]} />
        <DiveStage state={states[3]} />
        <NetworkPanel />
        <DesktopPanel />
        <ZonesTable />

        <footer className="nd-floor">
          <div className="floor-rule" aria-hidden="true" />
          <div className="floor-row mono">
            <span>11,000 m</span>
            <span className="floor-mid">hadal floor · challenger deep</span>
            <span>pressure ≈ 1,086 bar</span>
          </div>
          <p className="floor-h display">The deepest arms are yours.</p>
        </footer>
      </div>
    </div>
  )
}
