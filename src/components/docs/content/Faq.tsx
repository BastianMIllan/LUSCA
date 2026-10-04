import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { CRAWL, MODEL, NEURON } from '../facts'
import { C, H3 } from '../ui'

const FAQ: [string, ReactNode][] = [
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
      Yes. Open <Link to="/node">/node</Link> in a browser with WebGPU. Integrated GPUs typically benchmark into EPI; without WebGPU the CPU fallback
      does the same jobs, slower. The loop pauses when the tab is hidden.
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

const GLOSSARY: [string, ReactNode][] = [
  ['arm', 'One of eight sectors of the crypto web (I Governance … VIII Chronicle), with its own seeds, host rules and prior.'],
  ['agent', 'An autonomous crawl loop living on an arm; also called a sucker. Seeks, fetches, parses, tastes, dedupes, stores.'],
  ['taste', <>The crawler’s relevance score in [0, 1]: weighted lexicon hits per 1000 words blended with the host prior. Kept at ≥ {CRAWL.acceptScore}.</>],
  ['frontier', 'The queue of URLs to visit: one max-heap per host per arm, ordered by link priority, capped at 60,000.'],
  ['host prior', 'A fixed per-arm number (0.60–0.90) for seed hosts; 0.50 for admitted hosts. 25% of taste, 20% of link priority.'],
  ['mantle', 'The central process: hub, frontier, coordinator and ledger.'],
  ['SEPIA', 'The model trained on what the arms accept. SEPIA-0 is live (char-MLP); SEPIA-1 and -2 are roadmap.'],
  ['INK', 'Testnet points for verified neuron work. 1 per 100 MFLOP verified, +15% per zone. Not a token.'],
  ['neuron', 'A browser tab or desktop process that runs similarity jobs for the coordinator.'],
  ['zone', 'GPU tier from the matmul benchmark: EPI, MESO, BATHY, ABYSSO, HADAL. Sets job size and the INK multiplier.'],
  ['spot-check', 'Re-computing 4 random rows of a neuron’s result on the CPU before crediting INK.'],
  ['simhash', 'A 64-bit fingerprint of a page’s word 3-shingles. Within 3 bits = near-duplicate.'],
  ['replay', 'A recorded real session the client plays when no server is reachable. Labelled REPLAY.'],
  ['SIM', 'The synthetic feed shown when there is neither a server nor a recording. Not data.'],
]

export function Faq() {
  return (
    <>
      <H3 id="faq-questions" n="11.1">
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

      <H3 id="faq-glossary" n="11.2">
        Glossary
      </H3>
      <dl className="dgloss">
        {GLOSSARY.map(([k, v]) => (
          <div className="dgloss-row" key={k}>
            <dt className="mono">{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
    </>
  )
}
