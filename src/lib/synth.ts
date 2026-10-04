// Last-resort synthetic feed: used only when there is no live server AND no
// recorded replay. The UI labels this mode "SIM" so nobody mistakes it for real data.
import type { AgentInfo, AgentState, DomainInfo, Hello, PageRecord, ServerMsg } from '@shared/protocol'
import { AGENT_NAMES, SECTORS, agentCode, sectorForHost } from '@shared/sectors'

const PATHS: Record<string, string[]> = {
  'gov.uniswap.org': ['/t/temp-check-fee-switch/24011', '/t/uniswap-v4-deployment/23490', '/t/delegate-platform/21240'],
  'governance.aave.com': ['/t/arfc-gho-stability/21370', '/t/aave-v4-roadmap/18899', '/t/chaos-labs-update/11174'],
  'ethresear.ch': ['/t/paths-to-hardening-pbs/18666', '/t/blob-fee-market/19341', '/t/zk-evm-proving/20112'],
  'ethereum-magicians.org': ['/t/eip-7702-set-eoa-code/19923', '/t/rfc-network-upgrade-naming/11977'],
  'docs.chain.link': ['/ccip/architecture', '/vrf/v2-5/overview', '/data-feeds/price-feeds'],
  'docs.uniswap.org': ['/contracts/v4/overview', '/concepts/protocol/hooks'],
  'eips.ethereum.org': ['/EIPS/eip-4844', '/EIPS/eip-1559', '/EIPS/eip-7702'],
  'bips.dev': ['/341/', '/340/', '/32/'],
  'l2beat.com': ['/scaling/projects/arbitrum', '/scaling/projects/base', '/scaling/risk'],
  'en.wikipedia.org': ['/wiki/Proof_of_stake', '/wiki/Stablecoin', '/wiki/Merkle_tree'],
  'rekt.news': ['/euler-rekt/', '/nomad-rekt/', '/ronin-rekt/'],
  'blog.ethereum.org': ['/2024/03/13/dencun-mainnet', '/2025/05/07/pectra-mainnet'],
  'bitcoinops.org': ['/en/newsletters/2025/09/24/', '/en/topics/cluster-mempool/'],
  'vitalik.eth.limo': ['/general/2024/10/14/futures1.html', '/general/2025/02/14/l1scaling.html'],
  'research.lido.fi': ['/t/lido-v3-design/9957', '/t/dual-governance/5032'],
  'blog.trailofbits.com': ['/2025/01/27/fuzzing-solidity/', '/2024/12/10/audit-findings/'],
}
const TERMS = ['rollup', 'validator', 'calldata', 'blob', 'sequencer', 'governance', 'delegate', 'oracle', 'liquidity', 'zk-snark', 'merkle', 'mev', 'taproot', 'staking', 'bridge', 'exploit']

const hosts = Object.keys(PATHS)
let timer: number | null = null

function pick<T>(a: T[]): T {
  return a[Math.floor(Math.random() * a.length)]
}

export function startSynth(dispatch: (m: ServerMsg) => void) {
  if (timer !== null) return
  const now = Date.now()
  const agents: AgentInfo[] = Array.from({ length: 24 }, (_, i) => ({
    id: i, code: agentCode(i % 8, Math.floor(i / 8)), name: AGENT_NAMES[i], sector: i % 8, slot: Math.floor(i / 8),
    state: 'idle', since: now, url: null, host: null, title: null, pages: 0, tokens: 0, rejected: 0, errors: 0,
    lastScore: null, origin: 'genesis', owner: null,
  }))
  const domains: DomainInfo[] = hosts.map((h) => ({
    host: h, sector: sectorForHost(h, 5), pages: 3 + Math.floor(Math.random() * 30), tokens: 0, frontier: 20 + Math.floor(Math.random() * 200),
    avgScore: 0.7, firstSeen: now, discovered: false,
  }))
  const stats = {
    pages: 412, tokens: 1.9e6, bytes: 4.1e7, domains: hosts.length, frontier: 5310, rejected: 140, dupes: 22, errors: 9,
    agentsActive: 24, agentsTotal: 24, pagesPerMin: 41, tokensPerMin: 190000, uptime: 3600,
    neurons: 0, gflops: 0, jobsDone: 0, jobsVerified: 0, inkIssued: 0,
  }
  const hello: Hello = {
    t: 'hello', mode: 'replay', serverTime: now, agents, stats,
    sectors: SECTORS.map((s) => ({ id: s.id, pages: [61, 58, 49, 37, 44, 66, 41, 56][s.id], tokens: 0, frontier: 600, agents: 3 })),
    domains, recent: [], traces: [], loss: [], samples: [], neurons: [],
    model: { name: 'SEPIA-0', params: 187104, arch: 'char-MLP · ctx 16 · emb 24 · hidden 384 · tanh', vocab: 96, step: 0, loss: 0, val: null, corpusChars: 0, stepsPerSec: 0 },
  }
  dispatch(hello)
  const order: AgentState[] = ['seek', 'fetch', 'parse', 'taste', 'dedupe', 'store']
  const next = agents.map((_, i) => now + 400 + i * 260)
  const phase = agents.map(() => 0)
  let step = 0
  let loss = 4.56
  timer = window.setInterval(() => {
    const t = Date.now()
    agents.forEach((a, i) => {
      if (t < next[i]) return
      let st = order[phase[i]]
      if (st === 'store' && Math.random() < 0.22) st = 'reject'
      if (st === 'seek') {
        const sameSector = hosts.filter((h) => sectorForHost(h, 5) === a.sector)
        const host = sameSector.length ? pick(sameSector) : pick(hosts)
        a.host = host
        a.url = `https://${host}${pick(PATHS[host])}?v=${Math.floor(Math.random() * 1e6)}`
        const slug = a.url.split('?')[0].split('/').filter(Boolean).pop() ?? host
        a.title = slug.replace(/[-_]+/g, ' ').replace(/\.html?$/, '').replace(/^\d+$/, `${host} thread`)
      }
      a.state = st
      a.since = t
      dispatch({ t: 'agent', agent: { ...a } })
      dispatch({ t: 'trace', trace: { agentId: a.id, ts: t, step: st, msg: `${st} ${a.host ?? ''}` } })
      if (st === 'parse' && a.url) {
        dispatch({
          t: 'discover', agentId: a.id, from: a.url, total: 12, ts: t,
          picks: Array.from({ length: 4 }, () => {
            const h = Math.random() < 0.8 ? a.host! : pick(hosts)
            return { url: `https://${h}${pick(PATHS[h])}#${Math.random().toString(36).slice(2, 7)}`, score: Math.random(), why: 'synthetic' }
          }),
        })
      }
      if (st === 'store' && a.url && a.host) {
        a.pages++
        stats.pages++
        const tokens = 300 + Math.floor(Math.random() * 3000)
        stats.tokens += tokens
        a.tokens += tokens
        a.lastScore = 0.5 + Math.random() * 0.5
        const sec = hello.sectors[sectorForHost(a.host, a.sector)]
        if (sec) {
          sec.pages++
          sec.tokens += tokens
        }
        if (stats.pages % 10 === 0) dispatch({ t: 'stats', stats: { ...stats }, sectors: hello.sectors.map((x) => ({ ...x })) })
        const page: PageRecord = {
          id: String(t + i), url: a.url, host: a.host, title: a.title ?? a.host, sector: sectorForHost(a.host, a.sector), agentId: a.id,
          depth: 2, score: 0.5 + Math.random() * 0.5, tokens, bytes: 90000, links: 40, simhash: '0', terms: [pick(TERMS), pick(TERMS)],
          excerpt: 'synthetic page', ts: t,
        }
        dispatch({ t: 'page', page })
      }
      if (st === 'reject' && a.url && a.host) {
        a.rejected++
        a.lastScore = 0.1 + Math.random() * 0.24
        stats.rejected++
        dispatch({ t: 'reject', agentId: a.id, url: a.url, host: a.host, reason: `dropped — low relevance ${a.lastScore.toFixed(2)} (needs 0.35)`, score: a.lastScore, ts: t })
      }
      const dwell: Record<string, number> = { seek: 300, fetch: 900, parse: 450, taste: 600, dedupe: 350, store: 500, reject: 500 }
      next[i] = t + (dwell[st] ?? 400) * (0.6 + Math.random() * 0.8)
      phase[i] = st === 'store' || st === 'reject' ? 0 : phase[i] + 1
    })
    step += 3
    loss = Math.max(1.6, loss - 0.004 + (Math.random() - 0.5) * 0.01)
    if (step % 75 === 0) {
      dispatch({ t: 'loss', point: { step, loss, val: null, tokens: step * 64, ts: t }, model: { ...hello.model, step, loss } })
    }
  }, 50)
}

export function stopSynth() {
  if (timer !== null) window.clearInterval(timer)
  timer = null
}
