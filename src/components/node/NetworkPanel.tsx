import type { NeuronInfo } from '@shared/protocol'
import { useNeuron } from '@/lib/gpu'
import { useNow, useSampled } from '@/lib/hooks'
import { fmtAgo, fmtGflops, fmtInt } from '@/lib/format'
import { shortAddr } from '@/lib/wallet'
import { SecHead } from './Stage'
import { fmtG, fmtInk, shortId } from './util'

interface Row extends NeuronInfo {
  you: boolean
  localOnly: boolean
}

export function NetworkPanel() {
  const conn = useSampled((s) => s.conn, 500)
  const neurons = useSampled((s) => s.neurons, 700)
  const inkEvents = useSampled((s) => s.ink.slice(0, 40), 500)
  const stats = useSampled((s) => s.stats, 800)
  const me = useNeuron((s) => s.neuronId)
  const myJobs = useNeuron((s) => s.jobs)
  const myVerified = useNeuron((s) => s.verified)
  const myFailed = useNeuron((s) => s.failed)
  const myInk = useNeuron((s) => s.ink)
  const myZone = useNeuron((s) => s.zone)
  const myBench = useNeuron((s) => s.bench)
  const myDetect = useNeuron((s) => s.detect)
  const myBackend = useNeuron((s) => s.backend)
  const myWallet = useNeuron((s) => s.wallet)
  const myHistory = useNeuron((s) => s.history)
  const now = useNow(1000)
  const live = conn === 'live'

  const rows: Row[] = neurons.map((n) => ({ ...n, you: n.id === me, localOnly: false }))
  // Without a coordinator, this tab's own (self-verified) neuron is the only one we can vouch for.
  if (!rows.some((r) => r.you) && myJobs > 0 && myZone && myBench) {
    rows.push({
      id: 'local',
      label: myBackend === 'cpu' || !myDetect?.supported ? (myDetect?.cpu.label ?? 'CPU') : (myDetect?.label ?? 'GPU'),
      zone: myZone,
      gflops: myBench.gflops,
      jobs: myJobs,
      verified: myVerified,
      failed: myFailed,
      ink: myInk,
      wallet: myWallet,
      connectedAt: now,
      kind: 'browser',
      you: true,
      localOnly: !live,
    })
  }
  rows.sort((a, b) => b.ink - a.ink || b.gflops - a.gflops)

  const labelOf = (id: string) => {
    const n = neurons.find((x) => x.id === id)
    return n ? n.label : `gpu ${shortId(id)}`
  }

  // Feed: server INK events when live; this tab's self-verified jobs otherwise.
  const feed = live
    ? inkEvents.map((e) => ({ key: `${e.jobId}`, ts: e.ts, who: e.neuronId === me ? 'you' : labelOf(e.neuronId), ink: e.ink, ok: e.verified, reason: e.reason, local: false }))
    : myHistory
        .slice(-40)
        .reverse()
        .map((h) => ({
          key: h.id,
          ts: h.ts,
          who: 'you',
          ink: h.ink,
          ok: h.verified,
          reason: h.local ? `self-check ${h.verified ? 'passed' : 'failed'} · ${fmtG(h.gflopsEff)} eff. GFLOPS` : 'waiting for the server',
          local: h.local,
        }))

  return (
    <section id="network" className="nd-sec" aria-labelledby="net-h">
      <SecHead id="net-h" kicker="network" title="Who’s connected" sub="Every GPU connected to LUSCA right now, ranked by INK earned." />
      <div className="net-sum">
        <div className="ns">
          <div className="label">gpus online</div>
          <div className="ns-v num">{live ? fmtInt(stats.neurons) : '—'}</div>
        </div>
        <div className="ns">
          <div className="label">pooled compute</div>
          <div className="ns-v num">{live ? fmtGflops(stats.gflops) : '—'}</div>
        </div>
        <div className="ns">
          <div className="label">jobs verified</div>
          <div className="ns-v num">{live ? `${fmtInt(stats.jobsVerified)} / ${fmtInt(stats.jobsDone)}` : '—'}</div>
        </div>
        <div className="ns">
          <div className="label">ink issued</div>
          <div className={`ns-v num ${live ? 'hot' : ''}`}>{live ? fmtInk(stats.inkIssued) : '—'}</div>
        </div>
      </div>
      {!live && (
        <p className="nd-note mono net-note" role="note">
          the LUSCA server is offline ({conn === 'replay' ? 'replay mode' : conn === 'offline' ? 'demo feed' : 'connecting'}). the leaderboard needs the
          live server, so only your own GPU is shown, marked local.
        </p>
      )}
      <div className="nd-grid net-grid">
        <div className="nd-cell net-board">
          <div className="panel-head">
            <span>
              <span className="hot">A</span>&nbsp;&nbsp;<b>Leaderboard</b>
            </span>
            <span className="nd-meta">{rows.length} shown</span>
          </div>
          <div className="lb-wrap" tabIndex={0} role="region" aria-label="GPU leaderboard">
            <table className="lb">
              <thead>
                <tr>
                  <th scope="col">#</th>
                  <th scope="col">gpu</th>
                  <th scope="col">tier</th>
                  <th scope="col" className="r">
                    gflops
                  </th>
                  <th scope="col" className="r lb-jobs">
                    jobs
                  </th>
                  <th scope="col" className="r lb-ver">
                    verified
                  </th>
                  <th scope="col" className="r">
                    ink
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="lb-empty">
                      {live ? 'no GPUs connected yet. press start earning to be the first.' : 'press start earning to put your GPU on the board.'}
                    </td>
                  </tr>
                ) : (
                  rows.slice(0, 50).map((r, i) => (
                    <tr key={r.id} className={r.you ? 'lb-you' : undefined}>
                      <td className="lb-rank num">{String(i + 1).padStart(2, '0')}</td>
                      <td className="lb-n">
                        <span className="lb-label">{r.label}</span>
                        <span className="lb-meta mono">
                          {r.you && <span className="tag hot">{r.localOnly ? 'you · local' : 'you'}</span>}
                          <span className="tag">{r.kind}</span>
                          {r.wallet ? shortAddr(r.wallet) : 'device'}
                          {!r.localOnly && <> · {fmtAgo(r.connectedAt, now)}</>}
                        </span>
                      </td>
                      <td className="lb-z mono">{r.zone}</td>
                      <td className="r num">{fmtG(r.gflops)}</td>
                      <td className="r num lb-jobs">{fmtInt(r.jobs)}</td>
                      <td className="r num lb-ver">
                        {fmtInt(r.verified)}
                        {r.jobs > 0 && <span className="lb-pct"> {Math.round((r.verified / Math.max(1, r.verified + r.failed)) * 100)}%</span>}
                      </td>
                      <td className={`r num ${i === 0 ? 'hot' : ''}`}>{fmtInk(r.ink)}</td>
                    </tr>
                  ))
                )}
                {rows.length > 0 && rows.length < 6 && (
                  <tr className="lb-fill">
                    <td colSpan={7}>
                      {live
                        ? `${rows.length} gpu${rows.length === 1 ? '' : 's'} online · the board fills as more join`
                        : 'other GPUs appear here when the server is live'}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>

        <div className="nd-cell net-feed">
          <div className="panel-head">
            <span>
              <span className="hot">B</span>&nbsp;&nbsp;<b>Latest jobs</b>
            </span>
            <span className="nd-meta">{live ? 'INK paid · newest first' : 'this tab · estimates'}</span>
          </div>
          <ol className="ink-feed mono" aria-label="Latest jobs and the INK they paid">
            {feed.length === 0 ? (
              <li className="ink-empty dimmer">{live ? 'waiting for the first verified job on the network.' : 'no jobs from this tab yet.'}</li>
            ) : (
              feed.map((e) => (
                <li key={e.key} className={`ink-row ${e.ok ? '' : 'ink-bad'}`}>
                  <span className="ink-t">{fmtAgo(e.ts, now)}</span>
                  <span className="ink-who">{e.who}</span>
                  <span className={`ink-v num ${e.ok ? (e.local ? '' : 'hot') : ''}`}>{e.ok ? `+${fmtInk(e.ink)}` : '✕ 0'}</span>
                  <span className="ink-r">
                    {e.local ? 'est. · ' : ''}
                    {e.reason}
                  </span>
                </li>
              ))
            )}
          </ol>
        </div>
      </div>
    </section>
  )
}
