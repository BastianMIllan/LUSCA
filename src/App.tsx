import { lazy, Suspense } from 'react'
import { BrowserRouter, HashRouter, Route, Routes } from 'react-router-dom'
import { Shell } from '@/components/shell/Shell'

const Landing = lazy(() => import('@/pages/Landing'))
const Observatory = lazy(() => import('@/pages/Observatory'))
const Agents = lazy(() => import('@/pages/Agents'))
const Node = lazy(() => import('@/pages/Node'))
const Sepia = lazy(() => import('@/pages/Sepia'))
const Earn = lazy(() => import('@/pages/Earn'))
const Docs = lazy(() => import('@/pages/Docs'))
const NotFound = lazy(() => import('@/pages/NotFound'))

function Loading() {
  return (
    <div style={{ height: 'calc(100dvh - var(--bar-h) - var(--status-h))', display: 'grid', placeItems: 'center' }}>
      <span className="label caret">surfacing</span>
    </div>
  )
}

// Static builds (VITE_STATIC=1) use hash routing so deep links work on any static host.
const Router = import.meta.env.VITE_STATIC === '1' ? HashRouter : BrowserRouter

export default function App() {
  return (
    <Router>
      <Routes>
        <Route element={<Shell />}>
          <Route index element={<Suspense fallback={<Loading />}><Landing /></Suspense>} />
          <Route path="live" element={<Suspense fallback={<Loading />}><Observatory /></Suspense>} />
          <Route path="agents" element={<Suspense fallback={<Loading />}><Agents /></Suspense>} />
          <Route path="agents/:id" element={<Suspense fallback={<Loading />}><Agents /></Suspense>} />
          <Route path="node" element={<Suspense fallback={<Loading />}><Node /></Suspense>} />
          <Route path="sepia" element={<Suspense fallback={<Loading />}><Sepia /></Suspense>} />
          <Route path="earn" element={<Suspense fallback={<Loading />}><Earn /></Suspense>} />
          <Route path="docs" element={<Suspense fallback={<Loading />}><Docs /></Suspense>} />
          <Route path="docs/:section" element={<Suspense fallback={<Loading />}><Docs /></Suspense>} />
          <Route path="*" element={<Suspense fallback={<Loading />}><NotFound /></Suspense>} />
        </Route>
      </Routes>
    </Router>
  )
}
