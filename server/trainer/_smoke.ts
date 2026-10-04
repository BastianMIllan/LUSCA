// End-to-end smoke test for the SEPIA-0 trainer.
// Run: npx tsx server/trainer/_smoke.ts [seconds=60] [--keep]
//
// 1. Fetches a handful of crypto Wikipedia articles as plain text (polite UA,
//    sequential); falls back to a built-in paragraph set when offline.
// 2. Writes half of the documents to <tmp>/dataset.jsonl (exercises the reload
//    path) and feeds the other half through feed() (the crawler path).
// 3. Trains for N seconds while measuring main-thread event-loop lag, prints
//    the loss trajectory, a periodic sample and a generate() result.
// 4. stop() → checkpoint; a second trainer on the same dir must resume from it.
// Exits non-zero if the model did not learn or the checkpoint did not resume.
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import type { LossPoint, ServerMsg } from '../../shared/protocol.ts'
import { createTrainer } from './trainer.ts'

const args = process.argv.slice(2)
const SECONDS = Number(args.find((a) => /^\d+$/.test(a)) ?? 60)
const KEEP = args.includes('--keep')
const UA = 'LUSCA-SEPIA-smoke/0.1 (char-LM trainer test; low volume)'

const TITLES = [
  'Ethereum',
  'Bitcoin',
  'Smart_contract',
  'Decentralized_finance',
  'Proof_of_stake',
  'Decentralized_autonomous_organization',
  'Stablecoin',
  'Blockchain',
  'Cryptocurrency',
  'Zero-knowledge_proof',
  'Non-fungible_token',
  'Cryptographic_hash_function',
  'Lightning_Network',
]

async function fetchArticle(title: string, attempt = 0): Promise<string | null> {
  const url =
    'https://en.wikipedia.org/w/api.php?action=query&prop=extracts&explaintext=1&format=json&formatversion=2&redirects=1&titles=' +
    encodeURIComponent(title)
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15_000) })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const j = (await res.json()) as { query?: { pages?: { extract?: string }[] } }
    const text = j.query?.pages?.[0]?.extract
    return typeof text === 'string' && text.length > 1000 ? text : null
  } catch {
    if (attempt >= 1) return null
    await new Promise((r) => setTimeout(r, 1500))
    return fetchArticle(title, attempt + 1)
  }
}

const FALLBACK = [
  'The validator signs an attestation for the head of the chain every epoch, and the beacon chain rewards honest participation.',
  'A rollup posts compressed transaction data to Ethereum and proves that the new state root follows from the old one.',
  'Liquidity providers deposit two tokens into a pool and earn a share of the swap fees in proportion to their stake.',
  'The bridge locks tokens on the source chain and mints a wrapped representation on the destination chain.',
  'Bitcoin miners compete to find a block hash below the difficulty target, and the longest valid chain wins.',
  'Proposal: reduce the quorum threshold for governance votes so that delegates can pass routine parameter changes.',
  'EIP-4844 introduces blob-carrying transactions that make data availability cheaper for layer two networks.',
  'The DAO treasury is controlled by token holders who vote on grants, upgrades and risk parameters.',
  'Zero-knowledge proofs let a prover convince a verifier that a statement is true without revealing the witness.',
  'Stablecoins are tokens designed to track the value of a fiat currency, backed by reserves or by overcollateralized loans.',
  'Smart contracts are programs stored on a blockchain that run when predetermined conditions are met.',
  'Slashing penalizes validators who sign conflicting blocks, which makes attacks on proof of stake expensive.',
]

function fallbackCorpus(chars: number): string[] {
  const docs: string[] = []
  let seed = 7
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296)
  let total = 0
  while (total < chars) {
    let d = ''
    while (d.length < 2000) d += FALLBACK[Math.floor(rnd() * FALLBACK.length)] + (rnd() < 0.2 ? '\n\n' : ' ')
    docs.push(d)
    total += d.length
  }
  return docs
}

/** Split an article into ~2 KB documents on paragraph boundaries. */
function chunk(text: string): string[] {
  const paras = text.split(/\n+/).filter((p) => p.trim().length > 0)
  const out: string[] = []
  let cur = ''
  for (const p of paras) {
    cur += (cur ? '\n' : '') + p
    if (cur.length > 2000) {
      out.push(cur)
      cur = ''
    }
  }
  if (cur.length > 200) out.push(cur)
  return out
}

async function main() {
  const dir = await mkdtemp(path.join(tmpdir(), 'lusca-sepia-smoke-'))
  console.log(`dataDir: ${dir}`)

  // ── corpus ──
  let docs: string[] = []
  for (const t of TITLES) {
    const a = await fetchArticle(t)
    if (a) {
      docs.push(...chunk(a))
      console.log(`fetched ${t}: ${a.length} chars`)
    } else console.log(`fetch failed: ${t}`)
    await new Promise((r) => setTimeout(r, 300))
  }
  if (docs.reduce((s, d) => s + d.length, 0) < 100_000) {
    console.log('using built-in fallback corpus')
    docs = fallbackCorpus(400_000)
  }
  const total = docs.reduce((s, d) => s + d.length, 0)
  console.log(`corpus: ${docs.length} docs, ${(total / 1000).toFixed(0)} KB`)
  const half = Math.floor(docs.length / 2)
  await writeFile(
    path.join(dir, 'dataset.jsonl'),
    docs
      .slice(0, half)
      .map((text, i) => JSON.stringify({ id: `d${i}`, url: `https://example.test/${i}`, text }))
      .join('\n') + '\n',
  )

  // ── train ──
  const points: LossPoint[] = []
  const samples: { step: number; text: string }[] = []
  const emit = (m: ServerMsg) => {
    if (m.t === 'loss') points.push(m.point)
    else if (m.t === 'sample') samples.push({ step: m.step, text: m.text })
  }
  const trainer = createTrainer({ dataDir: dir, emit })

  const pre = await trainer.generate('The validator ', 60, 0.8)
  console.log(`\ngenerate before start (${pre.ms} ms): ${JSON.stringify(pre.text)}`)
  console.log(`info before start: ${JSON.stringify(trainer.info())}`)

  // Event-loop lag probe: a 10 ms interval; lag = how late each tick fires.
  // (On Windows the timer quantum is ~15.6 ms, so an idle process already
  // shows ~5 ms mean "lag" — hence the baseline measured before start().)
  let maxLag = 0
  let lagSum = 0
  let lagN = 0
  let last = performance.now()
  const probe = setInterval(() => {
    const now = performance.now()
    const lag = Math.max(0, now - last - 10)
    maxLag = Math.max(maxLag, lag)
    lagSum += lag
    lagN++
    last = now
  }, 10)
  await new Promise((r) => setTimeout(r, 2000))
  const baseline = { max: maxLag, mean: lagSum / Math.max(1, lagN) }
  maxLag = lagSum = lagN = 0

  trainer.start()
  for (const d of docs.slice(half)) trainer.feed(d)

  const t0 = Date.now()
  while (Date.now() - t0 < SECONDS * 1000) {
    await new Promise((r) => setTimeout(r, 5000))
    const i = trainer.info()
    console.log(
      `t=${((Date.now() - t0) / 1000).toFixed(0)}s step=${i.step} loss=${i.loss.toFixed(3)} val=${i.val?.toFixed(3) ?? '—'} ` +
        `sps=${i.stepsPerSec} corpus=${i.corpusChars}`,
    )
  }
  clearInterval(probe)

  const g = await trainer.generate('Ethereum is ', 200, 0.8)
  console.log(`\ngenerate after training (${g.ms} ms):\n${g.text}\n`)

  console.log('loss trajectory (step: train / val):')
  const stride = Math.max(1, Math.floor(points.length / 24))
  for (let k = 0; k < points.length; k += stride) {
    const p = points[k]
    console.log(`  ${String(p.step).padStart(5)}: ${p.loss.toFixed(3)}${p.val !== null ? ` / ${p.val.toFixed(3)}` : ''}`)
  }
  const vals = points.filter((p) => p.val !== null)
  console.log(`val points: ${vals.map((p) => `${p.step}:${p.val!.toFixed(3)}`).join(' ')}`)
  if (samples.length) console.log(`\nsample @ step ${samples[samples.length - 1].step}:\n${samples[samples.length - 1].text}\n`)
  console.log(
    `main-thread event-loop lag while training: max ${maxLag.toFixed(1)} ms, mean ${(lagSum / Math.max(1, lagN)).toFixed(2)} ms ` +
      `(idle baseline: max ${baseline.max.toFixed(1)} ms, mean ${baseline.mean.toFixed(2)} ms)`,
  )

  const hist = trainer.lossHistory()
  const infoA = trainer.info()
  console.log(`lossHistory(): ${hist.length} points, samples(): ${trainer.samples().length}`)

  await trainer.stop()
  const ck = await stat(path.join(dir, 'sepia.ckpt'))
  console.log(`checkpoint: ${ck.size} bytes`)

  // ── resume ──
  const points2: LossPoint[] = []
  const trainer2 = createTrainer({
    dataDir: dir,
    emit: (m) => {
      if (m.t === 'loss') points2.push(m.point)
    },
  })
  trainer2.start()
  const t1 = Date.now()
  while (Date.now() - t1 < 20_000 && points2.length < 3) await new Promise((r) => setTimeout(r, 250))
  const infoB = trainer2.info()
  console.log(
    `resumed trainer: first new step=${points2[0]?.step ?? '—'} loss=${points2[0]?.loss.toFixed(3) ?? '—'} ` +
      `(saved step ${infoA.step}, loss ${infoA.loss.toFixed(3)}), history=${trainer2.lossHistory().length}, corpus=${infoB.corpusChars}`,
  )
  await trainer2.stop()

  // ── verdict ──
  const first = points[0]?.loss ?? NaN
  const tail = points.slice(-4)
  const end = tail.reduce((s, p) => s + p.loss, 0) / Math.max(1, tail.length)
  const resumedOk = points2.length > 0 && points2[0].step > infoA.step && points2[0].loss < first - 0.5
  const learned = end < 3.0 && end < first - 1.0
  console.log(`\nfirst loss ${first.toFixed(3)} → last ${end.toFixed(3)} (ln 96 = ${Math.log(96).toFixed(3)})`)
  console.log(`${learned ? 'PASS' : 'FAIL'} learning   ${resumedOk ? 'PASS' : 'FAIL'} resume   params=${infoA.params}`)
  if (!KEEP) await rm(dir, { recursive: true, force: true })
  process.exit(learned && resumedOk ? 0 : 1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
