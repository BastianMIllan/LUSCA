import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import type { AgentState } from '@shared/protocol'
import { ZONES } from '@shared/protocol'
import { SECTORS } from '@shared/sectors'
import { Creature } from '@/components/creature/Creature'
import { Count, Spark } from '@/components/obs/parts'
import { Logo } from '@/components/shell/Logo'
import { bus } from '@/lib/bus'
import { useSampled } from '@/lib/hooks'
import { useLive } from '@/lib/store'
import { fmtCompact, fmtInt } from '@/lib/format'
import '@/components/obs/parts.css'
import './landing.css'

/* ─── hero ───────────────────────────────────────────────── */

function Telemetry() {
  const s = useSampled((st) => st.stats, 400)
  const m = useSampled((st) => st.model, 600)
  const conn = useSampled((st) => st.conn, 600)
  const rows: [string, number, boolean?][] = [
    ['pages swallowed', s.pages],
    ['tokens', s.tokens, true],
    ['hosts', s.domains],
    ['frontier', s.frontier, true],
    ['agents working', s.agentsActive],
    ['neurons', s.neurons],
  ]
  return (
    <div className="tele">
      <div className="tele-head">
        <span className={`led ${conn === 'live' ? 'on pulse' : 'white pulse'}`} />
        <span>{conn === 'live' ? 'live telemetry' : conn === 'replay' ? 'replay · recorded crawl' : 'telemetry'}</span>
      </div>
      {rows.map(([k, v, c]) => (
        <div key={k} className="tele-row">
          <span className="label">{k}</span>
          <span className="tele-v">
            <Count value={v} compact={c} />
          </span>
        </div>
      ))}
      <div className="tele-row">
        <span className="label">sepia loss</span>
        <span className="tele-v hot num">{m.loss ? m.loss.toFixed(3) : '—'}</span>
      </div>
    </div>
  )
}

function Ticker() {
  const pages = useSampled((st) => st.pages.slice(0, 24), 2500)
  const items = pages.length
    ? pages
    : SECTORS.map((s) => ({ id: s.key, host: s.seeds[0].split('/')[2], title: s.blurb, tokens: 0, sector: s.id }))
  const row = (
    <>
      {items.map((p) => (
        <span key={p.id} className="tk-item">
          <span className="tk-sec">{SECTORS[p.sector]?.roman}</span>
          <span className="tk-host">{p.host.replace(/^www\./, '')}</span>
          <span className="tk-title">{p.title}</span>
          {p.tokens > 0 && <span className="tk-tok">+{fmtCompact(p.tokens)} tok</span>}
          <span className="tk-sep">/</span>
        </span>
      ))}
    </>
  )
  return (
    <div className="ticker" aria-label="Pages the creature just swallowed">
      <div className="tk-label">
        <span className="led on pulse" /> swallowed
      </div>
      <div className="tk-track">
        <div className="tk-run">
          {row}
          {row}
        </div>
      </div>
    </div>
  )
}

function Hero() {
  return (
    <section className="hero">
      <div className="hero-gl">
        <Creature variant="hero" />
      </div>
      <div className="hero-vignette" aria-hidden="true" />
      <div className="hero-grid" aria-hidden="true" />

      <div className="hero-top mono">
        <span>[ 00 ]</span>
        <span>a swarm that reads the crypto web</span>
        <span className="hero-top-r">testnet · season 0</span>
      </div>

      <div className="hero-copy">
        <h1 className="hero-h display">
          <span className="hh-line">Eight arms.</span>
          <span className="hh-line">
            One <em>mind</em>.
          </span>
        </h1>
        <p className="hero-p">
          LUSCA is a living swarm of autonomous agents. Its arms crawl governance forums, research, docs and standards — <b>tasting</b> every page,
          keeping only signal, and feeding <b>SEPIA</b>, a language model growing from scratch. Watch every arm think in real time. Plug in your GPU.
          Earn <b className="hot">INK</b> for work the network can verify.
        </p>
        <div className="hero-cta">
          <Link to="/live" className="btn primary lg">
            watch it think <span aria-hidden="true">→</span>
          </Link>
          <Link to="/node" className="btn lg">
            plug in your gpu
          </Link>
        </div>
      </div>

      <Telemetry />
      <Ticker />
    </section>
  )
}

/* ─── spider vs octopus ──────────────────────────────────── */

const VERSUS: [string, string, string][] = [
  ['who does the work', 'the team’s servers. you buy a ticket and wait.', 'you do. a browser tab or a GPU — every job verified.'],
  ['how rewards split', 'equal shares for any crawler that clears a minimum.', 'weighted by verified work: pages tasted, FLOPs proven.'],
  ['ceiling', 'earnings cap at 2× cost, then the crawler dies.', 'no kill-switch. emissions taper by season, work keeps paying.'],
  ['capacity', 'a fixed number of slots. sales pause when full.', 'open. every neuron that joins adds capacity.'],
  ['where yield comes from', 'trading fees. volume dies, yield dies.', 'data licensing, inference, crawl orders, compute — plus fees.'],
  ['what you can see', 'a screenshot and a process table.', 'every decision: frontier picks, taste scores, dedupe, loss.'],
  ['the model', 'retrained from zero when a run gets funded.', 'SEPIA trains continuously. watch the loss. talk to it.'],
  ['your gpu', 'not invited.', 'one click with WebGPU. five depth zones, EPI → HADAL.'],
]

function Versus() {
  return (
    <section className="sec versus">
      <div className="sec-head">
        <span className="sec-i mono">[ 01 ]</span>
        <h2 className="display sec-h">
          Spiders wait.
          <br />
          Octopi hunt.
        </h2>
        <p className="sec-k">
          A spider sits in one web and eats what lands in it. An octopus sends eight thinking arms into every crevice — and tastes everything before it
          swallows.
        </p>
      </div>
      <div className="vs-table" role="table">
        <div className="vs-row vs-headrow" role="row">
          <span role="columnheader" />
          <span role="columnheader" className="vs-them">
            the spider model
          </span>
          <span role="columnheader" className="vs-us">
            <Logo size={16} color="var(--ink)" /> lusca
          </span>
        </div>
        {VERSUS.map(([k, a, b], i) => (
          <div key={k} className="vs-row" role="row">
            <span role="cell" className="vs-k">
              <span className="vs-n num">{String(i + 1).padStart(2, '0')}</span>
              {k}
            </span>
            <span role="cell" className="vs-a">
              {a}
            </span>
            <span role="cell" className="vs-b">
              {b}
            </span>
          </div>
        ))}
      </div>
    </section>
  )
}

/* ─── anatomy of a decision (live) ───────────────────────── */

const STEPS: { st: AgentState; name: string; line: string }[] = [
  { st: 'seek', name: 'Seek', line: 'pick the most promising url from a frontier of thousands — anchor text, host prior, depth.' },
  { st: 'fetch', name: 'Fetch', line: 'one polite GET. robots.txt honored, one request per host, crawl-delay respected.' },
  { st: 'parse', name: 'Parse', line: 'strip the chrome, keep the prose, harvest every outbound link.' },
  { st: 'taste', name: 'Taste', line: 'score crypto relevance against a 900-term weighted lexicon. below 0.35 it gets spat out.' },
  { st: 'dedupe', name: 'Dedupe', line: '64-bit simhash against everything already eaten. GPU neurons catch semantic twins.' },
  { st: 'store', name: 'Store', line: 'tokenize, append to the dataset, feed SEPIA. the mantle flashes toward that arm.' },
]

function Anatomy() {
  // Follow ONE agent through its loop so the sequence reads like a film, not noise.
  const [featured, setFeatured] = useState<number | null>(null)
  const [cur, setCur] = useState<AgentState | null>(null)
  const [msgs, setMsgs] = useState<Record<string, string>>({})
  const [visit, setVisit] = useState(0)
  const feat = useRef<number | null>(null)
  const shown = useRef<number | null>(null)
  const handoff = useRef(0)
  const agents = useSampled((s) => s.agents, 1000)

  useEffect(() => {
    const pick = () => {
      const pool = useLive.getState().agents.filter((a) => a.state === 'seek' || a.state === 'fetch')
      const a = pool[Math.floor(Math.random() * pool.length)]
      if (!a) return
      feat.current = a.id
      shown.current = a.id
      setFeatured(a.id)
      setCur(a.state)
      setMsgs({})
      setVisit((v) => v + 1)
    }
    pick()
    const offA = bus.on('agent', (m) => {
      if (feat.current === null) {
        if (performance.now() > handoff.current) pick()
        return
      }
      if (m.agent.id !== feat.current) return
      setCur(m.agent.state)
      if (m.agent.state === 'store' || m.agent.state === 'reject' || m.agent.state === 'error') {
        feat.current = null
        handoff.current = performance.now() + 2200
      }
    })
    const offT = bus.on('trace', (m) => {
      // keep listening to the last featured agent until the next one is picked
      if (m.trace.agentId !== shown.current) return
      setMsgs((x) => ({ ...x, [m.trace.step]: m.trace.msg }))
    })
    const id = window.setInterval(() => {
      if (feat.current === null && performance.now() > handoff.current) pick()
    }, 500)
    return () => {
      offA()
      offT()
      window.clearInterval(id)
    }
  }, [])

  const order: Record<string, number> = { seek: 0, fetch: 1, parse: 2, taste: 3, dedupe: 4, store: 5, reject: 3, error: 1 }
  const at = cur ? order[cur] ?? -1 : -1
  const failed = cur === 'reject' || cur === 'error'
  const a = featured !== null ? agents.find((x) => x.id === featured) : undefined
  return (
    <section className="sec anatomy">
      <div className="sec-head">
        <span className="sec-i mono">[ 02 ]</span>
        <h2 className="display sec-h">
          Anatomy of
          <br />a decision.
        </h2>
        <p className="sec-k">Every agent runs this loop, out loud. Below, one real agent is followed through it — every line is its actual trace, streamed from the swarm.</p>
      </div>
      <div className="follow mono" key={visit}>
        <span className="led on pulse" />
        following <b>{a ? `${a.code} ${a.name}` : '…'}</b>
        <span className="dim">{a?.url ? `→ ${a.url.replace(/^https?:\/\//, '').slice(0, 72)}` : ''}</span>
        {failed && <span className="tag" style={{ borderColor: 'var(--err)', color: 'var(--err)' }}>spat out</span>}
        {cur === 'store' && <span className="tag solid">swallowed</span>}
      </div>
      <ol className="steps">
        {STEPS.map((s, i) => {
          const state = i < at ? 'done' : i === at ? (failed ? 'fail' : 'now') : 'todo'
          return (
            <li key={s.st} className={`step step-${state}`}>
              <span className="step-i num">{String(i + 1).padStart(2, '0')}</span>
              <span className="step-name display">{s.name}</span>
              <span className="step-line">{s.line}</span>
              <span className="step-live mono">{msgs[s.st] ?? (state === 'todo' ? '' : '…')}</span>
            </li>
          )
        })}
      </ol>
      <div className="anatomy-cta">
        <Link to="/live" className="btn">
          watch all {agents.length || 24} agents at once →
        </Link>
      </div>
    </section>
  )
}

/* ─── the fact ───────────────────────────────────────────── */

function Neurons() {
  return (
    <section className="paper">
      <div className="paper-inner">
        <div className="paper-i mono">[ 03 ] · octopus vulgaris · ~500,000,000 neurons</div>
        <div className="paper-big display">⅔</div>
        <div className="paper-copy">
          <h2 className="display">of its neurons live in its arms.</h2>
          <p>
            Each arm tastes, decides and grabs on its own; the brain only sets intent. LUSCA is built the same way. Agents choose their next link, judge
            relevance and reject junk locally. The mantle coordinates, keeps the dataset and trains the model. Nothing waits on a central queue — so
            the swarm scales with every arm and every neuron you add.
          </p>
          <div className="paper-facts">
            <div>
              <span className="mono">8</span>
              <span>arms · one per sector of the crypto web</span>
            </div>
            <div>
              <span className="mono">3+</span>
              <span>agents per arm, more as users spawn them</span>
            </div>
            <div>
              <span className="mono">1</span>
              <span>mind · SEPIA, trained on everything they keep</span>
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}

/* ─── gpu zones ──────────────────────────────────────────── */

function Zones() {
  return (
    <section className="sec zones">
      <div className="sec-head">
        <span className="sec-i mono">[ 04 ]</span>
        <h2 className="display sec-h">
          Your GPU
          <br />
          has a depth.
        </h2>
        <p className="sec-k">
          Open the node page and your browser benchmarks your GPU with a real WebGPU matmul kernel. The deeper it sinks, the bigger the jobs it gets — and
          the more INK each verified GFLOP pays (+15% per zone).
        </p>
      </div>
      <div className="strata">
        {ZONES.map((z, i) => (
          <div key={z.zone} className={`stratum s${i}`}>
            <span className="st-zone display">{z.zone}</span>
            <span className="st-name mono">{z.name}</span>
            <span className="st-depth mono">{z.depth}</span>
            <span className="st-vram mono">{z.vram}</span>
            <span className="st-g mono">≥ {fmtInt(z.minGflops)} GFLOPS</span>
            <span className="st-w mono">×{z.bonus.toFixed(2)} ink/gflop</span>
          </div>
        ))}
      </div>
      <div className="zones-cta">
        <Link to="/node" className="btn primary lg">
          benchmark my gpu →
        </Link>
        <span className="mono dim">runs in your browser · nothing to install · stop any time</span>
      </div>
    </section>
  )
}

/* ─── earn ───────────────────────────────────────────────── */

const ROLES = [
  { k: 'NEURON', t: 'Lend your GPU', d: 'Run semantic-dedupe jobs over the corpus. The coordinator re-checks random rows of every job. Pass, and INK is minted to you.', to: '/node', cta: 'connect gpu' },
  { k: 'KEEPER', t: 'Grow an arm', d: 'Spawn an agent onto the sector you care about. It crawls in your name today; from epoch 1 its accepted pages earn you INK.', to: '/agents', cta: 'spawn agent' },
  { k: 'READER', t: 'Watch & steer', d: 'Inspect any agent’s reasoning live. Flagging bad sources and ordering crawls arrive in epoch 2.', to: '/live', cta: 'observe' },
  { k: 'BUYER', t: 'License the ink', d: 'The cleaned, deduped crypto corpus and SEPIA’s weights are the product. Revenue flows back to the people who did the work.', to: '/earn', cta: 'economics' },
]

function Earn() {
  return (
    <section className="sec earn">
      <div className="sec-head">
        <span className="sec-i mono">[ 05 ]</span>
        <h2 className="display sec-h">
          Work is
          <br />
          the ticket.
        </h2>
        <p className="sec-k">No buying a slot and praying for volume. INK is earned for verifiable contributions, and the economics are designed to pay from real revenue.</p>
      </div>
      <div className="roles">
        {ROLES.map((r, i) => (
          <Link key={r.k} to={r.to} className="role">
            <span className="role-i num">0{i + 1}</span>
            <span className="role-k mono">{r.k}</span>
            <span className="role-t display">{r.t}</span>
            <span className="role-d">{r.d}</span>
            <span className="role-cta mono">{r.cta} →</span>
          </Link>
        ))}
      </div>
    </section>
  )
}

/* ─── sepia ──────────────────────────────────────────────── */

function SepiaTeaser() {
  const loss = useSampled((s) => s.loss.slice(-160).map((p) => p.loss), 1500)
  const model = useSampled((s) => s.model, 1000)
  const sample = useSampled((s) => s.samples[0] ?? null, 2000)
  return (
    <section className="sec sepia-t">
      <div className="sec-head">
        <span className="sec-i mono">[ 06 ]</span>
        <h2 className="display sec-h">
          It learns
          <br />
          while you watch.
        </h2>
        <p className="sec-k">SEPIA-0 is a tiny language model training live on the coordinator, on nothing but what the arms bring back. It babbles. It is getting better.</p>
      </div>
      <div className="sepia-grid">
        <div className="sepia-card panel">
          <div className="panel-head">
            <span>
              <span className="hot">S</span>&nbsp;&nbsp;<b>loss</b>
            </span>
            <span>step {fmtInt(model.step)}</span>
          </div>
          <div className="sepia-chart">
            <Spark data={loss.length > 1 ? loss : [4.56, 4.56]} w={560} h={150} stroke="var(--fg)" />
            <div className="sepia-loss num">{model.loss ? model.loss.toFixed(3) : '4.564'}</div>
          </div>
          <div className="sepia-meta mono">
            <span>{fmtInt(model.params)} params</span>
            <span>{model.arch}</span>
          </div>
        </div>
        <div className="sepia-card panel">
          <div className="panel-head">
            <span>
              <span className="hot">S</span>&nbsp;&nbsp;<b>latest sample</b>
            </span>
            <span>{sample ? `step ${fmtInt(sample.step)}` : 'warming up'}</span>
          </div>
          <p className="sepia-sample mono">{sample ? sample.text : 'the first sample appears after SEPIA has read 20,000 characters…'}</p>
          <Link to="/sepia" className="btn ghost sepia-link">
            talk to sepia →
          </Link>
        </div>
      </div>
    </section>
  )
}

/* ─── footer ─────────────────────────────────────────────── */

function Footer() {
  return (
    <footer className="foot">
      <div className="foot-links">
        <div>
          <div className="label">network</div>
          <Link to="/live">observatory</Link>
          <Link to="/agents">agents</Link>
          <Link to="/sepia">sepia</Link>
        </div>
        <div>
          <div className="label">contribute</div>
          <Link to="/node">gpu node</Link>
          <Link to="/agents">spawn an agent</Link>
          <Link to="/earn">economics</Link>
        </div>
        <div>
          <div className="label">read</div>
          <Link to="/docs">manual</Link>
          <Link to="/docs/crawler">crawler ethics</Link>
          <Link to="/docs/verification">verification</Link>
        </div>
        <div className="foot-note mono">
          testnet. INK are points for verified work, not a security and not a promise of money. the crawler honors robots.txt and identifies itself as
          LuscaBot.
        </div>
      </div>
      <div className="foot-word display" aria-hidden="true">
        LUSCA
      </div>
    </footer>
  )
}

export default function Landing() {
  useEffect(() => {
    document.title = 'LUSCA — eight arms, one mind'
  }, [])
  return (
    <div className="landing">
      <Hero />
      <Versus />
      <Anatomy />
      <Neurons />
      <Zones />
      <Earn />
      <SepiaTeaser />
      <Footer />
    </div>
  )
}
