import { Link } from 'react-router-dom'
import { SECTORS } from '@shared/sectors'
import { fmtInt } from '@/lib/format'
import { CRAWL, MODEL } from '../facts'
import { C, Callout, H3, Table } from '../ui'

const MAP: [string, string, string, string][] = [
  ['8 arms', 'sectors', 'Eight slices of the crypto web, each with its own seed pages, host rules and relevance prior.', 'shared/sectors.ts'],
  ['suckers', 'agents', 'Autonomous crawl loops living on an arm. A sucker tastes what it touches: every page is relevance-scored before it is kept.', 'server/crawler/crawler.ts'],
  ['mantle', 'coordinator + hub', 'The central process: frontier, politeness tables, neuron jobs, the INK ledger and the socket that fans events out.', 'server/index.ts · server/http.ts · server/neurons/'],
  ['ink · sepia', 'SEPIA', 'The language model trained on what the arms bring back. Sepia is cephalopod ink.', 'server/trainer/'],
  ['neurons', 'GPUs', 'Browser tabs (WebGPU) or desktop processes that do verifiable work for the crawl and receive INK.', 'src/lib/gpu/ · server/neurons/'],
  ['depth', 'tiers (zones)', 'GPU classes from a 10-second matmul benchmark, named after ocean layers: EPI · MESO · BATHY · ABYSSO · HADAL.', 'ZONES in shared/protocol.ts'],
]

type Status = 'live' | 'next' | 'research'
const STATUS: [string, Status, string][] = [
  [`${CRAWL.defaultAgents} genesis agents (3 per arm) fetching live pages, robots.txt honored, identified as LuscaBot`, 'live', 'server/crawler'],
  ['Relevance scoring against a weighted lexicon, exact-hash and 64-bit SimHash dedupe', 'live', 'lexicon.ts · simhash.ts'],
  ['Append-only dataset with url + host provenance on every line', 'live', 'server/data/dataset.jsonl'],
  [`${MODEL.name}: a ${fmtInt(MODEL.params)}-parameter character MLP, trained continuously on CPU, checkpointed`, 'live', 'server/trainer'],
  ['WebGPU detection, GEMM benchmark, zone assignment, semantic-dedupe jobs, CPU spot-check, INK ledger', 'live', 'src/lib/gpu · server/neurons'],
  ['Replay of a recorded real session when no server is reachable; a labelled SIM feed as last resort', 'live', 'src/lib/live.ts'],
  ['License-aware dataset export: exclude non-commercial hosts from commercial licenses', 'next', 'not built'],
  ['SEPIA-1: GPT-style decoder (~124M params) trained by BATHY+ neurons', 'next', 'not started'],
  ['Stronger verification: redundancy, canaries, proof-of-inference, attestation', 'research', 'design only'],
  ['SEPIA-2: decentralized, low-communication training (DiLoCo-style)', 'research', 'design only'],
]

export function Overview() {
  return (
    <>
      <p className="dlead">
        LUSCA is a crawler swarm, a dataset, a language model and a compute network, running in one Node process you can start on a laptop. It reads a
        narrow slice of the public web — DAO forums, protocol research, developer docs, standards, market dashboards, wikis, security write-ups and
        core-dev news — keeps the pages that score as crypto-relevant, and trains a small model on them while you watch.
      </p>
      <p>
        Users can attach a GPU from a browser tab. It does real side work for the crawl — semantic near-duplicate search over page vectors — and the
        coordinator re-computes part of every answer on the CPU before it credits <b>INK</b>, a testnet points balance. Every fetch, score, rejection,
        training step and verdict is broadcast as it happens. The Live page animates nothing that did not happen.
      </p>

      <H3 id="overview-octopus" n="0.1">
        The octopus, mapped
      </H3>
      <p>
        Lusca is the giant octopus of Bahamian blue-hole legend. The metaphor is load-bearing: two-thirds of an octopus’s neurons sit in its arms, and
        each arm tastes, decides and grabs on its own. LUSCA’s agents work the same way — each one picks its next URL, fetches, scores and keeps or
        drops a page without asking a central planner.
      </p>
      <Table label="Octopus to system mapping">
        <thead>
          <tr>
            <th>creature</th>
            <th>system</th>
            <th>what it does</th>
            <th>code</th>
          </tr>
        </thead>
        <tbody>
          {MAP.map(([a, b, c, d]) => (
            <tr key={a}>
              <td className="mono strong">{a}</td>
              <td className="mono">{b}</td>
              <td>{c}</td>
              <td className="mono dim small">{d}</td>
            </tr>
          ))}
        </tbody>
      </Table>

      <H3 id="overview-status" n="0.2">
        Real today vs roadmap
      </H3>
      <p>
        The project is on testnet. “Live” below means the code exists in this repository and runs when you start the server. Everything else is labelled
        for what it is.
      </p>
      <Table label="Implementation status">
        <thead>
          <tr>
            <th>capability</th>
            <th>status</th>
            <th>where</th>
          </tr>
        </thead>
        <tbody>
          {STATUS.map(([what, st, where]) => (
            <tr key={what}>
              <td>{what}</td>
              <td>
                <span className={`tag ${st === 'live' ? 'hot' : st === 'next' ? 'solid' : ''}`}>{st}</span>
              </td>
              <td className="mono dim small">{where}</td>
            </tr>
          ))}
        </tbody>
      </Table>

      <H3 id="overview-not" n="0.3">
        What it is not
      </H3>
      <ul className="dlist">
        <li>
          <b>Not a general web crawler.</b> It starts from {SECTORS.reduce((n, s) => n + s.seeds.length, 0)} seed pages on 8 arms and admits at most{' '}
          {CRAWL.maxAdmittedHosts} new hosts per process. It does not render JavaScript.
        </li>
        <li>
          <b>Not a useful assistant.</b> {MODEL.name} has {fmtInt(MODEL.params)} parameters and a {MODEL.ctx}-character memory. It produces
          crypto-flavoured babble. That is the honest output of a model this size.
        </li>
        <li>
          <b>Not a token.</b> INK is a number in <C>ledger.json</C> on the operator’s server. It is not transferable, not a security and carries no promise
          of payment. See <Link to="/docs/economics">10 · economics</Link>.
        </li>
        <li>
          <b>Not decentralized yet.</b> One coordinator issues jobs, verifies results and keeps the ledger. Users trust that operator.
        </li>
      </ul>

      <Callout kind="honest">
        SEPIA-0 exists to prove the loop closes in public — crawl → clean → train → sample, continuously, with the loss curve on screen. It is not the
        product. The dataset and the verification machinery are.
      </Callout>
    </>
  )
}
