import { useEffect, useRef, useState, type ReactNode } from 'react'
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

/* ─── shared section header ──────────────────────────────── */

function SecHead({ i, kicker, title, children }: { i: string; kicker: string; title: ReactNode; children?: ReactNode }) {
  return (
    <div className="sec-head">
      <span className="sec-i mono">[ {i} ]</span>
      <div className="sec-t">
        <div className="sec-kick mono">{kicker}</div>
        <h2 className="display sec-h">{title}</h2>
      </div>
      {children && <p className="sec-k">{children}</p>}
    </div>
  )
}

/* ─── hero ───────────────────────────────────────────────── */

function Telemetry() {
  const s = useSampled((st) => st.stats, 400)
  const m = useSampled((st) => st.model, 600)
  const conn = useSampled((st) => st.conn, 600)
  const rows: [string, number, boolean?][] = [
    ['pages kept', s.pages],
    ['tokens collected', s.tokens, true],
    ['websites', s.domains],
    ['agents working', s.agentsActive],
    ['gpus connected', s.neurons],
  ]
  return (
    <div className="tele">
      <div className="tele-head">
        <span className={`led ${conn === 'live' ? 'on pulse' : 'white pulse'}`} />
        <span>{conn === 'live' ? 'live right now' : conn === 'replay' ? 'replay of a real crawl' : 'telemetry'}</span>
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
        <span className="label">model loss</span>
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
    <div className="ticker" aria-label="Pages the agents just kept">
      <div className="tk-label">
        <span className="led on pulse" /> just kept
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
        <span>lusca · testnet</span>
        <nav className="hero-jump" aria-label="On this page">
          <a href="#how">how it works</a>
          <a href="#start">start earning</a>
          <a href="#tiers">gpu tiers</a>
          <a href="#faq">questions</a>
        </nav>
      </div>

      <div className="hero-copy">
        <h1 className="hero-h display">
          <span className="hh-line">Eight arms.</span>
          <span className="hh-line">
            One <em>mind</em>.
          </span>
        </h1>
        <p className="hero-p">
          LUSCA is a swarm of crawler agents that reads the crypto web and trains a small AI model, in public, on what it keeps. <b>Plug in your GPU</b>{' '}
          to check its work, and earn <b className="hot">INK</b> points for every job the network verifies.
        </p>
        <div className="hero-cta">
          <Link to="/node" className="btn primary lg">
            start earning <span aria-hidden="true">→</span>
          </Link>
          <Link to="/live" className="btn lg">
            watch it live
          </Link>
        </div>
        <div className="hero-chips mono">
          <span>no install</span>
          <span>no account</span>
          <span>stop any time</span>
        </div>
      </div>

      <Telemetry />
      <Ticker />
    </section>
  )
}

/* ─── 01 how it works ────────────────────────────────────── */

function HowItWorks() {
  const s = useSampled((st) => st.stats, 800)
  const m = useSampled((st) => st.model, 800)
  const conn = useSampled((st) => st.conn, 1000)
  const steps = [
    {
      n: '01',
      k: 'read',
      t: 'Agents read the crypto web',
      d: '24 agents visit governance forums, research, developer docs and standards. Each page gets a taste score from 0 to 1. Only crypto-relevant pages are kept.',
      live: `${fmtInt(s.pages)} pages kept · ${fmtInt(s.domains)} websites`,
      to: '/live',
      cta: 'watch them live',
    },
    {
      n: '02',
      k: 'learn',
      t: 'A small AI model learns from it',
      d: 'Every kept page becomes training data for SEPIA, a small AI model that trains in public. You can watch it improve and type to it.',
      live: m.step ? `step ${fmtInt(m.step)} · loss ${m.loss.toFixed(3)}` : 'warming up',
      to: '/sepia',
      cta: 'see the model',
    },
    {
      n: '03',
      k: 'earn',
      t: 'Your GPU checks the work. You earn.',
      d: 'Your graphics card compares new pages against the collection to catch duplicates. The server re-checks your answers. Every verified job earns INK.',
      live: `${fmtInt(s.jobsVerified)} jobs verified · ${fmtCompact(s.inkIssued)} INK issued`,
      to: '/node',
      cta: 'start earning',
    },
  ]
  return (
    <section className="sec how" id="how">
      <SecHead i="01" kicker="how it works" title="Three steps. All live.">
        {conn === 'live'
          ? 'Everything below is the running system. The numbers update as the swarm works.'
          : 'This is a recording of a real crawl. Run LUSCA locally, or connect to a live server, to see it now.'}
      </SecHead>
      <ol className="how-steps">
        {steps.map((st) => (
          <li key={st.n} className="how-step">
            <div className="how-top">
              <span className="how-n display">{st.n}</span>
              <span className="how-k mono">{st.k}</span>
            </div>
            <h3 className="how-t">{st.t}</h3>
            <p className="how-d">{st.d}</p>
            <div className="how-live mono">
              <span className="led on pulse" /> {st.live}
            </div>
            <Link to={st.to} className="how-cta mono">
              {st.cta} →
            </Link>
          </li>
        ))}
      </ol>
      <dl className="terms">
        <div>
          <dt>Agent</dt>
          <dd>an automated reader that visits crypto websites and decides which pages to keep</dd>
        </div>
        <div>
          <dt>Arm</dt>
          <dd>one of 8 topic areas, like governance or security; each agent works one arm</dd>
        </div>
        <div>
          <dt>Taste score</dt>
          <dd>how relevant a page is to crypto, 0 to 1; under 0.35 it is dropped</dd>
        </div>
        <div>
          <dt>Neuron</dt>
          <dd>a GPU connected to LUSCA, yours through a browser tab</dd>
        </div>
        <div>
          <dt>Tier</dt>
          <dd>your GPU's class, EPI to HADAL, set by a 10-second benchmark</dd>
        </div>
        <div>
          <dt>INK</dt>
          <dd>points for work the network has checked; testnet, not money</dd>
        </div>
      </dl>
    </section>
  )
}

/* ─── 02 start earning ───────────────────────────────────── */

function StartEarning() {
  const steps = [
    { t: 'Open Start earning', d: 'One page, in this browser. Nothing to download.' },
    { t: 'Detect your GPU', d: 'Your browser reports which graphics card you have.' },
    { t: 'Run the benchmark', d: '10 seconds of real math sets your tier.' },
    { t: 'Press start', d: 'Your GPU takes jobs. Each verified job adds INK.' },
  ]
  return (
    <section className="sec start" id="start">
      <SecHead i="02" kicker="start earning" title="Earning in 60 seconds.">
        No install, no account and no wallet required. Connect a wallet only if you want INK credited to it.
      </SecHead>
      <div className="start-grid">
        <ol className="start-steps">
          {steps.map((s, i) => (
            <li key={s.t} className="start-step">
              <span className="start-n num">{i + 1}</span>
              <div>
                <div className="start-t">{s.t}</div>
                <div className="start-d">{s.d}</div>
              </div>
            </li>
          ))}
        </ol>
        <div className="start-panel panel">
          <div className="panel-head">
            <span>
              <b>What you need</b>
            </span>
            <span>that's it</span>
          </div>
          <ul className="need">
            <li>
              <span className="need-k mono">browser</span>
              <span>Chrome or Edge 113 or newer</span>
            </li>
            <li>
              <span className="need-k mono">gpu</span>
              <span>any graphics card; laptops work too</span>
            </li>
            <li>
              <span className="need-k mono">time</span>
              <span>runs while the tab is open; pauses when you leave it</span>
            </li>
            <li>
              <span className="need-k mono">wallet</span>
              <span>optional; on testnet LUSCA never asks you to sign anything</span>
            </li>
          </ul>
          <div className="start-cta">
            <Link to="/node" className="btn primary lg">
              start earning →
            </Link>
            <Link to="/earn" className="btn ghost">
              how rewards work
            </Link>
          </div>
        </div>
      </div>
    </section>
  )
}

/* ─── 03 gpu tiers ───────────────────────────────────────── */

const TYPICAL = [
  'older integrated graphics',
  'recent laptops · Apple M1 · GTX 1650',
  'RTX 3060 · RX 6600 · Apple M-Pro',
  'RTX 3070 / 3080 · RTX 4060 Ti',
  'RTX 4070 Super and up · workstation cards',
]

function Tiers() {
  return (
    <section className="sec zones" id="tiers">
      <SecHead i="03" kicker="gpu tiers" title="Find your tier.">
        The benchmark measures how much math your GPU does per second. Deeper tiers get bigger jobs and a bigger INK bonus on every verified job.
      </SecHead>
      <div className="strata">
        <div className="stratum st-head mono">
          <span>tier</span>
          <span>examples (your benchmark decides)</span>
          <span>needs</span>
          <span className="st-w">ink bonus</span>
        </div>
        {ZONES.map((z, i) => (
          <div key={z.zone} className={`stratum s${i}`}>
            <span className="st-zone display">{z.zone}</span>
            <span className="st-ex">{TYPICAL[i]}</span>
            <span className="st-g mono">{z.minGflops ? `≥ ${fmtInt(z.minGflops)} GFLOPS` : 'any GPU'}</span>
            <span className="st-w mono">×{z.bonus.toFixed(2)}</span>
          </div>
        ))}
      </div>
      <div className="zones-cta">
        <Link to="/node" className="btn primary lg">
          find my tier →
        </Link>
        <span className="mono dim">a 10-second test in your browser</span>
      </div>
    </section>
  )
}

/* ─── 04 why it pays more ────────────────────────────────── */

const VERSUS: [string, string, string][] = [
  ['who does the work', 'the team’s servers. you burn about 2 SOL of tokens for a share of fees, then wait.', 'you do, with a browser tab or a GPU. every job is spot-checked.'],
  ['how rewards are split', 'equal shares for every uncapped crawler that reads 25 new pages in a 12-hour round. the team’s scheduler clears that bar, not the owner.', 'by verified work, so extra wallets earn nothing extra.'],
  ['earning limit', 'earning stops at 2× the SOL burned; the crawler keeps working unpaid. the cap was added retroactively on day one.', 'no slot cap. points accrue for every verified job.'],
  ['how many can join', '100 crawlers for sale. sales paused, reopened and paused again on day one.', 'anyone, while there is unchecked work.'],
  ['where the money comes from', '40% of trading fees, nothing else. hourly volume fell about 95% during day one.', 'nothing yet: this is a testnet. planned: trading fees plus paid data products.'],
  ['what you can see', 'a live page camera with each crawler’s reasoning, an open api and on-chain payouts.', 'every decision each agent makes, live. on-chain receipts are planned.'],
  ['your gpu', 'not used.', 'one click in the browser. five tiers, EPI to HADAL.'],
]

function WhyMore() {
  return (
    <section className="sec versus" id="why">
      <SecHead i="04" kicker="how it differs" title="Spiders wait. Octopi hunt.">
        Buy-a-slot crawler projects sell a share of trading fees while their own servers do the crawling. LUSCA credits the work you do yourself, today
        as testnet points.
      </SecHead>
      <div className="vs-table" role="table">
        <div className="vs-row vs-headrow" role="row">
          <span role="columnheader" />
          <span role="columnheader" className="vs-them">
            spider-style projects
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
      <p className="vs-foot mono">
        spider-style figures: public api and on-chain data, 4 oct 2026, 21:00–23:15 utc. rules in these projects change often.
      </p>
      <div className="anatomy-cta">
        <Link to="/earn" className="btn">
          see the numbers →
        </Link>
      </div>
    </section>
  )
}

/* ─── 05 watch an agent decide (live) ────────────────────── */

const STEPS: { st: AgentState; name: string; line: string }[] = [
  { st: 'seek', name: 'Seek', line: 'chooses the most promising link from thousands waiting in line.' },
  { st: 'fetch', name: 'Fetch', line: 'downloads the page politely: robots.txt honored, one request per site at a time.' },
  { st: 'parse', name: 'Parse', line: 'strips menus and ads, keeps the text, collects every link on the page.' },
  { st: 'taste', name: 'Taste', line: 'scores crypto relevance from 0 to 1. under 0.35, the page is dropped.' },
  { st: 'dedupe', name: 'Dedupe', line: 'checks the page is not a copy of something already kept.' },
  { st: 'store', name: 'Store', line: 'adds the page to the dataset and sends it to the model.' },
]

function WatchAgent() {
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
    <section className="sec anatomy" id="watch">
      <SecHead i="05" kicker="watch an agent decide" title="One agent, one page, live.">
        Every agent runs these six steps for every page. Below, one real agent is followed through them. Each line is what it actually reported.
      </SecHead>
      <div className="follow mono" key={visit}>
        <span className="led on pulse" />
        following <b>{a ? `${a.code} ${a.name}` : '…'}</b>
        <span className="dim">{a?.url ? `→ ${a.url.replace(/^https?:\/\//, '').slice(0, 72)}` : ''}</span>
        {failed && <span className="tag" style={{ borderColor: 'var(--err)', color: 'var(--err)' }}>dropped</span>}
        {cur === 'store' && <span className="tag solid">kept</span>}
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

/* ─── 06 the model ───────────────────────────────────────── */

function Model() {
  const loss = useSampled((s) => s.loss.slice(-160).map((p) => p.loss), 1500)
  const model = useSampled((s) => s.model, 1000)
  const sample = useSampled((s) => s.samples[0] ?? null, 2000)
  return (
    <section className="sec sepia-t" id="model">
      <SecHead i="06" kicker="the model" title="It learns while you watch.">
        SEPIA is a small AI model trained only on pages the agents keep. Lower loss means better predictions. It is tiny, it babbles, and it improves every
        minute.
      </SecHead>
      <div className="sepia-grid">
        <div className="sepia-card panel">
          <div className="panel-head">
            <span>
              <b>training loss</b>
            </span>
            <span>step {fmtInt(model.step)}</span>
          </div>
          <div className="sepia-chart">
            <Spark data={loss.length > 1 ? loss : [4.56, 4.56]} w={560} h={150} stroke="var(--fg)" />
            <div className="sepia-loss num">{model.loss ? model.loss.toFixed(3) : '4.564'}</div>
          </div>
          <div className="sepia-meta mono">
            <span>{fmtInt(model.params)} parameters</span>
            <span>started at 4.564 (random guessing)</span>
          </div>
        </div>
        <div className="sepia-card panel">
          <div className="panel-head">
            <span>
              <b>latest sample</b>
            </span>
            <span>{sample ? `step ${fmtInt(sample.step)}` : 'warming up'}</span>
          </div>
          <p className="sepia-sample mono">{sample ? sample.text : 'the first sample appears after SEPIA has read 20,000 characters…'}</p>
          <Link to="/sepia" className="btn ghost sepia-link">
            try the model →
          </Link>
        </div>
      </div>
    </section>
  )
}

/* ─── 07 why an octopus ──────────────────────────────────── */

function WhyOctopus() {
  return (
    <section className="paper" id="octopus">
      <div className="paper-inner">
        <div className="paper-i mono">[ 07 ] · why an octopus · ~500,000,000 neurons</div>
        <div className="paper-big display">⅔</div>
        <div className="paper-copy">
          <h2 className="display">of an octopus's neurons live in its arms.</h2>
          <p>
            Each arm tastes, decides and grabs on its own; the brain only sets direction. LUSCA works the same way. Each agent picks its next link and
            judges every page by itself. The center only coordinates, keeps the dataset and trains the model. The swarm widens with every agent that joins,
            and every GPU checks more of its work.
          </p>
          <div className="paper-facts">
            <div>
              <span className="mono">8</span>
              <span>arms, one per area of the crypto web</span>
            </div>
            <div>
              <span className="mono">24+</span>
              <span>agents, and anyone can add more</span>
            </div>
            <div>
              <span className="mono">1</span>
              <span>model, trained on everything they keep</span>
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}

/* ─── 08 questions ───────────────────────────────────────── */

const FAQ: [string, ReactNode][] = [
  ['Is it free?', 'Yes. There is nothing to buy: no token, no slot, no subscription. LUSCA is on testnet.'],
  [
    'What is INK worth?',
    <>
      INK are points that record verified work. On testnet they are not money and not a token. The planned mainnet pays contributors from real revenue
      in proportion to INK. <Link to="/earn">How rewards work →</Link>
    </>,
  ],
  ['Is my wallet safe?', 'On testnet, LUSCA only reads your public address to credit INK to it. It never asks you to sign a message or a transaction. A wallet is optional.'],
  ['Will it slow down my computer?', 'It uses your GPU only while the Start earning tab is open and visible, and pauses as soon as you switch away. You can stop it any time.'],
  [
    'Which GPUs work?',
    'Any GPU in Chrome or Edge 113+, including laptop graphics. Faster cards land in deeper tiers and earn a bigger bonus. No WebGPU? A slower CPU mode still works.',
  ],
  [
    'Is the crawling polite?',
    <>
      Agents obey robots.txt and AI-training opt-outs (TDMRep headers, noai tags and robots rules aimed at AI crawlers), identify themselves as LuscaBot,
      and wait at least 2 seconds between requests to the same site. Any site can opt out. <Link to="/docs/ethics">Crawler ethics →</Link>
    </>,
  ],
]

function Questions() {
  return (
    <section className="sec faq" id="faq">
      <SecHead i="08" kicker="questions" title="Short answers." />
      <dl className="faq-grid">
        {FAQ.map(([q, a]) => (
          <div key={q} className="faq-item">
            <dt>{q}</dt>
            <dd>{a}</dd>
          </div>
        ))}
      </dl>
      <div className="faq-cta">
        <Link to="/node" className="btn primary lg">
          start earning →
        </Link>
        <Link to="/docs" className="btn ghost">
          read the docs
        </Link>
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
          <div className="label">start</div>
          <Link to="/node">start earning</Link>
          <Link to="/earn">rewards</Link>
          <Link to="/agents">add an agent</Link>
        </div>
        <div>
          <div className="label">watch</div>
          <Link to="/live">live view</Link>
          <Link to="/agents">all agents</Link>
          <Link to="/sepia">the model</Link>
        </div>
        <div>
          <div className="label">learn</div>
          <Link to="/docs">docs</Link>
          <Link to="/docs/ethics">crawler ethics</Link>
          <Link to="/docs/neurons">how jobs are verified</Link>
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
      <HowItWorks />
      <StartEarning />
      <Tiers />
      <WhyMore />
      <WatchAgent />
      <Model />
      <WhyOctopus />
      <Questions />
      <Footer />
    </div>
  )
}
