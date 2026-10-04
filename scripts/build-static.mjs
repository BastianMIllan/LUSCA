// Static build: hash routing + relative asset paths + recorded replay instead of a server.
// Output: dist-static/ (deployable to any static host).
import { build } from 'vite'

process.env.VITE_STATIC = '1'
await build({ build: { outDir: 'dist-static', emptyOutDir: true } })
console.log('\n  static build → dist-static/  (replays public/replay/session.json)\n')
