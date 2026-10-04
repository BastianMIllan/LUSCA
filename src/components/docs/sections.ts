// The manual's index. Order = reading order; `n` is the printed section number.
export interface DocSectionMeta {
  n: string
  slug: string
  title: string
  kicker: string
}

export const DOC_SECTIONS: DocSectionMeta[] = [
  { n: '00', slug: 'overview', title: 'Overview', kicker: 'what lusca is · what runs today · what does not yet' },
  { n: '01', slug: 'quickstart', title: 'Quickstart', kicker: 'clone, install, run — two processes, one port each' },
  { n: '02', slug: 'architecture', title: 'Architecture', kicker: 'one node process · four modules · one socket' },
  { n: '03', slug: 'arms', title: 'The arms', kicker: 'eight sectors of the crypto web · seeds · host priors' },
  { n: '04', slug: 'ethics', title: 'Crawler ethics', kicker: 'robots.txt · politeness · opt-out · licenses' },
  { n: '05', slug: 'taste', title: 'Taste', kicker: 'the relevance score, exactly as implemented' },
  { n: '06', slug: 'dedupe', title: 'Dedupe', kicker: 'exact hash · 64-bit simhash · gpu semantic pass' },
  { n: '07', slug: 'sepia', title: 'SEPIA', kicker: 'the model the arms feed · honest about its size' },
  { n: '08', slug: 'neurons', title: 'Neurons & verification', kicker: 'webgpu → benchmark → zone → jobs → spot-check → ink' },
  { n: '09', slug: 'protocol', title: 'Protocol', kicker: 'websocket messages and rest routes' },
  { n: '10', slug: 'economics', title: 'Economics', kicker: 'ink is testnet points · not a token' },
  { n: '11', slug: 'faq', title: 'FAQ & glossary', kicker: 'short answers · the vocabulary' },
]

const SLUGS = new Set(DOC_SECTIONS.map((s) => s.slug))

export function isDocSlug(s: string | undefined): s is string {
  return !!s && SLUGS.has(s)
}

export const sectionId = (slug: string) => `docs-${slug}`
