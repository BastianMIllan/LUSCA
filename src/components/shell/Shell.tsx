import { useEffect, useState } from 'react'
import { NavLink, Link, Outlet, useLocation } from 'react-router-dom'
import { Logo } from './Logo'
import { Boot } from './Boot'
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
      <span className="sb-seg">8 arms</span>
      <span className="sb-seg">
        <b>{fmtInt(stats.pages)}</b> pages
      </span>
      <span className="sb-seg hide-sm">
        <b>{fmtCompact(stats.tokens)}</b> tok
      </span>
      <span className="sb-seg hide-sm">
        <b>{fmtInt(stats.domains)}</b> hosts
      </span>
      <span className="sb-seg hide-md">
        sepia <b>step {fmtInt(model.step)}</b> loss <b>{model.loss ? model.loss.toFixed(3) : '—'}</b>
      </span>
      <span className="sb-seg hide-md">
        <b>{stats.neurons}</b> neurons · {fmtGflops(stats.gflops)}
      </span>
      <span className="sb-fill" />
      <button className={`sb-seg sb-btn ${sonar.on ? 'on' : ''}`} onClick={sonar.toggle} aria-pressed={sonar.on} title="Sonar: hear pages being swallowed">
        sonar {sonar.on ? 'on' : 'off'}
      </button>
      <span className="sb-seg hide-sm">{fmtCompact(stats.pagesPerMin, 0)} pg/min</span>
      <span className="sb-seg">{fmtClock(now)} UTC</span>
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
        <Outlet />
      </main>
      <StatusBar />
      <div className="grain" aria-hidden="true" />
      <Boot />
    </div>
  )
}
