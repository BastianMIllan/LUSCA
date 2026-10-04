import { useEffect, useRef, useState } from 'react'
import { ZONES } from '@shared/protocol'
import type { Zone } from '@shared/protocol'
import { useNeuron } from '@/lib/gpu'
import type { GpuDetect } from '@/lib/gpu'
import { useTween } from '@/lib/hooks'
import { Stage } from './Stage'
import type { StageState } from './Stage'
import { ZONE_DEPTH, bandPos, depthFor, fmtG, fmtM, scrollToId, zoneIdx } from './util'

const BOUNDS = [0, 200, 1000, 4000, 6000, 11000]

/** Deterministic marine snow for the water column (computed once). */
const SNOW = (() => {
  let s = 0x9e3779b9
  const r = () => {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    return (s >>> 0) / 4294967296
  }
  return Array.from({ length: 42 }, () => ({ x: 6 + r() * 88, y: r() * 500, w: 0.6 + r() * 1.4, o: 0.15 + r() * 0.45 }))
})()

function deviceName(det: GpuDetect | null, cpu: boolean): string {
  if (cpu || !det || !det.supported) return 'CPU'
  const desc = det.info.description.trim()
  if (desc) return desc.replace(/\(R\)|\(TM\)/gi, '').replace(/\s+/g, ' ').trim()
  const vendor = det.label.split('·')[0].trim()
  const arch = det.info.architecture || det.info.device
  return arch ? `${vendor} ${arch}` : vendor
}

export function ZoneGauge({ zone, depth, active }: { zone: Zone | null; depth: number; active: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  const [inView, setInView] = useState(() => typeof IntersectionObserver === 'undefined')
  const snow = SNOW
  useEffect(() => {
    const el = ref.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && setInView(true), { threshold: 0.35 })
    io.observe(el)
    return () => io.disconnect()
  }, [])
  const dropped = active && inView && zone !== null
  const pos = dropped ? bandPos(depth) : 0
  const zi = zoneIdx(zone)
  const shownDepth = useTween(dropped ? depth : 0, 0.045)

  return (
    <div className="zg" ref={ref}>
      <ol className="zg-axis mono" aria-hidden="true">
        {BOUNDS.map((b, i) => (
          <li key={b} style={{ top: `${(i / ZONES.length) * 100}%` }}>
            {b.toLocaleString('en-US')} m
          </li>
        ))}
      </ol>
      <div className="zg-col" aria-hidden="true">
        <svg viewBox="0 0 100 500" preserveAspectRatio="none">
          <defs>
            <linearGradient id="zg-water" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="#262624" />
              <stop offset="0.2" stopColor="#151515" />
              <stop offset="0.4" stopColor="#0c0c0c" />
              <stop offset="0.6" stopColor="#070707" />
              <stop offset="0.8" stopColor="#030303" />
              <stop offset="1" stopColor="#000" />
            </linearGradient>
            <linearGradient id="zg-ray" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="#ecebe6" stopOpacity="0.16" />
              <stop offset="1" stopColor="#ecebe6" stopOpacity="0" />
            </linearGradient>
          </defs>
          <rect x="0" y="0" width="100" height="500" fill="url(#zg-water)" />
          <polygon points="18,0 30,0 46,150 26,150" fill="url(#zg-ray)" />
          <polygon points="52,0 60,0 74,120 58,120" fill="url(#zg-ray)" />
          <polygon points="78,0 84,0 92,90 82,90" fill="url(#zg-ray)" />
          {zi >= 0 && <rect x="0" y={zi * 100} width="100" height="100" className="zg-you" />}
          <g className="zg-snow">
            {snow.map((p, i) => (
              <rect key={i} x={p.x} y={p.y} width={p.w} height={p.w * 0.6} opacity={p.o} />
            ))}
            {snow.map((p, i) => (
              <rect key={`b${i}`} x={p.x} y={p.y + 500} width={p.w} height={p.w * 0.6} opacity={p.o} />
            ))}
          </g>
          {Array.from({ length: 50 }, (_, i) => (
            <line key={i} x1="0" x2={i % 10 === 0 ? 14 : 6} y1={i * 10} y2={i * 10} className="zg-tick" vectorEffect="non-scaling-stroke" />
          ))}
          {[100, 200, 300, 400].map((y) => (
            <line key={y} x1="0" x2="100" y1={y} y2={y} className="zg-sep" vectorEffect="non-scaling-stroke" />
          ))}
        </svg>
      </div>
      <ol className="zg-bands">
        {ZONES.map((z, i) => (
          <li key={z.zone} className={`zg-band ${i === zi ? 'zg-band-you' : ''}`} aria-current={i === zi ? 'true' : undefined}>
            <div className="zg-code display">{z.zone}</div>
            <div className="zg-name mono">
              {z.name} · {z.depth}
            </div>
            <div className="zg-spec mono">
              <span>≥ {z.minGflops.toLocaleString('en-US')} GFLOPS</span>
              <span>{z.vram}</span>
              <span className={i === zi ? 'hot' : undefined}>×{z.bonus.toFixed(2)}</span>
            </div>
          </li>
        ))}
      </ol>
      <div className={`zg-marker ${dropped ? 'zg-marker-on' : ''}`} style={{ top: `${pos * 100}%` }} aria-hidden="true">
        <span className="zg-mline" />
        <span className="zg-mtag mono">
          {dropped ? (
            <>
              ▼ <span className="zg-mt-you">you · </span>
              {fmtM(shownDepth)}
            </>
          ) : zone ? (
            '▼ diving…'
          ) : (
            <>
              ▼ surface<span className="zg-mt-you"> · unmeasured</span>
            </>
          )}
        </span>
      </div>
    </div>
  )
}

export function ZoneStage({ state }: { state: StageState }) {
  const bench = useNeuron((s) => s.bench)
  const zone = useNeuron((s) => s.zone)
  const det = useNeuron((s) => s.detect)
  const backend = useNeuron((s) => s.backend)
  const g = bench?.gflops ?? 0
  const depth = bench ? depthFor(g) : 0
  const zi = zoneIdx(zone)
  const info = zi >= 0 ? ZONES[zi] : null
  const next = zi >= 0 && zi + 1 < ZONES.length ? ZONES[zi + 1] : null
  const name = deviceName(det, backend === 'cpu' || bench?.backend === 'cpu')
  const verb = zone === 'EPI' ? 'floats in' : zone === 'HADAL' ? 'hits the floor of' : 'sinks to'
  const shownDepth = useTween(depth, 0.05)

  return (
    <Stage id="zone" n="03" title="Zone" depth="BATHY · 1,000–4,000 m" kicker="find your depth" state={state} lockedNote="locked — run the benchmark in 02 first">
      <div className="nd-grid zone-grid">
        <div className="nd-cell zg-cell">
          <div className="panel-head">
            <span>
              <span className="hot">A</span>&nbsp;&nbsp;<b>Water column</b>
            </span>
            <span className="nd-meta">0 → 11,000 m</span>
          </div>
          <ZoneGauge zone={zone} depth={depth} active={!!bench} />
        </div>

        <div className="nd-cell zone-copy">
          <div className="panel-head">
            <span>
              <span className="hot">B</span>&nbsp;&nbsp;<b>Placement</b>
            </span>
            <span className="nd-meta">{info ? info.name.toLowerCase() : '—'}</span>
          </div>
          <div className="zc-body">
            <div className="label">your depth</div>
            <div className="zc-depth num">{bench ? fmtM(shownDepth) : '— m'}</div>
            <p className="zc-h display-cond">
              {info ? (
                <>
                  your {name} {verb} <span className="hot">{info.zone}</span>
                </>
              ) : (
                'depth unknown until measured'
              )}
            </p>
            <dl className="nd-kv">
              <div>
                <dt>zone</dt>
                <dd>{info ? `${info.zone} · ${info.name}` : '—'}</dd>
              </div>
              <div>
                <dt>band</dt>
                <dd>{info ? `${ZONE_DEPTH[info.zone][0].toLocaleString('en-US')}–${ZONE_DEPTH[info.zone][1].toLocaleString('en-US')} m` : '—'}</dd>
              </div>
              <div>
                <dt>measured</dt>
                <dd>{bench ? `${fmtG(g)} GFLOPS` : '—'}</dd>
              </div>
              <div>
                <dt>ink / gflop</dt>
                <dd className="zc-weight">{info ? `×${info.bonus.toFixed(2)} · jobs ${info.job}` : '—'}</dd>
              </div>
              <div>
                <dt>vram guidance</dt>
                <dd>{info ? info.vram : '—'}</dd>
              </div>
              <div>
                <dt>next zone</dt>
                <dd>
                  {next
                    ? `${next.zone} at ${next.minGflops.toLocaleString('en-US')} GFLOPS · +${Math.max(0, Math.ceil(((next.minGflops - g) / Math.max(g, 1)) * 100)).toLocaleString('en-US')}%`
                    : info
                      ? 'none — this is the floor'
                      : '—'}
                </dd>
              </div>
            </dl>
            <p className="zc-note">
              Zone comes from the measured GFLOPS alone — browsers cannot read VRAM, so the VRAM column is guidance. Deeper zones get proportionally
              larger jobs (16×512 → 256×8192 rows × cols, 4× the FLOPs per step), and every verified GFLOP pays INK with a +15% bonus per zone below EPI.
            </p>
            {bench && (
              <div className="nd-actions">
                <button type="button" className="btn primary lg" onClick={() => scrollToId('dive')}>
                  begin the dive <span aria-hidden="true">↓</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </Stage>
  )
}
