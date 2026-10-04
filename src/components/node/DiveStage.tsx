import { useMemo } from 'react'
import { useNeuron } from '@/lib/gpu'
import type { NeuronHistoryPoint, NeuronStatus } from '@/lib/gpu'
import { useSampled, useTween } from '@/lib/hooks'
import { useWallet, shortAddr } from '@/lib/wallet'
import { fmtInt } from '@/lib/format'
import { Stage } from './Stage'
import type { StageState } from './Stage'
import { fmtFlop, fmtG, fmtInk, shortId } from './util'

const STATUS_TEXT: Record<NeuronStatus, string> = {
  idle: 'idle',
  detecting: 'probing',
  unsupported: 'cpu only',
  benchmarking: 'measuring',
  ready: 'ready',
  running: 'diving',
  paused: 'paused',
  error: 'error',
}

function Throughput({ history, bench }: { history: NeuronHistoryPoint[]; bench: number }) {
  const W = 600
  const H = 132
  const pts = history.filter((p) => Number.isFinite(p.gflopsEff))
  const peak = pts.length ? Math.max(...pts.map((p) => p.gflopsEff)) : 0
  const max = Math.max(1e-6, peak) * 1.12
  const slot = W / 60
  const x = (i: number) => W - (pts.length - 1 - i) * slot - slot / 2
  const y = (g: number) => H - 14 - (g / max) * (H - 24)
  const line = pts.map((p, i) => `${x(i).toFixed(1)},${y(p.gflopsEff).toFixed(1)}`).join(' ')
  const avg = pts.length ? pts.reduce((a, p) => a + p.gflopsEff, 0) / pts.length : 0
  const last = pts.length ? pts[pts.length - 1].gflopsEff : 0
  return (
    <figure className="tp-fig">
      <figcaption className="tp-cap mono">
        <span>
          last <b className="num">{fmtG(last)}</b>
        </span>
        <span>
          avg <b className="num">{fmtG(avg)}</b>
        </span>
        <span>
          peak <b className="num">{fmtG(peak)}</b>
        </span>
        <span className="tp-cap-r">eff. GFLOPS · last {pts.length} jobs</span>
      </figcaption>
      <div className="tp-plot">
        <svg className="tp-svg" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={`Effective throughput over the last ${pts.length} jobs, latest ${fmtG(last)} GFLOPS`}>
          {[0.25, 0.5, 0.75].map((f) => (
            <line key={f} x1="0" x2={W} y1={(H - 14) * f} y2={(H - 14) * f} className="tp-grid" vectorEffect="non-scaling-stroke" />
          ))}
          <line x1="0" x2={W} y1={H - 14} y2={H - 14} className="tp-base" vectorEffect="non-scaling-stroke" />
          {pts.length > 1 && (
            <>
              <polygon points={`${x(0).toFixed(1)},${H - 14} ${line} ${x(pts.length - 1).toFixed(1)},${H - 14}`} className="tp-area" />
              <polyline points={line} className="tp-line" vectorEffect="non-scaling-stroke" />
            </>
          )}
          {pts.map((p, i) => (
            <rect
              key={p.id}
              x={x(i) - slot * 0.32}
              y={H - 10}
              width={slot * 0.64}
              height="8"
              className={p.verified ? (p.local ? 'tp-tick tp-local' : 'tp-tick tp-ok') : 'tp-tick tp-bad'}
            />
          ))}
        </svg>
        {pts.length === 0 && <div className="tp-empty mono">{bench > 0 ? 'throughput appears with the first job' : 'no jobs yet'}</div>}
      </div>
      <div className="tp-legend mono" aria-hidden="true">
        <span>
          <i className="tp-ok" /> verified
        </span>
        <span>
          <i className="tp-local" /> self-verified
        </span>
        <span>
          <i className="tp-bad" /> failed
        </span>
      </div>
    </figure>
  )
}

function logTone(line: string): string {
  if (/fail|error|rejected|lost|crash|refused|timed out/i.test(line)) return 'lg-err'
  if (/near-duplicate/i.test(line)) return 'lg-hot'
  if (/verified \+|\+\d.*INK/.test(line)) return 'lg-ok'
  if (/^(neuron|registered|coordinator|no coordinator|benchmark|detected|paused|resumed|tab )/i.test(line)) return 'lg-sys'
  return ''
}

/**
 * Stable keys for a newest-first log: text + occurrence counted from the oldest
 * line, so prepending new lines never re-keys existing ones (new lines animate in).
 */
function logKeys(log: string[]): string[] {
  const seen = new Map<string, number>()
  const keys = new Array<string>(log.length)
  for (let i = log.length - 1; i >= 0; i--) {
    const n = (seen.get(log[i]) ?? 0) + 1
    seen.set(log[i], n)
    keys[i] = `${n}:${log[i]}`
  }
  return keys
}

export function DiveStage({ state }: { state: StageState }) {
  const status = useNeuron((s) => s.status)
  const mode = useNeuron((s) => s.mode)
  const jobs = useNeuron((s) => s.jobs)
  const verified = useNeuron((s) => s.verified)
  const failed = useNeuron((s) => s.failed)
  const flops = useNeuron((s) => s.flops)
  const ink = useNeuron((s) => s.ink)
  const inkLocal = useNeuron((s) => s.inkLocal)
  const lastJob = useNeuron((s) => s.lastJob)
  const history = useNeuron((s) => s.history)
  const log = useNeuron((s) => s.log)
  const keys = useMemo(() => logKeys(log), [log])
  const bench = useNeuron((s) => s.bench)
  const zone = useNeuron((s) => s.zone)
  const boundWallet = useNeuron((s) => s.wallet)
  const neuronId = useNeuron((s) => s.neuronId)
  const backend = useNeuron((s) => s.backend)
  const { start, pause, resume, stop } = useNeuron.getState()
  const wallet = useWallet()
  const conn = useSampled((s) => s.conn, 500)

  const running = status === 'running'
  const paused = status === 'paused'
  const active = running || paused
  const liveConn = conn === 'live'
  const effMode = active ? mode : liveConn ? 'live' : 'local'
  const inkShown = useTween(ink, 0.1)
  const inkText = fmtInk(inkShown)
  const fl = fmtFlop(flops)
  const verifiedInk = Math.max(0, ink - inkLocal)

  const onStart = () => void start({ wallet: wallet.address })

  return (
    <Stage id="dive" n="04" title="Dive" depth="ABYSSO · 4,000–6,000 m" kicker="put it to work" state={state} lockedNote="locked — measure your GPU in 02 first">
      <div className="nd-grid dive-grid">
        <div className="nd-cell dive-ctl">
          <div className="panel-head">
            <span>
              <span className="hot">A</span>&nbsp;&nbsp;<b>Controls</b>
            </span>
            <span className="nd-meta">{backend === 'cpu' ? 'cpu backend' : 'webgpu backend'}</span>
          </div>
          <div className="dc-body">
            <p className="dc-what">
              <b>The work:</b> semantic near-duplicate detection — your GPU compares new pages against the corpus; the server re-checks 4 random rows of
              every job; pass = INK.
            </p>
            <div className="nd-actions dc-btns">
              {!active && (
                <button type="button" className="btn primary lg" onClick={onStart} disabled={status === 'benchmarking' || state === 'locked'}>
                  {jobs > 0 ? 'resume dive' : 'start dive'} <span aria-hidden="true">↓</span>
                </button>
              )}
              {running && (
                <button type="button" className="btn lg" onClick={() => pause()}>
                  pause
                </button>
              )}
              {paused && (
                <button type="button" className="btn primary lg" onClick={() => resume()}>
                  resume
                </button>
              )}
              {active && (
                <button type="button" className="btn lg dc-stop" onClick={() => void stop()}>
                  stop
                </button>
              )}
            </div>
            <div className="dc-wallet">
              <span className="label">ink goes to</span>
              {active ? (
                <span className="mono dc-addr">{boundWallet ? shortAddr(boundWallet) : 'this device'}</span>
              ) : wallet.address ? (
                <span className="mono dc-addr">{shortAddr(wallet.address)}</span>
              ) : (
                <span className="mono dc-addr dim">this device</span>
              )}
              {!wallet.address && wallet.available && (
                <button type="button" className="btn ghost dc-wbtn" onClick={() => void wallet.connect()} disabled={wallet.connecting}>
                  {wallet.connecting ? 'linking…' : 'connect wallet'}
                </button>
              )}
            </div>
            <p className="dc-fine">
              {wallet.address
                ? active && boundWallet !== wallet.address
                  ? 'wallet changed — it binds on the next start.'
                  : 'address only. LUSCA never asks for a signature or a transaction.'
                : 'INK tracked to this device. Connect a Solana wallet any time; it binds on the next start.'}
            </p>
            <div className={`dc-mode dc-mode-${effMode}`} role="status">
              <div className="dc-mode-h mono">
                <span className={`led ${effMode === 'live' ? 'on pulse' : 'white'}`} aria-hidden="true" />
                {effMode === 'live' ? 'live · server-verified' : 'local · self-verified'}
              </div>
              <p>
                {effMode === 'live'
                  ? 'Jobs come from the coordinator. Every result is spot-checked on its CPU before INK is written to the ledger.'
                  : `No coordinator (${conn === 'replay' ? 'replay' : conn === 'offline' ? 'sim feed' : 'linking'}). Real jobs are built from crawled text in this tab and checked on 4 rows here. INK shown is an unverified estimate — it is not ledgered.`}
              </p>
            </div>
            <p className="dc-fine">Keeps working while you browse LUSCA. Pauses when the tab is hidden.</p>
          </div>
        </div>

        <div className="nd-cell dive-live">
          <div className="panel-head">
            <span>
              <span className="hot">B</span>&nbsp;&nbsp;<b>Neuron</b>
            </span>
            <span className="nd-meta">
              {neuronId ? `id ${shortId(neuronId)}` : 'unregistered'} · {zone ?? '—'} · {bench ? `${fmtG(bench.gflops)} GFLOPS` : '—'}
            </span>
          </div>
          <div className="dl-tiles">
            <div className="dt dt-status">
              <div className="label">status</div>
              <div className="dt-v dt-st">
                <span className={`led ${running ? 'on pulse' : paused ? 'white pulse' : status === 'error' ? '' : 'white'}`} aria-hidden="true" />
                <span>{STATUS_TEXT[status]}</span>
              </div>
            </div>
            <div className="dt">
              <div className="label">mode</div>
              <div className="dt-v dt-mode">{effMode}</div>
            </div>
            <div className="dt">
              <div className="label">jobs</div>
              <div className="dt-v num">{fmtInt(jobs)}</div>
            </div>
            <div className="dt">
              <div className="label">verified</div>
              <div className="dt-v num">{fmtInt(verified)}</div>
            </div>
            <div className="dt">
              <div className="label">failed</div>
              <div className={`dt-v num ${failed > 0 ? 'dt-err' : ''}`}>{fmtInt(failed)}</div>
            </div>
            <div className="dt">
              <div className="label">total work</div>
              <div className="dt-v num">
                {fl.v}
                <span className="dt-u">{fl.u}</span>
              </div>
            </div>
            <div className="dt">
              <div className="label">eff. gflops</div>
              <div className="dt-v num">{lastJob ? fmtG(lastJob.gflopsEff) : '—'}</div>
            </div>
            <div className="dt">
              <div className="label">last job</div>
              <div className="dt-v num dt-sm">{lastJob ? `${lastJob.rows}×${lastJob.cols}×${lastJob.dim}` : '—'}</div>
              <div className="dt-sub mono">{lastJob ? `${lastJob.ms.toFixed(lastJob.ms < 10 ? 1 : 0)} ms` : ''}</div>
            </div>
            <div className="dt dt-ink">
              <div className="label">ink earned</div>
              <div className="dt-ink-v num" style={{ ['--chars' as string]: Math.max(4, inkText.length) }}>
                {inkText}
              </div>
              <div className="dt-sub mono">
                {inkLocal > 0 ? `${fmtInk(verifiedInk)} verified · ${fmtInk(inkLocal)} local est.` : ink > 0 ? 'server-verified · testnet points' : 'testnet points · not money'}
              </div>
            </div>
          </div>
          <Throughput history={history} bench={bench?.gflops ?? 0} />
          <div className="dl-log">
            <div className="dl-log-h label">
              <span>job log</span>
              <span>{log.length} lines · newest first</span>
            </div>
            <ol className="jlog mono" aria-label="Job log, newest first" tabIndex={0}>
              {log.length ? (
                log.map((l, i) => (
                  <li key={keys[i]} className={logTone(l)}>
                    {l}
                  </li>
                ))
              ) : (
                <li className="dimmer">the log fills when the neuron runs.</li>
              )}
            </ol>
          </div>
        </div>
      </div>
    </Stage>
  )
}
