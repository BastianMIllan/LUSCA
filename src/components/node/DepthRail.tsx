import { useEffect, useRef } from 'react'
import type { RefObject } from 'react'
import { ZONES } from '@shared/protocol'
import { FLOOR_M, bandPos, zoneAtDepth } from './util'

/** Stage ids and the depth (m) at which each one begins. The page bottom is the floor. */
const ANCHORS: [string, number][] = [
  ['detect', 0],
  ['bench', 200],
  ['zone', 1000],
  ['dive', 4000],
  ['network', 6000],
]

/**
 * Sticky depth meter in the left margin. Scroll position is mapped piecewise
 * onto the water column (each stage is one zone), written straight to the DOM
 * so scrolling never re-renders React. Also publishes --depth (0..1) on the
 * page root for the background fade.
 */
export function DepthRail({ root }: { root: RefObject<HTMLElement | null> }) {
  const marker = useRef<HTMLDivElement>(null)
  const trail = useRef<HTMLDivElement>(null)
  const meters = useRef<HTMLSpanElement>(null)
  const zoneEl = useRef<HTMLSpanElement>(null)

  useEffect(() => {
    let raf = 0
    let lastText = ''
    const measure = () => {
      raf = 0
      const page = root.current
      if (!page) return
      const probe = window.scrollY + window.innerHeight * 0.42
      const pts: [number, number][] = []
      for (const [id, d] of ANCHORS) {
        const el = document.getElementById(id)
        if (el) pts.push([el.getBoundingClientRect().top + window.scrollY, d])
      }
      const rect = page.getBoundingClientRect()
      const bottom = rect.bottom + window.scrollY - window.innerHeight * 0.58
      pts.push([Math.max(bottom, (pts[pts.length - 1]?.[0] ?? 0) + 1), FLOOR_M])
      let depth = 0
      if (pts.length && probe > pts[0][0]) {
        depth = FLOOR_M
        for (let i = 0; i < pts.length - 1; i++) {
          const [y0, d0] = pts[i]
          const [y1, d1] = pts[i + 1]
          if (probe < y1) {
            depth = d0 + ((probe - y0) / Math.max(1, y1 - y0)) * (d1 - d0)
            break
          }
        }
      }
      depth = Math.max(0, Math.min(FLOOR_M, depth))
      const pos = bandPos(depth)
      if (marker.current) marker.current.style.top = `${(pos * 100).toFixed(3)}%`
      if (trail.current) trail.current.style.transform = `scaleY(${pos.toFixed(4)})`
      const text = Math.round(depth).toLocaleString('en-US')
      if (text !== lastText) {
        lastText = text
        if (meters.current) meters.current.textContent = text
        if (zoneEl.current) zoneEl.current.textContent = zoneAtDepth(depth)
      }
      page.style.setProperty('--depth', (depth / FLOOR_M).toFixed(3))
    }
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(measure)
    }
    measure()
    window.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('resize', onScroll)
    const ro = typeof ResizeObserver !== 'undefined' && root.current ? new ResizeObserver(onScroll) : null
    if (ro && root.current) ro.observe(root.current)
    return () => {
      window.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', onScroll)
      ro?.disconnect()
      if (raf) cancelAnimationFrame(raf)
    }
  }, [root])

  return (
    <aside className="rail" aria-hidden="true">
      <div className="rail-in">
        <div className="rail-cap mono">depth</div>
        <div className="rail-track">
          <div className="rail-trail" ref={trail} />
          {ZONES.map((z, i) => (
            <div key={z.zone} className="rail-seg" style={{ top: `${(i / ZONES.length) * 100}%`, height: `${100 / ZONES.length}%` }}>
              <span className="rail-z mono">{z.zone}</span>
            </div>
          ))}
          <div className="rail-marker" ref={marker}>
            <i />
          </div>
        </div>
        <div className="rail-read mono">
          <span ref={meters} className="num">
            0
          </span>
          <span className="rail-u">m</span>
        </div>
        <span className="rail-zone mono" ref={zoneEl}>
          EPI
        </span>
      </div>
    </aside>
  )
}
