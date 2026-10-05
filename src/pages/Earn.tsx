import { useEffect, useMemo, useState, type MouseEvent } from 'react'
import { Link } from 'react-router-dom'
import { ZONES } from '@shared/protocol'
import { useSampled } from '@/lib/hooks'
import { fmtAgo, fmtCompact, fmtGflops, fmtInt } from '@/lib/format'
import { shortAddr } from '@/lib/wallet'
import { Kicker, NextStep, OnThisPage, Terms } from '@/components/docs/pagekit'
import '@/components/obs/parts.css'
import './earn.css'

/* ─── model ──────────────────────────────────────────────── */

// LUSCA treasury split (mainnet proposal). Testnet INK is points only.
const SPLIT = [
  { k: 'contributors', pct: 55, d: 'paid every epoch, pro-rata to verified INK' },
  { k: 'compute', pct: 20, d: 'trains SEPIA-1+, pays the coordinator' },
  { k: 'buyback & burn', pct: 15, d: 'market buys, burned on-chain' },
  { k: 'ops', pct: 10, d: 'infra, audits, legal' },
]

const SOURCES = [
  { k: 'trading fees', d: 'creator fees on the token' },
  { k: 'dataset licenses', d: 'clean, deduped, license-tagged crypto corpus' },
  { k: 'inference api', d: 'SEPIA-1+ served by neurons, paid per token' },
  { k: 'priority crawls', d: 'projects pay to be crawled first — never to pass taste' },
  { k: 'compute resale', d: 'idle neuron capacity for embedding jobs' },
]

// The spider model, as published on crawlnet.network/spawn (observed 2026-10-04)
const SPIDER = { share: 0.4, costUsd: 261, cap: 2, maxSlots: 100 }

function Flow() {
  // left: sources, center: treasury, right: splits — a brutalist sankey
  const W = 1000
  const H = 360
  const lx = 210
  const cx = 500
  const rx = 790
  const sy = (i: number) => 40 + i * 70
  const ry = (i: number) => 40 + i * 93
  return (
    <svg className="flow" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Revenue flows from five sources into the treasury and out to four destinations">
      <defs>
        <pattern id="hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <line x1="0" y1="0" x2="0" y2="6" stroke="var(--hot)" strokeWidth="1" opacity="0.5" />
        </pattern>
      </defs>
      {SOURCES.map((s, i) => (
        <g key={s.k}>
          <path d={`M ${lx} ${sy(i)} C ${lx + 140} ${sy(i)}, ${cx - 140} ${H / 2}, ${cx - 40} ${H / 2}`} className={`fl ${i === 0 ? 'fl-weak' : ''}`} />
          <rect x={lx - 8} y={sy(i) - 4} width="8" height="8" className="fl-node" />
          <text x={lx - 18} y={sy(i) + 4} textAnchor="end" className="fl-t">
            {s.k}
          </text>
        </g>
      ))}
      <rect x={cx - 40} y={H / 2 - 60} width="80" height="120" fill="url(#hatch)" stroke="var(--hot)" />
      <text x={cx} y={H / 2 - 72} textAnchor="middle" className="fl-t fl-hot">
        treasury
      </text>
      {SPLIT.map((s, i) => (
        <g key={s.k}>
          <path
            d={`M ${cx + 40} ${H / 2 - 45 + i * 30} C ${cx + 160} ${H / 2 - 45 + i * 30}, ${rx - 160} ${ry(i)}, ${rx} ${ry(i)}`}
            className={`fl fl-out ${i === 0 ? 'fl-main' : ''}`}
            style={{ strokeWidth: Math.max(1, s.pct / 4) }}
          />
          <rect x={rx} y={ry(i) - 4} width="8" height="8" className={`fl-node ${i === 0 ? 'fl-node-hot' : ''}`} />
          <text x={rx + 18} y={ry(i) + 4} className={`fl-t ${i === 0 ? 'fl-hot' : ''}`}>
            {s.pct}% {s.k}
          </text>
        </g>
      ))}
    </svg>
  )
}

function Slider({ label, value, min, max, step, onChange, fmt }: { label: string; value: number; min: number; max: number; step: number; onChange: (v: number) => void; fmt: (v: number) => string }) {
  const pct = ((value - min) / (max - min)) * 100
  return (
    <label className="sl">
      <span className="sl-top">
        <span className="label">{label}</span>
        <span className="sl-v num">{fmt(value)}</span>
      </span>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} style={{ ['--p' as string]: `${pct}%` }} />
    </label>
  )
}

function Calculator() {
  const [volume, setVolume] = useState(5_000_000)
  const [feeBps, setFeeBps] = useState(95)
  const [other, setOther] = useState(2_000)
  const [people, setPeople] = useState(100)
  const [zone, setZone] = useState(2)
  const [kwh, setKwh] = useState(0.15)

  const r = useMemo(() => {
    const fees = volume * (feeBps / 10_000)
    // spider: 40% of fees, equal split across min(people, slots) crawlers, capped at 2× cost
    const crawlers = Math.min(people, SPIDER.maxSlots)
    const spiderDaily = (fees * SPIDER.share) / Math.max(1, crawlers)
    const spiderLifetime = SPIDER.costUsd * SPIDER.cap
    const spiderDays = spiderDaily > 0 ? spiderLifetime / spiderDaily : Infinity
    const spiderNet = spiderLifetime - SPIDER.costUsd
    // lusca: 55% of (fees + other revenue), split by verified INK. INK/sec ∝ your throughput × zone bonus;
    // the network is assumed to average a BATHY-class neuron (~2.7 TFLOPS effective, bonus 1.3).
    const TYP_GFLOPS = [200, 900, 2700, 6500, 14000]
    const avg = TYP_GFLOPS[2] * ZONES[2].bonus
    const yourShare = (TYP_GFLOPS[zone] * ZONES[zone].bonus) / (avg * Math.max(1, people))
    const luscaDaily = 0.55 * (fees + other) * Math.min(1, yourShare)
    const watts = [60, 150, 220, 350, 600][zone]
    const power = (watts / 1000) * 24 * kwh
    return { fees, spiderDaily, spiderDays, spiderNet, luscaDaily, power, luscaNet: luscaDaily - power, crawlers }
  }, [volume, feeBps, other, people, zone, kwh])

  const usd = (v: number) => (Math.abs(v) >= 1000 ? `$${fmtCompact(v, 1)}` : `$${v.toFixed(2)}`)
  const better = r.luscaNet / Math.max(0.01, r.spiderDaily)

  return (
    <div className="calc">
      <div className="calc-in panel">
        <div className="panel-head">
          <span>
            <span className="hot">C</span>&nbsp;&nbsp;<b>Inputs</b>
          </span>
          <span>same market, two models</span>
        </div>
        <div className="calc-sliders">
          <Slider label="daily trading volume" value={volume} min={100_000} max={40_000_000} step={100_000} onChange={setVolume} fmt={(v) => `$${fmtCompact(v, 1)}`} />
          <Slider label="creator fee rate" value={feeBps} min={5} max={125} step={5} onChange={setFeeBps} fmt={(v) => `${(v / 100).toFixed(2)}%`} />
          <Slider label="non-trading revenue / day" value={other} min={0} max={50_000} step={500} onChange={setOther} fmt={(v) => `$${fmtCompact(v, 1)}`} />
          <Slider label="participants" value={people} min={10} max={5000} step={10} onChange={setPeople} fmt={(v) => fmtInt(v)} />
          <div className="sl">
            <span className="sl-top">
              <span className="label">your gpu tier</span>
              <span className="sl-v num">
                {ZONES[zone].zone} · ×{ZONES[zone].bonus.toFixed(2)} ink
              </span>
            </span>
            <div className="zone-pick" role="radiogroup" aria-label="GPU tier">
              {ZONES.map((z, i) => (
                <button key={z.zone} role="radio" aria-checked={zone === i} className={zone === i ? 'on' : ''} onClick={() => setZone(i)}>
                  {z.zone}
                </button>
              ))}
            </div>
          </div>
          <Slider label="electricity $/kWh" value={kwh} min={0.03} max={0.45} step={0.01} onChange={setKwh} fmt={(v) => `$${v.toFixed(2)}`} />
        </div>
      </div>

      <div className="calc-out">
        <div className="co co-them">
          <div className="co-h">
            <span className="label">the spider model</span>
            <span className="tag">buy a slot</span>
          </div>
          <div className="co-big num">{usd(r.spiderDaily)}</div>
          <div className="co-sub mono">per crawler / day</div>
          <div className="kv">
            <span>capital burned</span>
            <span>${SPIDER.costUsd} per slot</span>
          </div>
          <div className="kv">
            <span>slots</span>
            <span>
              {r.crawlers} / {SPIDER.maxSlots}
              {people > SPIDER.maxSlots ? ' · sold out' : ''}
            </span>
          </div>
          <div className="kv">
            <span>ceiling</span>
            <span>2× → dies after {Number.isFinite(r.spiderDays) ? `${r.spiderDays.toFixed(1)} days` : '—'}</span>
          </div>
          <div className="kv">
            <span>best-case net</span>
            <span>+${r.spiderNet} per slot, then re-buy</span>
          </div>
        </div>
        <div className="co co-us">
          <div className="co-h">
            <span className="label">lusca</span>
            <span className="tag hot">do work</span>
          </div>
          <div className="co-big num hot">{usd(r.luscaNet)}</div>
          <div className="co-sub mono">per contributor / day, after power</div>
          <div className="kv">
            <span>capital burned</span>
            <span>$0 · you already own the gpu</span>
          </div>
          <div className="kv">
            <span>gross / power</span>
            <span>
              {usd(r.luscaDaily)} / −{usd(r.power)}
            </span>
          </div>
          <div className="kv">
            <span>ceiling</span>
            <span>none · paid while you work</span>
          </div>
          <div className="kv">
            <span>vs spider</span>
            <span className={better >= 1 ? 'hot' : ''}>{Number.isFinite(better) ? `${better.toFixed(1)}×` : '—'} per day</span>
          </div>
        </div>
        <p className="calc-note mono">
          model, not a promise. assumes a typical GPU for your tier in a network averaging BATHY-tier neurons (INK ∝ throughput × tier bonus); spider figures use the published rules (40% of creator fees, equal split, 100 slots, 2× cap, ~$261 burn). INK has no monetary value on testnet.
        </p>
      </div>
    </div>
  )
}

/* ─── page ───────────────────────────────────────────────── */

export default function Earn() {
  useEffect(() => {
    document.title = 'Rewards — LUSCA'
  }, [])
  const neurons = useSampled((s) => s.neurons.slice().sort((a, b) => b.ink - a.ink), 1000)
  const ink = useSampled((s) => s.ink.slice(0, 14), 500)
  const stats = useSampled((s) => s.stats, 1000)
  const conn = useSampled((s) => s.conn, 1000)

  const toEstimate = (e: MouseEvent<HTMLAnchorElement>) => {
    const el = document.getElementById('ep-estimate')
    if (!el) return
    e.preventDefault()
    el.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' })
  }

  return (
    <div className="earn-page">
      <header className="ep-hero">
        <Kicker n="03" name="Rewards" className="ep-i" />
        <div className="ep-hl">
          <h1 className="display ep-h">
            Work is
            <br />
            the ticket.
          </h1>
          <p className="ep-lede">How INK is earned, where the money comes from, and what you could make.</p>
          <div className="ep-cta">
            <Link to="/node" className="btn primary lg">
              Start earning <span aria-hidden="true">→</span>
            </Link>
            <a href="#ep-estimate" className="btn lg" onClick={toEstimate}>
              Estimate your earnings <span aria-hidden="true">↓</span>
            </a>
          </div>
        </div>
        <div className="ep-cmp">
          <div className="ep-c">
            <div className="label">of every $1 of fees, paid to contributors</div>
            <div className="ep-bars">
              <div className="ep-bar">
                <span className="ep-bar-l mono">spider</span>
                <span className="ep-bar-t">
                  <i style={{ width: '40%' }} />
                </span>
                <span className="ep-bar-v num">$0.40</span>
              </div>
              <div className="ep-bar us">
                <span className="ep-bar-l mono">lusca</span>
                <span className="ep-bar-t">
                  <i style={{ width: '55%' }} />
                </span>
                <span className="ep-bar-v num">$0.55</span>
              </div>
            </div>
            <p className="ep-p">
              <b>Spider</b> is the buy-a-slot model: pay ~${SPIDER.costUsd} for a crawler slot, share 40% of trading fees, stop at 2×. LUSCA pays 55% — and fees
              are only one of five revenue sources.
            </p>
          </div>
        </div>
        <OnThisPage
          className="ep-otp"
          links={[
            { id: 'ep-how', label: 'How you earn' },
            { id: 'ep-money', label: 'Where the money comes from' },
            { id: 'ep-estimate', label: 'Estimate your earnings' },
            { id: 'ep-board', label: 'Who’s earning now' },
          ]}
        />
      </header>

      <Terms keys={['ink', 'neuron', 'tier']} />

      <section id="ep-how" className="ep-sec pk-anchor" aria-labelledby="ep-how-h">
        <div className="ep-sh">
          <h2 id="ep-how-h" className="display">
            How you earn
          </h2>
          <p>One way to earn is live today: run a GPU. Two more are planned. Every rule pays only for work the network has checked.</p>
        </div>
        <div className="rules">
          <div className="rule rule-live">
            <span className="rule-k">
              <b>Run a GPU</b>
              <span className="mono">neuron</span>
            </span>
            <span className="rule-f mono">INK = GFLOP checked × 10 × (1 + 0.15 × tier)</span>
            <span className="rule-d">
              Your GPU checks crawled pages for near-duplicates. The server re-does a few random rows of every answer: a match earns INK, a mismatch earns
              zero, and three mismatches drop the GPU. Tier runs from 0 (EPI) to 4 (HADAL).
            </span>
            <span className="rule-s">
              <span className="tag rule-live-tag">live now</span>
              <Link to="/node" className="rule-go mono">
                start →
              </Link>
            </span>
          </div>
          <div className="rule rule-plan">
            <span className="rule-k">
              <b>Add an agent</b>
              <span className="mono">keeper</span>
            </span>
            <span className="rule-f mono">INK = Σ taste score × log₁₀(tokens) per kept page</span>
            <span className="rule-d">
              Spawning an agent on the <Link to="/agents">Agents</Link> page is free and works today. From epoch 1, every page it gets into the dataset will
              earn INK for your address.
            </span>
            <span className="rule-s">
              <span className="tag">planned · epoch 1</span>
            </span>
          </div>
          <div className="rule rule-plan">
            <span className="rule-k">
              <b>Flag bad pages</b>
              <span className="mono">reader</span>
            </span>
            <span className="rule-f mono">INK = confirmed flags × severity</span>
            <span className="rule-d">
              Flag junk sources, licence problems or wrong taste scores. Flags confirmed by independent reviewers will earn INK; wrong flags will cost
              reputation.
            </span>
            <span className="rule-s">
              <span className="tag">planned · epoch 2</span>
            </span>
          </div>
        </div>

        <div className="paid">
          <h3 className="label paid-h">How rewards are paid</h3>
          <ol className="paid-l">
            <li>
              <span className="num hot">1</span>
              <p>
                <b>Do checked work.</b> Every job that passes the check adds INK to your balance. On testnet that balance is points only.
              </p>
            </li>
            <li>
              <span className="num hot">2</span>
              <p>
                <b>Split by INK each epoch.</b> An epoch is a fixed payout period. The contributor pool (55% of revenue) is divided by the INK each person earned in
                it — ten wallets on one GPU earn exactly what one wallet would.
              </p>
            </li>
            <li>
              <span className="num hot">3</span>
              <p>
                <b>No cap, no slots.</b> Nothing sells out or expires: you earn while you contribute and stop when you stop. Payouts are the proposed mainnet design
                — see the fine print.
              </p>
            </li>
          </ol>
        </div>
      </section>

      <section id="ep-money" className="ep-sec pk-anchor" aria-labelledby="ep-money-h">
        <div className="ep-sh">
          <h2 id="ep-money-h" className="display">
            Where the money comes from
          </h2>
          <p>Five revenue sources fill one treasury. Contributors get the biggest cut — 55%, split by INK — paid from revenue, not from printing tokens.</p>
        </div>
        <div className="panel ep-flow">
          <Flow />
          <div className="ep-legend">
            {SOURCES.map((s) => (
              <div key={s.k}>
                <b>{s.k}</b>
                <span>{s.d}</span>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section id="ep-estimate" className="ep-sec pk-anchor" aria-labelledby="ep-estimate-h">
        <div className="ep-sh">
          <h2 id="ep-estimate-h" className="display">
            Estimate your earnings
          </h2>
          <p>Move the sliders. Same market, two models: LUSCA versus the buy-a-slot spider model. An estimate, not a promise.</p>
        </div>
        <Calculator />
      </section>

      <section id="ep-board" className="ep-sec pk-anchor" aria-labelledby="ep-board-h">
        <div className="ep-sh">
          <h2 id="ep-board-h" className="display">
            Who’s earning now
          </h2>
          <p>
            {conn === 'live' ? 'Live from the coordinator.' : 'Connect to a live server to see GPUs and INK.'} {fmtInt(stats.jobsVerified)} jobs checked ·{' '}
            {fmtCompact(stats.inkIssued)} INK earned so far.
          </p>
        </div>
        <div className="board">
          <div className="panel">
            <div className="panel-head">
              <span>
                <span className="hot">L</span>&nbsp;&nbsp;<b>Leaderboard</b>
              </span>
              <span>by INK</span>
            </div>
            <div className="lb">
              <div className="lb-row lb-head mono">
                <span>#</span>
                <span>neuron</span>
                <span>tier</span>
                <span>gflops</span>
                <span>checked</span>
                <span>ink</span>
              </div>
              {neurons.slice(0, 12).map((n, i) => (
                <div key={n.id} className="lb-row mono">
                  <span className="dimmer">{String(i + 1).padStart(2, '0')}</span>
                  <span className="lb-name">{n.wallet ? shortAddr(n.wallet) : n.label}</span>
                  <span className={n.zone === 'HADAL' || n.zone === 'ABYSSO' ? 'hot' : ''}>{n.zone}</span>
                  <span>{fmtGflops(n.gflops)}</span>
                  <span>{fmtInt(n.verified)}</span>
                  <span className="lb-ink">{n.ink.toFixed(2)}</span>
                </div>
              ))}
              {!neurons.length && (
                <div className="lb-empty">
                  <span className="label">no GPUs connected yet</span>
                  <Link to="/node" className="btn primary">
                    be the first <span aria-hidden="true">→</span>
                  </Link>
                </div>
              )}
            </div>
          </div>
          <div className="panel">
            <div className="panel-head">
              <span>
                <span className="hot">I</span>&nbsp;&nbsp;<b>INK earned</b>
              </span>
              <span>newest first</span>
            </div>
            <ol className="inkfeed">
              {ink.map((e) => (
                <li key={e.jobId} className={e.verified ? '' : 'bad'}>
                  <span className="mono dimmer">{fmtAgo(e.ts)}</span>
                  <span className="mono">{e.verified ? `+${e.ink.toFixed(2)}` : '0.00'}</span>
                  <span className="if-r">{e.reason}</span>
                </li>
              ))}
              {!ink.length && <li className="label if-empty">waiting for the first checked job…</li>}
            </ol>
          </div>
        </div>
      </section>

      <NextStep secondary={{ to: '/docs/neurons', label: 'How checking works' }} />

      <section className="ep-fine" aria-label="Fine print">
        <div className="mono">
          <b>fine print.</b> LUSCA is a testnet. INK are points that record checked contributions; they are not a token, not a security, and carry no promise of
          payment. The treasury split, revenue sources and epoch payouts above describe the proposed mainnet design and will be finalised with counsel. Nothing
          here is financial advice.
        </div>
      </section>
    </div>
  )
}
