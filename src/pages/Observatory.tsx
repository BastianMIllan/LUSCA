import { useEffect, useRef, useState } from 'react'
import { Creature } from '@/components/creature/Creature'
import { Roster } from '@/components/obs/Roster'
import { Inspector } from '@/components/obs/Inspector'
import { Pipeline } from '@/components/obs/Pipeline'
import { Tape } from '@/components/obs/Tape'
import { Stat } from '@/components/obs/parts'
import { bus } from '@/lib/bus'
import { useSampled } from '@/lib/hooks'
import { useLive } from '@/lib/store'
import '@/components/obs/parts.css'
import './observatory.css'

export default function Observatory() {
  const [pinned, setPinned] = useState<number | null>(null)
  const [auto, setAuto] = useState<number | null>(null)
  const lastSwitch = useRef(-Infinity)
  const stats = useSampled((s) => s.stats, 400)
  const conn = useSampled((s) => s.conn, 500)

  // auto-follow: jump to an agent that just started tasting a page (at most every 7s)
  useEffect(() => {
    const pickInitial = () => {
      const a = useLive.getState().agents.find((x) => x.state === 'fetch' || x.state === 'taste')
      if (a) setAuto(a.id)
    }
    pickInitial()
    return bus.on('agent', (m) => {
      const now = performance.now()
      if ((m.agent.state === 'taste' || m.agent.state === 'fetch') && now - lastSwitch.current > 7000) {
        lastSwitch.current = now
        setAuto(m.agent.id)
      }
    })
  }, [])

  useEffect(() => {
    document.title = 'Observatory — LUSCA'
  }, [])

  const shown = pinned ?? auto
  const accept = stats.pages + stats.rejected > 0 ? (stats.pages / (stats.pages + stats.rejected)) * 100 : 0

  return (
    <div className="obs">
      <header className="obs-head">
        <div className="obs-title">
          <h1 className="display">Observatory</h1>
          <p className="mono">
            {conn === 'live' ? 'live' : conn === 'replay' ? 'replay of a real recorded crawl' : conn === 'offline' ? 'synthetic demo feed' : 'linking'} · {stats.agentsTotal} agents on 8 arms reading the crypto web
          </p>
        </div>
        <div className="obs-stats">
          <Stat label="pages kept" value={stats.pages} hot />
          <Stat label="tokens" value={stats.tokens} compact />
          <Stat label="hosts" value={stats.domains} />
          <Stat label="frontier" value={stats.frontier} compact />
          <Stat label="pages / min" value={stats.pagesPerMin} />
          <Stat label="accept rate" value={accept} suffix="%" />
        </div>
      </header>

      <aside className="obs-roster panel">
        <div className="panel-head">
          <span>
            <span className="hot">A</span>&nbsp;&nbsp;<b>Arms</b>
          </span>
          <span>
            {stats.agentsActive}/{stats.agentsTotal} active
          </span>
        </div>
        <Roster selected={shown} onSelect={setPinned} />
      </aside>

      <section className="obs-stage brackets">
        <Creature variant="observatory" interactive labels selected={shown} onSelect={(id) => id !== null && setPinned(id)} />
        <div className="hud hud-tl mono">
          <span className={`led ${conn === 'live' ? 'on pulse' : 'white pulse'}`} />
          {conn === 'live' ? 'LIVE' : conn === 'replay' ? 'REPLAY' : conn === 'offline' ? 'SIM' : 'LINK'} · LUSCA/OBS · {stats.agentsActive} ARMS WORKING
        </div>
        <div className="hud hud-tr">
          <div className="lg">
            <i className="lg-ring" /> agent
          </div>
          <div className="lg">
            <i className="lg-sq" /> page
          </div>
          <div className="lg">
            <i className="lg-sq lg-dim" /> frontier
          </div>
          <div className="lg">
            <i className="lg-dash" /> fetching
          </div>
          <div className="lg">
            <i className="lg-line" /> tasting
          </div>
          <div className="lg">
            <i className="lg-sq lg-err" /> rejected
          </div>
        </div>
        <div className="hud hud-bl mono">DRAG · ORBIT &nbsp;/&nbsp; SCROLL · ZOOM &nbsp;/&nbsp; CLICK A SUCKER · INSPECT</div>
      </section>

      <aside className="obs-insp panel">
        <div className="panel-head">
          <span>
            <span className="hot">B</span>&nbsp;&nbsp;<b>Inspector</b>
          </span>
          <span>agent mind</span>
        </div>
        <Inspector agentId={shown} follow={pinned === null} onRelease={() => setPinned(null)} />
      </aside>

      <section className="obs-pipe panel">
        <div className="panel-head">
          <span>
            <span className="hot">C</span>&nbsp;&nbsp;<b>Pipeline</b>
          </span>
          <span>every page, every stage</span>
        </div>
        <Pipeline />
      </section>

      <section className="obs-tape panel">
        <div className="panel-head">
          <span>
            <span className="hot">D</span>&nbsp;&nbsp;<b>Tape</b>
          </span>
          <span>newest first</span>
        </div>
        <Tape />
      </section>
    </div>
  )
}
