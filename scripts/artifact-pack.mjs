// Turn dist-static/ into a publishable Artifact: page body + same-origin asset files.
// Output: ../artifact/index.html (no doctype/html/head/body — the host adds them) and
//         ../artifact/files.json ({ publishedPath: { from, contentType } }).
import fs from 'node:fs'
import path from 'node:path'

const SRC = path.resolve('dist-static')
const OUT = path.resolve('..', 'artifact')
const html = fs.readFileSync(path.join(SRC, 'index.html'), 'utf8')

const pick = (re) => [...html.matchAll(re)].map((m) => m[0])
const styles = pick(/<link[^>]+rel="stylesheet"[^>]*>/g)
const preloads = pick(/<link[^>]+rel="modulepreload"[^>]*>/g)
const scripts = pick(/<script[^>]+type="module"[^>]*><\/script>/g)

const page = [
  '<title>LUSCA</title>',
  '<meta name="description" content="A live swarm of crawling agents, rendered as a WebGL octopus, replaying a real recorded crawl of the crypto web.">',
  ...styles,
  ...preloads,
  '<div id="root"></div>',
  ...scripts,
  '',
].join('\n')

fs.rmSync(OUT, { recursive: true, force: true })
fs.mkdirSync(OUT, { recursive: true })
fs.writeFileSync(path.join(OUT, 'index.html'), page)

const TYPES = {
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
}
const files = {}
let bytes = 0
const walk = (dir) => {
  for (const name of fs.readdirSync(dir)) {
    const abs = path.join(dir, name)
    const rel = path.relative(SRC, abs).split(path.sep).join('/')
    if (fs.statSync(abs).isDirectory()) walk(abs)
    else if (rel !== 'index.html' && TYPES[path.extname(name)]) {
      files[rel] = { from: abs.split(path.sep).join('/'), contentType: TYPES[path.extname(name)] }
      bytes += fs.statSync(abs).size
    }
  }
}
walk(SRC)
fs.writeFileSync(path.join(OUT, 'files.json'), JSON.stringify(files, null, 2))
console.log(`artifact → ${OUT}\n  ${Object.keys(files).length} files · ${(bytes / 1048576).toFixed(2)} MB`)
