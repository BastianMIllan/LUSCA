import { useEffect, useState } from 'react'
import { NavLink, Link, Outlet, useLocation } from 'react-router-dom'
import { Logo } from './Logo'
import { Boot } from './Boot'
import { ErrorBoundary } from '@/components/ErrorBoundary'
import { useLive } from '@/lib/store'
import { useWallet, shortAddr } from '@/lib/wallet'
import { useSonar } from '@/lib/sonar'
import { fmtCompact, fmtClock, fmtGflops, fmtInt } from '@/lib/format'
import './shell.css'

export const NAV = [
  { to: '/live', label: 'Live', n: '01' },
  { to: '/node', label: 'Start earning', n: '02' },
  { to: '/earn', label: 'Rewards', n: '03' },
  { to: '/agents', label: 'Agents', n: '04' },
  { to: '/sepia', label: 'Model', n: '05' },
  { to: '/docs', label: 'Docs', n: '06' },
]

/** Testnet legal pages: status bar (desktop/tablet) and the menu drawer (mobile). */
export const LEGAL = [
  { to: '/privacy', label: 'Privacy', n: 'L1' },
  { to: '/terms', label: 'Terms', n: 'L2' },
]

function ConnBadge() {
  const conn = useLive((s) => s.conn)
  const label = conn === 'live' ? 'LIVE' : conn === 'replay' ? 'REPLAY' : conn === 'connecting' ? 'LINKING' : 'SIM'
  return (
    <span className={`conn conn-${conn}`} title={conn === 'replay' ? 'No server reachable — replaying a recorded real crawl session' : conn === 'offline' ? 'No server and no recording — synthetic demo feed' : undefined}>
      <span className={`led ${conn === 'live' ? 'on pulse' : conn === 'replay' ? 'white pulse' : ''}`} />
      {label}
    </span>
  )
}

function TopBar() {
  const [open, setOpen] = useState(false)
  const loc = useLocation()
  const pages = useLive((s) => s.stats.pages)
  const { address, connect, connecting, disconnect } = useWallet()
  const sonar = useSonar()
  useEffect(() => setOpen(false), [loc.pathname])

  return (
    <header className="topbar">
      <Link to="/" className="brand" aria-label="LUSCA home">
        <Logo size={22} live />
        <span className="wordmark">LUSCA</span>
        <span className="tag brand-tag">TESTNET 0.1</span>
      </Link>

      <nav className={`nav ${open ? 'open' : ''}`} aria-label="Primary">
        {NAV.map((n) => (
          <NavLink key={n.to} to={n.to} className={({ isActive }) => `nav-item ${isActive ? 'active' : ''}`}>
            <span className="nav-n">{n.n}</span>
            {n.label}
          </NavLink>
        ))}
        <div className="nav-extra">
          <button className="nav-item" onClick={() => void (address ? disconnect() : connect())}>
            <span className="nav-n">W</span>
            {address ? `wallet ${shortAddr(address)} · disconnect` : connecting ? 'linking wallet…' : 'connect wallet'}
          </button>
          <button className="nav-item" onClick={sonar.toggle} aria-pressed={sonar.on}>
            <span className="nav-n">S</span>
            sonar {sonar.on ? 'on' : 'off'}
          </button>
          <div className="nav-legal">
            {LEGAL.map((l) => (
              <NavLink key={l.to} to={l.to} className={({ isActive }) => `nav-item ${isActive ? 'active' : ''}`}>
                <span className="nav-n">{l.n}</span>
                {l.label}
              </NavLink>
            ))}
          </div>
        </div>
      </nav>

      <div className="bar-right">
        <ConnBadge />
        <span className="bar-stat num">
          {fmtInt(pages)} <span className="dim">PAGES</span>
        </span>
        <button className="btn ghost bar-wallet" onClick={() => void connect()} disabled={connecting}>
          {address ? shortAddr(address) : connecting ? 'LINKING…' : 'WALLET'}
        </button>
        <Link to="/node" className="btn primary bar-cta">
          START EARNING
        </Link>
        <button className="burger" aria-label="Menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          <span />
          <span />
        </button>
      </div>
    </header>
  )
}

function StatusBar() {
  const stats = useLive((s) => s.stats)
  const model = useLive((s) => s.model)
  const conn = useLive((s) => s.conn)
  const sonar = useSonar()
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [])
  return (
    <footer className="statusbar mono">
      <span className="sb-seg sb-brand">
        <span className={`led ${conn === 'live' ? 'on' : 'white'}`} /> lusca
      </span>
      <span className="sb-seg">
        <b>{stats.agentsActive}</b>/{stats.agentsTotal} agents
      </span>
      {/* widest-first drop order keeps the legal links and the clock on screen:
          hide-lg ≤1300 · hide-md ≤1100 · hide-tab ≤720 · hide-sm ≤600 · hide-xs ≤400 */}
      <span className="sb-seg hide-lg">8 arms</span>
      <span className="sb-seg">
        <b>{fmtInt(stats.pages)}</b> pages
      </span>
      <span className="sb-seg hide-sm hide-tab">
        <b>{fmtCompact(stats.tokens)}</b> tok
      </span>
      <span className="sb-seg hide-sm hide-lg">
        <b>{fmtInt(stats.domains)}</b> hosts
      </span>
      <span className="sb-seg hide-md">
        sepia <b>step {fmtInt(model.step)}</b> loss <b>{model.loss ? model.loss.toFixed(3) : '—'}</b>
      </span>
      <span className="sb-seg hide-md">
        <b>{stats.neurons}</b> neurons · {fmtGflops(stats.gflops)}
      </span>
      <span className="sb-fill" />
      <button className={`sb-seg sb-btn hide-tab ${sonar.on ? 'on' : ''}`} onClick={sonar.toggle} aria-pressed={sonar.on} title="Sonar: hear pages being swallowed">
        sonar {sonar.on ? 'on' : 'off'}
      </button>
      <span className="sb-seg hide-sm hide-lg">{fmtCompact(stats.pagesPerMin, 0)} pg/min</span>
      <nav className="sb-legal hide-sm" aria-label="Legal">
        {LEGAL.map((l) => (
          <NavLink key={l.to} to={l.to} className={({ isActive }) => `sb-seg sb-link ${isActive ? 'on' : ''}`}>
            {l.label.toLowerCase()}
          </NavLink>
        ))}
      </nav>
      <span className="sb-seg">
        {fmtClock(now)}
        <span className="hide-xs">UTC</span>
      </span>
    </footer>
  )
}

export function Shell() {
  const loc = useLocation()
  useEffect(() => {
    window.scrollTo(0, 0)
  }, [loc.pathname])
  return (
    <div className="shell">
      <TopBar />
      <main className="shell-main">
        {/* reset on navigation so a crashed view never blocks the rest of the site */}
        <ErrorBoundary variant="page" resetKey={loc.pathname}>
          <Outlet />
        </ErrorBoundary>
      </main>
      <StatusBar />
      <div className="grain" aria-hidden="true" />
      <Boot />
    </div>
  )
}
