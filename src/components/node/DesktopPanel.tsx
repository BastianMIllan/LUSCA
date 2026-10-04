import { useEffect, useId, useRef, useState } from 'react'
import { useSampled } from '@/lib/hooks'
import { useWallet } from '@/lib/wallet'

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
  const address = useWallet((s) => s.address)
  const [label, setLabel] = useState('my-rig')
  const [copied, setCopied] = useState<'idle' | 'ok' | 'fail'>('idle')
  const timer = useRef(0)
  const codeRef = useRef<HTMLSpanElement>(null)
  const labelId = useId()
  useEffect(() => () => window.clearTimeout(timer.current), [])

  const cleanLabel = label.replace(SAFE_LABEL, '').trim().slice(0, 40)
  const server = defaultServer()
  const parts = ['npx tsx scripts/neuron.ts', `--server ${server}`]
  if (cleanLabel) parts.push(`--label ${/\s/.test(cleanLabel) ? `"${cleanLabel}"` : cleanLabel}`)
  if (address) parts.push(`--wallet ${address}`)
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
    <section className="nd-sec" aria-labelledby="desk-h">
      <header className="sec-head">
        <p className="sec-k mono">
          <span className="sec-i">06 /</span> a headless neuron for the terminal — same protocol, same verification
        </p>
        <h2 id="desk-h" className="display">
          Desktop node
        </h2>
      </header>
      <div className="nd-grid desk-grid">
        <div className="nd-cell desk-cmd">
          <div className="panel-head">
            <span>
              <span className="hot">A</span>&nbsp;&nbsp;<b>Run it</b>
            </span>
            <span className="nd-meta">from the LUSCA repo root · node 20+</span>
          </div>
          <div className="dk-body">
            <div className="dk-field">
              <label htmlFor={labelId} className="label">
                neuron label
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
              <span className="dk-hint mono">{address ? 'wallet flag added from your connected wallet' : 'no wallet connected — INK is tracked to the machine'}</span>
            </div>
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
                no coordinator reachable from this page right now — the desktop node retries with backoff until one answers at <span className="nowrap">--server</span>.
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
              <span className="dk-n mono">01</span>
              <span>
                <b>Benchmarks</b> one CPU thread with a JavaScript matmul and reports its median GFLOPS.
              </span>
            </li>
            <li>
              <span className="dk-n mono">02</span>
              <span>
                <b>Registers</b> over the websocket as a <span className="mono">desktop</span> neuron; the server assigns the zone from the score.
              </span>
            </li>
            <li>
              <span className="dk-n mono">03</span>
              <span>
                <b>Loops</b> job.request → cosine best-match per row (<span className="mono">bestMatchesCPU</span>) → job.result, printing every verdict and
                the running INK total.
              </span>
            </li>
            <li>
              <span className="dk-n mono">04</span>
              <span>
                <b>Survives</b> a warming corpus, cool-downs and dropped sockets: backs off and reconnects on its own. Ctrl-C leaves cleanly.
              </span>
            </li>
          </ol>
          <dl className="nd-kv dk-flags">
            <div>
              <dt>--server</dt>
              <dd>coordinator socket · default ws://localhost:8787/ws</dd>
            </div>
            <div>
              <dt>--label</dt>
              <dd>name on the leaderboard · default: cpu model</dd>
            </div>
            <div>
              <dt>--wallet</dt>
              <dd>Solana address for INK · default: this machine</dd>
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
    </section>
  )
}
