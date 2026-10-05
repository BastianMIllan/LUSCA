import { useMemo } from 'react'
import { useNeuron } from '@/lib/gpu'
import type { NeuronHistoryPoint, NeuronStatus } from '@/lib/gpu'
import { useSampled } from '@/lib/hooks'
import { useWallet } from '@/lib/wallet'
import { fmtInt } from '@/lib/format'
import { Stage } from './Stage'
import type { StageState } from './Stage'
import { fmtFlop, fmtG, shortId } from './util'

const STATUS_TEXT: Record<NeuronStatus, string> = {
  idle: 'idle',
  detecting: 'detecting',
  unsupported: 'cpu only',
  benchmarking: 'measuring',
  ready: 'ready',
  running: 'earning',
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
        <span className="tp-cap-r">speed per job · GFLOPS · last {pts.length} jobs</span>
      </figcaption>
      <div className="tp-plot">
        <svg className="tp-svg" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={`Speed over the last ${pts.length} jobs, latest ${fmtG(last)} GFLOPS`}>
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
        {pts.length === 0 && <div className="tp-empty mono">{bench > 0 ? 'the chart starts with your first job' : 'no jobs yet'}</div>}
      </div>
      <div className="tp-legend mono" aria-hidden="true">
        <span>
          <i className="tp-ok" /> verified by server
        </span>
        <span>
          <i className="tp-local" /> checked locally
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
  const lastJob = useNeuron((s) => s.lastJob)
  const history = useNeuron((s) => s.history)
  const log = useNeuron((s) => s.log)
  const keys = useMemo(() => logKeys(log), [log])
  const bench = useNeuron((s) => s.bench)
  const zone = useNeuron((s) => s.zone)
  const neuronId = useNeuron((s) => s.neuronId)
  const backend = useNeuron((s) => s.backend)
  const { start, pause, resume, stop } = useNeuron.getState()
  const wallet = useWallet((s) => s.address)
  const conn = useSampled((s) => s.conn, 500)

  const running = status === 'running'
  const paused = status === 'paused'
  const active = running || paused
  const liveConn = conn === 'live'
  const effMode = active ? mode : liveConn ? 'live' : 'local'
  const fl = fmtFlop(flops)

  const onStart = () => void start({ wallet })

  return (
    <Stage
      id="dive"
      n="4"
      title="Verified jobs"
      kicker="The work your GPU does, and how each result is checked before INK is paid."
      state={state}
      lockedNote="waiting for step 2 · the benchmark"
    >
      <div className="nd-grid dive-grid">
        <div className="nd-cell dive-ctl">
          <div className="panel-head">
            <span>
              <span className="hot">A</span>&nbsp;&nbsp;<b>How a job works</b>
            </span>
            <span className="nd-meta">{backend === 'cpu' ? 'cpu path' : 'webgpu'}</span>
          </div>
          <div className="dc-body">
            <ol className="dc-how">
              <li>
                <span className="mono">1</span>
                <span>LUSCA sends a batch of newly collected pages, plus pages it already kept.</span>
              </li>
              <li>
                <span className="mono">2</span>
                <span>Your GPU finds each new page’s closest match, so duplicates can be dropped.</span>
              </li>
              <li>
                <span className="mono">3</span>
                <span>The server re-checks 4 random rows. If they match, the job is verified and you earn INK.</span>
              </li>
            </ol>
            <div className="nd-actions dc-btns">
              {!active && (
                <button type="button" className="btn primary lg" onClick={onStart} disabled={status === 'benchmarking' || state === 'locked'}>
                  {jobs > 0 ? 'start again' : 'start verified jobs'}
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
            <div className={`dc-mode dc-mode-${effMode}`} role="status">
              <div className="dc-mode-h mono">
                <span className={`led ${effMode === 'live' ? 'on pulse' : 'white'}`} aria-hidden="true" />
                {effMode === 'live' ? 'live · checked by the server' : 'offline · local estimate'}
              </div>
              <p>
                {effMode === 'live'
                  ? 'Jobs come from the LUSCA server, which re-checks every result before it writes INK to the ledger.'
                  : `The server is unreachable (${conn === 'replay' ? 'replay mode' : conn === 'offline' ? 'demo feed' : 'connecting'}). Jobs are built from pages in this tab and checked here. INK shown is an estimate and is not saved.`}
              </p>
            </div>
          </div>
        </div>

        <div className="nd-cell dive-live">
          <div className="panel-head">
            <span>
              <span className="hot">B</span>&nbsp;&nbsp;<b>Job stats</b>
            </span>
            <span className="nd-meta">
              {neuronId ? `id ${shortId(neuronId)}` : 'not registered'} · {zone ?? '—'} · {bench ? `${fmtG(bench.gflops)} GFLOPS` : '—'}
            </span>
          </div>
          <div className="dl-tiles">
            <div className="dt">
              <div className="label">status</div>
              <div className="dt-v dt-st">
                <span className={`led ${running ? 'on pulse' : paused ? 'white pulse' : status === 'error' ? '' : 'white'}`} aria-hidden="true" />
                <span>{STATUS_TEXT[status]}</span>
              </div>
            </div>
            <div className="dt">
              <div className="label">jobs done</div>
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
              <div className="label">mode</div>
              <div className="dt-v dt-mode">{effMode}</div>
            </div>
            <div className="dt">
              <div className="label">total work</div>
              <div className="dt-v num">
                {fl.v}
                <span className="dt-u">{fl.u}</span>
              </div>
            </div>
            <div className="dt">
              <div className="label">last job speed</div>
              <div className="dt-v num">{lastJob ? fmtG(lastJob.gflopsEff) : '—'}</div>
              <div className="dt-sub mono">{lastJob ? 'GFLOPS, effective' : ''}</div>
            </div>
            <div className="dt">
              <div className="label">last job size</div>
              <div className="dt-v num dt-sm">{lastJob ? `${lastJob.rows}×${lastJob.cols}×${lastJob.dim}` : '—'}</div>
              <div className="dt-sub mono">{lastJob ? `${lastJob.ms.toFixed(lastJob.ms < 10 ? 1 : 0)} ms` : ''}</div>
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
                <li className="dimmer">the log fills once you start.</li>
              )}
            </ol>
          </div>
        </div>
      </div>
    </Stage>
  )
}
