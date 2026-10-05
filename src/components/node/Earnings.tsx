import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { ZONES } from '@shared/protocol'
import { useNeuron } from '@/lib/gpu'
import { useSampled, useTween } from '@/lib/hooks'
import { shortAddr, useWallet } from '@/lib/wallet'
import { fmtInt } from '@/lib/format'
import { PHASE_TEXT, STEP_NAMES, startEarning, usePhase } from './flow'
import type { Phase } from './flow'
import { deviceName, fmtG, fmtInk, scrollToId } from './util'

function ledClass(phase: Phase): string {
  if (phase === 'earning' || phase === 'starting') return 'led on pulse'
  if (phase === 'paused') return 'led white pulse'
  if (phase === 'stopped') return 'led white'
  return 'led'
}

/** The one primary action. Start earning → Starting… → Earning · pause → Paused · resume. */
export function StartButton({ className = '' }: { className?: string }) {
  const { phase, step } = usePhase()
  const { pause, resume } = useNeuron.getState()
  const cls = `btn lg nd-go ${className}`
  if (phase === 'earning') {
    return (
      <button type="button" className={`${cls} primary nd-go-on`} onClick={() => pause()} aria-label="Earning. Press to pause.">
        <span className="led nd-go-led" aria-hidden="true" />
        earning · pause
      </button>
    )
  }
  if (phase === 'paused') {
    return (
      <button type="button" className={`${cls} nd-go-paused`} onClick={() => resume()} aria-label="Paused. Press to resume.">
        <span className="led white pulse" aria-hidden="true" />
        paused · resume
      </button>
    )
  }
  if (phase === 'starting') {
    return (
      <button type="button" className={`${cls} primary nd-go-busy`} disabled aria-busy="true">
        starting… {step}/4
      </button>
    )
  }
  return (
    <button type="button" className={`${cls} primary`} onClick={() => void startEarning()}>
      {phase === 'error' ? 'try again' : phase === 'stopped' ? 'start earning again' : 'start earning'} <span aria-hidden="true">→</span>
    </button>
  )
}

/** Five small bars, the current tier lit. */
function TierBars({ zone }: { zone: string | null }) {
  const at = ZONES.findIndex((z) => z.zone === zone)
  return (
    <span className="tbars" aria-hidden="true">
      {ZONES.map((z, i) => (
        <i key={z.zone} className={i === at ? 'on' : at >= 0 && i < at ? 'past' : undefined} />
      ))}
    </span>
  )
}

/** Live "Your earnings" panel: the most important thing on the page once you start. */
export function EarningsPanel() {
  const { phase, step } = usePhase()
  const ink = useNeuron((s) => s.ink)
  const inkLocal = useNeuron((s) => s.inkLocal)
  const verified = useNeuron((s) => s.verified)
  const failed = useNeuron((s) => s.failed)
  const zone = useNeuron((s) => s.zone)
  const bench = useNeuron((s) => s.bench)
  const det = useNeuron((s) => s.detect)
  const backend = useNeuron((s) => s.backend)
  const lastJob = useNeuron((s) => s.lastJob)
  const mode = useNeuron((s) => s.mode)
  const error = useNeuron((s) => s.error)
  const prog = useNeuron((s) => s.benchProgress)
  const boundWallet = useNeuron((s) => s.wallet)
  const wallet = useWallet()
  const conn = useSampled((s) => s.conn, 500)
  const { pause, resume, stop } = useNeuron.getState()
  const inkShown = useTween(ink, 0.1)

  const active = phase === 'earning' || phase === 'paused'
  const zinfo = ZONES.find((z) => z.zone === zone)
  const live = active ? mode === 'live' : conn === 'live'
  const verifiedInk = Math.max(0, ink - inkLocal)
  const cpu = backend === 'cpu' || bench?.backend === 'cpu'
  const gpu = det || bench ? deviceName(det, cpu) : null
  const payTo = active ? (boundWallet ? shortAddr(boundWallet) : 'this device') : wallet.address ? shortAddr(wallet.address) : 'this device'
  const benchPct = phase === 'starting' && step === 2 && prog ? Math.max(0, Math.min(100, prog.pct)) : 0

  const inkSub =
    inkLocal > 0
      ? `${fmtInk(verifiedInk)} verified · ${fmtInk(inkLocal)} local estimate`
      : ink > 0
        ? 'verified by the network · testnet points'
        : 'testnet points · not money'

  return (
    <section id="earnings" className={`earn earn-${phase}`} aria-labelledby="earn-h">
      <div className="panel-head earn-head">
        <span>
          <span className="hot">■</span>&nbsp;&nbsp;<b id="earn-h">Your earnings</b>
        </span>
        <span className={`earn-pill earn-pill-${phase}`} role="status" aria-live="polite">
          <span className={ledClass(phase)} aria-hidden="true" />
          {phase === 'starting' ? `starting · ${step}/4` : PHASE_TEXT[phase]}
        </span>
      </div>

      <div className="earn-ink">
        <div className="label">ink earned</div>
        <div className="earn-ink-v num" aria-label={`${fmtInk(ink)} INK`}>
          {fmtInk(inkShown)}
          <span className="earn-ink-u">INK</span>
        </div>
        <div className="earn-ink-sub mono">{inkSub}</div>
      </div>

      <div className="earn-msg" aria-live="polite">
        {phase === 'idle' && (
          <p>
            <b>Not earning yet.</b> Press <b>Start earning</b>. Detecting and benchmarking your GPU takes about 15 seconds, then verified jobs begin.
          </p>
        )}
        {phase === 'starting' && (
          <div className="earn-prog">
            <div className="earn-prog-h mono">
              <span>
                step {step} of 4 · {STEP_NAMES[step - 1]}
              </span>
              {step === 2 && <span className="num">{Math.round(benchPct)}%</span>}
            </div>
            <ol className="earn-prog-bar" aria-hidden="true">
              {STEP_NAMES.map((n, i) => (
                <li key={n} className={i + 1 < step ? 'done' : i + 1 === step ? 'now' : undefined}>
                  {i + 1 === step && step === 2 ? <i style={{ transform: `scaleX(${benchPct / 100})` }} /> : null}
                </li>
              ))}
            </ol>
          </div>
        )}
        {phase === 'earning' && (
          <p className={`earn-mode ${live ? 'earn-mode-live' : ''}`}>
            <span className={`led ${live ? 'on pulse' : 'white'}`} aria-hidden="true" />
            {live ? 'Live. The server re-checks every job before it pays INK.' : 'Offline. The server is unreachable, so INK here is a local estimate and is not saved.'}
          </p>
        )}
        {phase === 'paused' && (
          <p>
            <b>Paused.</b> Press Resume to continue. Work also pauses by itself while this tab is hidden.
          </p>
        )}
        {phase === 'stopped' && (
          <p>
            <b>Stopped.</b> Press Start earning to continue where you left off.
          </p>
        )}
        {phase === 'error' && (
          <p className="earn-err" role="alert">
            {error ?? 'Something went wrong.'} Press Try again.
          </p>
        )}
      </div>

      <dl className="earn-grid">
        <div className="et">
          <dt className="label">jobs verified</dt>
          <dd className="et-v num">{fmtInt(verified)}</dd>
        </div>
        <div className="et">
          <dt className="label">jobs failed</dt>
          <dd className={`et-v num ${failed > 0 ? 'et-err' : ''}`}>{fmtInt(failed)}</dd>
        </div>
        <div className="et">
          <dt className="label">your tier</dt>
          <dd className="et-v">
            <span className="et-tier">{zinfo ? zinfo.zone : '—'}</span>
            <TierBars zone={zinfo?.zone ?? null} />
          </dd>
          <dd className="et-sub mono">{zinfo ? `×${zinfo.bonus.toFixed(2)} INK bonus` : 'set by the benchmark'}</dd>
        </div>
        <div className="et">
          <dt className="label">gpu</dt>
          <dd className="et-v et-txt" title={gpu ?? undefined}>
            {gpu ?? '—'}
          </dd>
          <dd className="et-sub mono">{gpu ? (cpu ? 'cpu path' : det?.isFallback ? 'software adapter' : 'webgpu') : 'found when you start'}</dd>
        </div>
        <div className="et">
          <dt className="label">speed</dt>
          <dd className="et-v num">
            {bench ? fmtG(bench.gflops) : '—'}
            {bench && <span className="et-u">GFLOPS</span>}
          </dd>
          <dd className="et-sub mono">{lastJob ? `last job ${fmtG(lastJob.gflopsEff)} effective` : bench ? 'benchmark score' : 'measured when you start'}</dd>
        </div>
        <div className="et">
          <dt className="label">ink goes to</dt>
          <dd className="et-v et-txt">{payTo}</dd>
          <dd className="et-sub mono">
            {!wallet.address && wallet.available ? (
              <button type="button" className="et-link" onClick={() => void wallet.connect()} disabled={wallet.connecting}>
                {wallet.connecting ? 'linking…' : 'connect wallet (optional)'}
              </button>
            ) : wallet.address && active && boundWallet !== wallet.address ? (
              'new wallet binds on next start'
            ) : (
              'optional · address only'
            )}
          </dd>
        </div>
      </dl>

      {active && (
        <div className="earn-ctl">
          {phase === 'earning' ? (
            <button type="button" className="btn lg" onClick={() => pause()}>
              pause
            </button>
          ) : (
            <button type="button" className="btn primary lg" onClick={() => resume()}>
              resume
            </button>
          )}
          <button type="button" className="btn lg dc-stop" onClick={() => void stop()}>
            stop
          </button>
        </div>
      )}

      <div className="earn-foot mono">
        <span>{live ? 'connected to the LUSCA server' : 'server offline · estimates only'}</span>
        <Link to="/earn">how rewards are paid →</Link>
      </div>
    </section>
  )
}

/** Slim fixed bar that keeps your earnings and Pause / Stop in reach once the panel scrolls away. */
export function EarnStrip() {
  const { phase, step } = usePhase()
  const ink = useNeuron((s) => s.ink)
  const verified = useNeuron((s) => s.verified)
  const failed = useNeuron((s) => s.failed)
  const zone = useNeuron((s) => s.zone)
  const { pause, resume, stop } = useNeuron.getState()
  const [away, setAway] = useState(false)

  useEffect(() => {
    const el = document.getElementById('earnings')
    if (!el || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver(([e]) => setAway(!e.isIntersecting), { rootMargin: '-60px 0px 0px 0px' })
    io.observe(el)
    return () => io.disconnect()
  }, [])

  const show = away && (phase === 'earning' || phase === 'paused' || phase === 'starting')
  if (!show) return null
  const zinfo = ZONES.find((z) => z.zone === zone)
  return (
    <div className={`estrip estrip-${phase}`} role="region" aria-label="Your earnings, summary">
      <button type="button" className="estrip-main" onClick={() => scrollToId('earnings')} aria-label="Show your earnings panel">
        <span className={ledClass(phase)} aria-hidden="true" />
        <span className="estrip-st mono">{phase === 'starting' ? `starting · ${step}/4` : PHASE_TEXT[phase]}</span>
        <span className="estrip-ink num">
          {fmtInk(ink)}
          <small>INK</small>
        </span>
        <span className="estrip-kv mono">
          {fmtInt(verified)} verified{failed > 0 ? ` · ${fmtInt(failed)} failed` : ''}
        </span>
        {zinfo && (
          <span className="estrip-kv estrip-tier mono">
            {zinfo.zone} · ×{zinfo.bonus.toFixed(2)}
          </span>
        )}
      </button>
      <div className="estrip-ctl">
        {phase === 'earning' && (
          <button type="button" className="btn" onClick={() => pause()}>
            pause
          </button>
        )}
        {phase === 'paused' && (
          <button type="button" className="btn primary" onClick={() => resume()}>
            resume
          </button>
        )}
        {phase !== 'starting' && (
          <button type="button" className="btn dc-stop" onClick={() => void stop()}>
            stop
          </button>
        )}
      </div>
    </div>
  )
}
