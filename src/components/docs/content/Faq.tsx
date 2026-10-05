import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { CRAWL, MODEL, NEURON } from '../facts'
import { C, H3 } from '../ui'
import { TERMS, TERM_ORDER } from '../glossary'

const FAQ: [string, ReactNode][] = [
  [
    'How do I start earning?',
    <>
      Open <Link to="/node">Start earning</Link> in a browser with WebGPU and follow the steps. LUSCA detects your GPU, runs a 10-second benchmark that
      sets your tier, then sends it jobs. Every job the server checks and accepts earns INK. No install, no account, no signature.
    </>,
  ],
  [
    'Is it really crawling?',
    <>
      Yes. With the server running, every agent trace is a real HTTP request to a real host, and every stored page is in <C>dataset.jsonl</C> with its
      URL. If the site you are looking at has no server behind it, the status bar says <C>REPLAY</C> (a recorded real session) or <C>SIM</C>{' '}
      (synthetic) instead of <C>LIVE</C>.
    </>,
  ],
  [
    'Why an octopus?',
    <>
      Two-thirds of an octopus’s neurons are in its arms; each arm tastes and acts with little central control. That is the agent design: eight
      sectors, independent loops, a thin coordinator. Lusca is the giant octopus of Bahamian blue-hole folklore.
    </>,
  ],
  [
    'Does it respect robots.txt?',
    <>
      Yes — fetched per origin before any page, cached {CRAWL.robotsTtlMin} minutes, re-checked on every cross-origin redirect, Crawl-delay honored,
      meta robots and X-Robots-Tag honored. If robots.txt cannot be fetched (5xx, 429, timeout) the host is skipped for {CRAWL.robotsPauseMin} minutes
      rather than assumed open. Details in <Link to="/docs/ethics">04</Link>.
    </>,
  ],
  [
    'How do I keep it off my site?',
    <>
      <C>User-agent: LuscaBot</C> + <C>Disallow: /</C> in robots.txt. Effective within an hour on a running crawler.
    </>,
  ],
  [
    'Can I run it on a laptop?',
    <>
      Yes. Node 20+, no database, no GPU. The trainer is capped at {Math.round(MODEL.duty * 100)}% of one core; the crawler is mostly network wait.
      Everything lands in <C>server/data</C>.
    </>,
  ],
  [
    'Can my laptop be a neuron?',
    <>
      Yes. Open <Link to="/node">Start earning</Link> in a browser with WebGPU. Integrated GPUs usually land in the EPI tier; without WebGPU the CPU
      fallback does the same jobs, slower. The loop pauses when the tab is hidden.
    </>,
  ],
  [
    'Is my wallet safe?',
    <>
      LUSCA reads your public address to attribute INK and nothing else. It never requests a signature, a transaction or an approval. The flip side:
      an address proves nothing, so anyone can type yours.
    </>,
  ],
  [
    'What happens offline?',
    <>
      The site replays a recorded real crawl (<C>REPLAY</C>) or, with no recording, a labelled synthetic feed (<C>SIM</C>). A neuron without a server
      runs LOCAL jobs on real crawled text and shows an <i>unverified</i> INK estimate that is never sent or credited.
    </>,
  ],
  [
    'What does my GPU actually compute?',
    <>
      Cosine similarity between the newest page vectors and a block of the corpus, returning the best match per row —{' '}
      <C>2 · rows · cols · 256</C> FLOPs per job. Matches ≥ {NEURON.dupThreshold} become duplicate flags.
    </>,
  ],
  [
    'Can I cheat?',
    <>
      Random or partial answers fail the spot-check and three failures drop the neuron. Several weaker points are open and listed plainly in{' '}
      <Link to="/docs/neurons">08.7</Link>. INK is testnet points; there is nothing to win.
    </>,
  ],
  [
    'Is INK money?',
    <>
      No. Testnet points in a JSON file. Not a token, not a security, no promise of payment. See <Link to="/docs/economics">10</Link>.
    </>,
  ],
  [
    'Why are SEPIA’s samples gibberish?',
    <>
      {MODEL.params.toLocaleString('en-US')} parameters and a {MODEL.ctx}-character memory. It learns spelling and vocabulary, not facts. Watching the
      gibberish improve is the point of SEPIA-0.
    </>,
  ],
  [
    'Does it render JavaScript?',
    <>
      No. It reads server-rendered HTML. Pages with fewer than {CRAWL.minWords} readable words are dropped as probably client-rendered, which is why the
      seeds are forum, docs and wiki pages.
    </>,
  ],
  [
    'Where is the data and can I use it?',
    <>
      <C>server/data/dataset.jsonl</C>, one JSON object per accepted page with its URL and host. You can read your own instance’s file. Reuse is subject
      to each source’s license — some sources forbid commercial use (<Link to="/docs/ethics">04.7</Link>).
    </>,
  ],
]

// Plain terms first (the same wording every page uses), then the technical vocabulary.
const PLAIN: [string, ReactNode][] = TERM_ORDER.map((k) => [TERMS[k].term, TERMS[k].def])

const TECHNICAL: [string, ReactNode][] = [
  ['zone', 'The name the code and API use for a tier (ZONES in shared/protocol.ts). Sets job size and the INK multiplier: +15% per tier.'],
  ['INK rate', '1 INK per 100 MFLOP of checked work, +15% per tier, at least 0.01 per accepted job.'],
  ['sucker', 'Another name for an agent, from the octopus metaphor.'],
  ['frontier', 'The queue of URLs to visit: one max-heap per host per arm, ordered by link priority, capped at 60,000.'],
  ['host prior', 'A fixed per-arm number (0.60–0.90) for seed hosts; 0.50 for admitted hosts. 25% of the taste score, 20% of link priority.'],
  ['mantle', 'The central process: hub, frontier, coordinator and ledger.'],
  ['spot-check', 'Re-computing 4 random rows of a neuron’s result on the CPU before crediting INK.'],
  ['simhash', 'A 64-bit fingerprint of a page’s word 3-shingles. Within 3 bits = near-duplicate.'],
  ['replay', 'A recorded real session the client plays when no server is reachable. Labelled REPLAY.'],
  ['SIM', 'The synthetic feed shown when there is neither a server nor a recording. Not data.'],
]

export function Faq() {
  return (
    <>
      <H3 id="faq-glossary" n="11.1">
        Glossary
      </H3>
      <p>The seven terms every page uses, in plain words:</p>
      <dl className="dgloss dgloss-plain">
        {PLAIN.map(([k, v]) => (
          <div className="dgloss-row" key={k}>
            <dt className="mono">{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      <p>Technical vocabulary used in this manual and the code:</p>
      <dl className="dgloss">
        {TECHNICAL.map(([k, v]) => (
          <div className="dgloss-row" key={k}>
            <dt className="mono">{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>

      <H3 id="faq-questions" n="11.2">
        Questions
      </H3>
      <dl className="dfaq">
        {FAQ.map(([q, a], i) => (
          <div className="dfaq-row" key={q}>
            <dt>
              <span className="num dfaq-n">Q{String(i + 1).padStart(2, '0')}</span>
              {q}
            </dt>
            <dd>{a}</dd>
          </div>
        ))}
      </dl>
    </>
  )
}
