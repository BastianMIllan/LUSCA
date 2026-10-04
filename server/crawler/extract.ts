// HTML → { title, clean text, links } with node-html-parser.
import { parse, NodeType, type HTMLElement, type Node, type TextNode } from 'node-html-parser'

export interface RawLink {
  url: string // absolute http(s), fragment stripped
  text: string // anchor text (collapsed, ≤ 120 chars)
}

export interface Extracted {
  title: string
  text: string // paragraphs separated by \n
  words: number
  links: RawLink[]
  canonical: string | null
  noindex: boolean
  nofollow: boolean
}

const PARSE_OPTS = {
  comment: false,
  // Keep elements whose closing tag is missing (e.g. an unclosed <div class="markdown-body">)
  // instead of dropping them and lifting their children — otherwise main-content selectors miss.
  parseNoneClosedTags: true,
  // false = drop the element's contents entirely (no raw text kept)
  blockTextElements: { script: false, style: false, noscript: false, template: false },
}

/** Chrome / boilerplate removed before text extraction (links are collected first). */
const JUNK = [
  'script', 'style', 'noscript', 'template', 'svg', 'canvas', 'nav', 'header', 'footer', 'aside', 'form', 'iframe',
  'button', 'select', 'dialog', '[role="navigation"]', '[role="banner"]', '[role="contentinfo"]', '[aria-hidden="true"]',
  '.navbox', '.vertical-navbox', '#toc', '.toc', '.mw-editsection', 'sup.reference', '.reflist', '.mw-references-wrap', 'ol.references',
  '.noprint', '.catlinks', '#catlinks', '.printfooter', '.mw-jump-link', '.hatnote', '.ambox', '.sistersitebox',
  '.sr-only', '.visually-hidden', '.screen-reader-text', '.skip-link', '.breadcrumb', '.breadcrumbs',
  '.cookie-banner', '#cookie-banner', '.crawler-post-meta', '.crawler-linkback-list',
  '.sidebar', '.share', '.social-share', '.newsletter-signup', '.theme-doc-toc-mobile', '.table-of-contents',
].join(', ')

/**
 * Main-content candidates in preference order. Each selector may match several
 * elements (Discourse posts, article cards) — their texts are joined.
 */
const MAIN = [
  '.cooked',
  '.crawler-post .post',
  '#mw-content-text',
  '.markdown-body',
  'article',
  'main',
  '[role="main"]',
  '.post-content',
  '.entry-content',
  '.article-content',
  '.theme-doc-markdown',
  '.rst-content',
  '#content',
  '#main-outlet',
  '.content',
]

/** Zero-width space (U+200B) or BOM (U+FEFF); built from char codes to keep the source ASCII. */
const ZERO_WIDTH = new RegExp(`[${String.fromCharCode(0x200b)}${String.fromCharCode(0xfeff)}]`, 'g')

function collapse(s: string): string {
  // JS \s already covers NBSP and the Unicode line/paragraph separators.
  return s.replace(ZERO_WIDTH, '').replace(/\s+/g, ' ').trim()
}

/** structuredText → clean paragraphs: collapse runs of spaces, drop empty and repeated lines. */
function cleanText(raw: string): string {
  const out: string[] = []
  let prev = ''
  for (const line of raw.split(/\n+/)) {
    // Drop 160+ char unbroken runs (base64 blobs, minified code, giant URLs): they are
    // noise for the corpus and pathological for BPE tokenization.
    const l = collapse(line.replace(/\S{160,}/g, ' '))
    if (!l || l === prev) continue
    out.push(l)
    prev = l
  }
  return out.join('\n')
}

function textOf(el: HTMLElement): string {
  try {
    return cleanText(el.structuredText)
  } catch {
    return cleanText(el.text)
  }
}

/** Drop matches that are nested inside another match (avoid double text). */
function topLevel(els: HTMLElement[]): HTMLElement[] {
  if (els.length < 2) return els
  const set = new Set(els)
  return els.filter((el) => {
    let p = el.parentNode as HTMLElement | null
    while (p) {
      if (set.has(p)) return false
      p = p.parentNode as HTMLElement | null
    }
    return true
  })
}

const TITLE_SEP = /\s+[|\-–—·•»]\s+/g

/** Trim one trailing site suffix: "Ethereum - Wikipedia" → "Ethereum". */
export function cleanTitle(raw: string): string {
  let t = collapse(raw)
  const seps = [...t.matchAll(TITLE_SEP)]
  if (seps.length > 0) {
    const last = seps[seps.length - 1]
    const idx = last.index ?? -1
    const tail = t.slice(idx + last[0].length)
    const head = t.slice(0, idx)
    if (idx > 0 && tail.length <= 40 && head.length >= 6) t = head
  }
  return t.length > 160 ? t.slice(0, 159).trimEnd() + '…' : t
}

/** Iterative (no recursion-depth risk on pathological nesting) whitespace collapse of text nodes. */
function collapseTextNodes(root: Node): void {
  const stack: Node[] = [root]
  while (stack.length) {
    const n = stack.pop() as Node
    for (const c of n.childNodes) {
      if (c.nodeType === NodeType.TEXT_NODE) {
        const t = c as TextNode
        const raw = t.rawText
        if (/[\n\r\t\f]|\s\s/.test(raw)) t.rawText = raw.replace(/\s+/g, ' ')
      } else if (c.nodeType === NodeType.ELEMENT_NODE) {
        stack.push(c)
      }
    }
  }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function metaContent(root: HTMLElement, sel: string): string {
  const v = root.querySelector(sel)?.getAttribute('content')
  return v ? collapse(v) : ''
}

export function extract(rawHtml: string, baseUrl: string): Extracted {
  // node-html-parser keeps a doctype / XML prolog as a text node; drop them up front.
  const html = rawHtml.replace(/^\s*(<\?xml[^>]*>\s*)?(<!doctype[^>]*>)?/i, '')
  const root = parse(html, PARSE_OPTS)

  // <base href> changes how relative links resolve.
  let base = baseUrl
  const baseHref = root.querySelector('base[href]')?.getAttribute('href')
  if (baseHref) {
    try {
      base = new URL(baseHref, baseUrl).toString()
    } catch {
      /* ignore bad base */
    }
  }

  // Meta robots (only the generic "robots" and our own bot name apply to us).
  let noindex = false
  let nofollow = false
  for (const m of root.querySelectorAll('meta[name]')) {
    const name = (m.getAttribute('name') ?? '').toLowerCase()
    if (name !== 'robots' && name !== 'luscabot') continue
    const c = (m.getAttribute('content') ?? '').toLowerCase()
    if (c.includes('noindex') || c.includes('none')) noindex = true
    if (c.includes('nofollow') || c.includes('none')) nofollow = true
  }

  let canonical: string | null = null
  const canonHref = root.querySelector('link[rel="canonical"]')?.getAttribute('href')
  if (canonHref) {
    try {
      canonical = new URL(canonHref, base).toString()
    } catch {
      canonical = null
    }
  }

  // Title: og:title → twitter:title → <title> → first <h1>.
  const og = metaContent(root, 'meta[property="og:title"]') || metaContent(root, 'meta[name="twitter:title"]')
  const docTitle = collapse(root.querySelector('title')?.text ?? '')
  let title = cleanTitle(og || docTitle)
  if (!title) title = cleanTitle(root.querySelector('h1')?.text ?? '')

  // Links are collected BEFORE chrome removal: docs sidebars and forum topic
  // lists live in <nav>/<aside>, and they are exactly what a crawler needs.
  const linkMap = new Map<string, string>()
  for (const a of root.querySelectorAll('a[href]')) {
    if (linkMap.size >= 3000) break
    const href = (a.getAttribute('href') ?? '').trim()
    if (!href || href.startsWith('#') || /^(mailto|javascript|tel|data):/i.test(href)) continue
    let abs: URL
    try {
      abs = new URL(href, base)
    } catch {
      continue
    }
    if (abs.protocol !== 'http:' && abs.protocol !== 'https:') continue
    abs.hash = ''
    const url = abs.toString()
    let text = collapse(a.text)
    if (!text) text = collapse(a.getAttribute('title') ?? a.getAttribute('aria-label') ?? '')
    if (text.length > 120) text = text.slice(0, 119).trimEnd() + '…'
    const prev = linkMap.get(url)
    if (prev === undefined || text.length > prev.length) linkMap.set(url, text)
  }
  const links: RawLink[] = [...linkMap].map(([url, text]) => ({ url, text }))

  // Strip chrome, then pick the main content block.
  for (const el of root.querySelectorAll(JUNK)) {
    try {
      el.remove()
    } catch {
      /* already detached */
    }
  }
  // Code blocks: structuredText would fold a <pre> into one line. Re-emit each
  // source line as its own block so the corpus keeps code line structure.
  for (const pre of root.querySelectorAll('pre')) {
    try {
      const lines = pre.text.split('\n')
      if (lines.length > 1 && lines.length < 2000) pre.set_content(lines.map((l) => `<div>${escapeHtml(l)}</div>`).join(''))
    } catch {
      /* leave as is */
    }
  }
  // Source-level line breaks inside a paragraph are just whitespace: collapse every
  // text node so that only block boundaries become "\n" (pre blocks were split above).
  collapseTextNodes(root)
  const body = (root.querySelector('body') as HTMLElement | null) ?? root
  const bodyText = textOf(body)
  let text = ''
  for (const sel of MAIN) {
    let els: HTMLElement[]
    try {
      els = topLevel(root.querySelectorAll(sel))
    } catch {
      continue
    }
    if (els.length === 0) continue
    const t = els.map(textOf).filter(Boolean).join('\n')
    if (t.length >= Math.max(250, 0.25 * bodyText.length)) {
      text = t
      break
    }
  }
  if (!text) text = bodyText

  // Pages built entirely inside <header>/<form>/etc: fall back to a gentle pass.
  if (text.length < 200) {
    try {
      const light = parse(html, PARSE_OPTS)
      for (const el of light.querySelectorAll('script, style, noscript, template, svg, iframe, nav')) el.remove()
      const lb = (light.querySelector('body') as HTMLElement | null) ?? light
      const t = textOf(lb)
      if (t.length > text.length) text = t
    } catch {
      /* keep what we have */
    }
  }

  const words = text ? text.split(/\s+/).filter(Boolean).length : 0
  return { title, text, words, links, canonical, noindex, nofollow }
}
