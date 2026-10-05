import { useEffect, useId, useRef, useState } from 'react'
import { useSampled } from '@/lib/hooks'
import { shortAddr, useWallet } from '@/lib/wallet'

function defaultServer(): string {
  if (typeof location === 'undefined') return 'ws://localhost:8787/ws'
  const proto = location.protocol === 'https:' ? 'wss' : 'ws'
  // In dev the page is served by Vite (which only proxies /ws); point straight at the hub.
  if (import.meta.env.DEV) return `ws://${location.hostname}:8787/ws`
  return `${proto}://${location.host}/ws`
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    /* fall through to the legacy path */
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

const SAFE_LABEL = /[^A-Za-z0-9 ._·-]/g

export function DesktopPanel() {
  const conn = useSampled((s) => s.conn, 500)
  const verified = useWallet((s) => (s.status === 'verified' && s.session ? s.session : null))
  const [label, setLabel] = useState('my-rig')
  const [withToken, setWithToken] = useState(false)
  const tokenId = useId()
  const [copied, setCopied] = useState<'idle' | 'ok' | 'fail'>('idle')
  const timer = useRef(0)
  const codeRef = useRef<HTMLSpanElement>(null)
  const labelId = useId()
  useEffect(() => () => window.clearTimeout(timer.current), [])

  const cleanLabel = label.replace(SAFE_LABEL, '').trim().slice(0, 40)
  const server = defaultServer()
  const parts = ['npx tsx scripts/neuron.ts', `--server ${server}`]
  if (cleanLabel) parts.push(`--label ${/\s/.test(cleanLabel) ? `"${cleanLabel}"` : cleanLabel}`)
  // The sign-in token is a credential: added only on request, never by default.
  const useToken = withToken && !!verified
  if (useToken && verified) parts.push(`--auth ${verified.token}`)
  const cmd = parts.join(' ')

  const onCopy = async () => {
    const ok = await copyText(cmd)
    setCopied(ok ? 'ok' : 'fail')
    if (!ok && codeRef.current) {
      // Clipboard blocked: select the command so a manual copy is one keystroke away.
      const range = document.createRange()
      range.selectNodeContents(codeRef.current)
      const sel = window.getSelection()
      sel?.removeAllRanges()
      sel?.addRange(range)
    }
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setCopied('idle'), 1800)
  }

  return (
      <div className="nd-grid desk-grid">
        <div className="nd-cell desk-cmd">
          <div className="panel-head">
            <span>
              <span className="hot">A</span>&nbsp;&nbsp;<b>Copy the command</b>
            </span>
            <span className="nd-meta">run from the LUSCA repo folder · node 20+</span>
          </div>
          <div className="dk-body">
            <div className="dk-field">
              <label htmlFor={labelId} className="label">
                name on the leaderboard
              </label>
              <input
                id={labelId}
                className="dk-input mono"
                value={label}
                maxLength={40}
                spellCheck={false}
                autoComplete="off"
                onChange={(e) => setLabel(e.target.value)}
              />
              <span className="dk-hint mono">
                {useToken && verified
                  ? `INK from that machine goes to ${shortAddr(verified.wallet)} · the token is a credential, keep the command private`
                  : 'INK is credited to that machine · add --keypair or --auth to receive SOL'}
              </span>
            </div>
            {verified && (
              <label htmlFor={tokenId} className="dk-check mono">
                <input id={tokenId} type="checkbox" checked={withToken} onChange={(e) => setWithToken(e.target.checked)} /> add my wallet sign-in token
                (--auth, {shortAddr(verified.wallet)})
              </label>
            )}
            <div className="code">
              <div className="code-bar mono">
                <span>
                  <span className="code-dot" aria-hidden="true" /> shell
                </span>
                <button type="button" className={`btn code-copy ${copied === 'ok' ? 'primary' : ''}`} onClick={() => void onCopy()} aria-label="Copy command to clipboard">
                  {copied === 'ok' ? 'copied' : copied === 'fail' ? 'selected · ctrl-c' : 'copy'}
                </button>
              </div>
              <pre className="code-pre mono" tabIndex={0} aria-label="Command">
                <code>
                  <span className="code-ps" aria-hidden="true">
                    ${' '}
                  </span>
                  <span ref={codeRef}>{cmd}</span>
                </code>
              </pre>
            </div>
            <span className="sr-only" aria-live="polite">
              {copied === 'ok' ? 'Command copied' : copied === 'fail' ? 'Clipboard blocked — the command is selected, press Ctrl-C or Cmd-C to copy it' : ''}
            </span>
            {conn !== 'live' && (
              <p className="nd-note mono">
                the LUSCA server is not reachable from this page right now. the desktop app keeps retrying until it answers at{' '}
                <span className="nowrap">--server</span>.
              </p>
            )}
          </div>
        </div>
        <div className="nd-cell desk-how">
          <div className="panel-head">
            <span>
              <span className="hot">B</span>&nbsp;&nbsp;<b>What it does</b>
            </span>
            <span className="nd-meta">scripts/neuron.ts</span>
          </div>
          <ol className="dk-steps">
            <li>
              <span className="dk-n mono">1</span>
              <span>
                <b>Benchmarks</b> one CPU thread and reports its speed in GFLOPS.
              </span>
            </li>
            <li>
              <span className="dk-n mono">2</span>
              <span>
                <b>Connects</b> to the LUSCA server, which sets its tier from that score.
              </span>
            </li>
            <li>
              <span className="dk-n mono">3</span>
              <span>
                <b>Works</b> through jobs one after another and prints each result and your running INK total.
              </span>
            </li>
            <li>
              <span className="dk-n mono">4</span>
              <span>
                <b>Reconnects</b> on its own if the connection drops. Press Ctrl-C to stop.
              </span>
            </li>
          </ol>
          <dl className="nd-kv dk-flags">
            <div>
              <dt>--server</dt>
              <dd>LUSCA server address · {server} (already in the command above)</dd>
            </div>
            <div>
              <dt>--label</dt>
              <dd>name on the leaderboard · default: cpu model</dd>
            </div>
            <div>
              <dt>--keypair</dt>
              <dd>
                path to a dedicated payout-only keypair JSON (solana-keygen new -o lusca-payout.json), never a wallet that holds funds. The app signs
                the plain-text sign-in message locally to verify that wallet; the key never leaves the machine and no transaction is made. --auth
                avoids key files entirely
              </dd>
            </div>
            <div>
              <dt>--auth</dt>
              <dd>wallet sign-in token from this page (verify a wallet, then tick the box above) · valid 30 days · keep it private</dd>
            </div>
            <div>
              <dt>(neither)</dt>
              <dd>INK is credited to that machine’s device account · no SOL payouts</dd>
            </div>
            <div>
              <dt>--jobs</dt>
              <dd>exit after n verified jobs · default: run until ctrl-c</dd>
            </div>
            <div>
              <dt>--quiet</dt>
              <dd>failures + a summary every 25 jobs only</dd>
            </div>
          </dl>
        </div>
      </div>
  )
}
