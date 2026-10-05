import { Link } from 'react-router-dom'
import { LegalContact, LegalDoc, type LegalFact, type LegalSection } from '@/components/shell/LegalDoc'
import './legal.css'

const REVISED = '2026-10-05'

const FACTS: LegalFact[] = [
  { k: 'cookies set', v: '0' },
  { k: 'signatures requested', v: '0' },
  { k: 'private keys asked for', v: 'never' },
  { k: 'accounts / emails', v: 'none' },
]

const COLLECT: { what: string; when: string; why: string; where: string }[] = [
  {
    what: 'IP address',
    when: 'Every page load, API call and live connection.',
    why: 'Per-IP rate limits, connection caps and blocking abuse.',
    where: 'Server memory only; not written to the INK ledger. The hosting provider may keep its own request logs.',
  },
  {
    what: 'Wallet address (optional)',
    when: 'Only if you connect a Solana wallet.',
    why: 'To attribute the INK your neuron earns to you.',
    where: 'Your browser (local storage) and, once your neuron works, the INK ledger on the server.',
  },
  {
    what: 'Device id',
    when: 'When you run a neuron.',
    why: 'A random id made in your browser, so INK can accrue without a wallet.',
    where: 'Your browser (local storage) and the INK ledger.',
  },
  {
    what: 'GPU name and benchmark',
    when: 'When you run a neuron.',
    why: 'To place your hardware in a zone and size its jobs.',
    where: 'Sent when the neuron registers. The GPU name is the neuron’s public label.',
  },
  {
    what: 'Job results',
    when: 'While your neuron works.',
    why: 'Spot-checked on the server to award INK; used to flag duplicate pages in the dataset.',
    where: 'Per-account totals in the INK ledger; duplicate flags in the dataset.',
  },
  {
    what: 'What you type',
    when: 'When you prompt SEPIA or add an agent.',
    why: 'To generate a reply; to name and place the agent.',
    where: 'Prompts are used for the reply and not saved. Agent names and owner fields are public.',
  },
]

const SECTIONS: LegalSection[] = [
  {
    id: 'p-short',
    title: 'The short version',
    body: (
      <ul>
        <li>LUSCA is a testnet. There are no accounts and no cookies.</li>
        <li>Your IP address is used for rate limits and abuse protection.</li>
        <li>
          If you run a neuron, the server receives a random device id, your GPU’s name and benchmark, and the results of the jobs you run. Connecting a
          wallet adds its public address.
        </li>
        <li>LUSCA never asks for a signature, a transaction, a private key or a seed phrase.</li>
        <li>INK is testnet points with no monetary value.</li>
      </ul>
    ),
  },
  {
    id: 'p-collect',
    title: 'What LUSCA collects',
    body: (
      <>
        <table className="lg-table">
          <thead>
            <tr>
              <th scope="col">data</th>
              <th scope="col">when</th>
              <th scope="col">why</th>
              <th scope="col">where it lives</th>
            </tr>
          </thead>
          <tbody>
            {COLLECT.map((r) => (
              <tr key={r.what}>
                <th scope="row" data-k="data">
                  {r.what}
                </th>
                <td data-k="when">{r.when}</td>
                <td data-k="why">{r.why}</td>
                <td data-k="where it lives">{r.where}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p>Watching the site without a wallet and without running a neuron uses only your IP address, for rate limits.</p>
      </>
    ),
  },
  {
    id: 'p-not',
    title: 'What LUSCA does not collect',
    body: (
      <ul>
        <li>
          <b>No signatures, transactions, private keys or seed phrases.</b> Connecting a wallet only reads its public address. Anyone asking for more in
          LUSCA’s name is not LUSCA.
        </li>
        <li>
          <b>No cookies, ad trackers or third-party analytics.</b> The app, its fonts and its data are served from LUSCA’s own server.
        </li>
        <li>
          <b>No name, email address or phone number.</b> There is nothing to sign up for.
        </li>
        <li>
          <b>Nothing from your files.</b> Your GPU only works on number vectors made from public web pages that the crawler fetched.
        </li>
      </ul>
    ),
  },
  {
    id: 'p-storage',
    title: 'What is stored in your browser',
    body: (
      <>
        <p>A few values sit in your browser’s local and session storage. They are not cookies, and nothing reads them except this site.</p>
        <dl className="lg-keys">
          <div className="kv">
            <dt>
              <code>lusca.wallet</code>
            </dt>
            <dd>the wallet address you connected · removed when you disconnect</dd>
          </div>
          <div className="kv">
            <dt>
              <code>lusca.deviceId</code>
            </dt>
            <dd>your random device id · reset by clearing this site’s data</dd>
          </div>
          <div className="kv">
            <dt>
              <code>lusca.booted</code>
            </dt>
            <dd>session only · skips the intro animation</dd>
          </div>
          <div className="kv">
            <dt>
              <code>lusca.reloadAt</code>
            </dt>
            <dd>session only · stops reload loops after an update</dd>
          </div>
        </dl>
        <p>
          The wallet address and device id are sent to the server only when you run a neuron. INK earned under an old device id stays with that id if
          you reset it.
        </p>
      </>
    ),
  },
  {
    id: 'p-public',
    title: 'What is public',
    body: (
      <ul>
        <li>
          The leaderboard and the live view show each neuron’s label (by default its GPU name), zone, speed, jobs and INK, together with the wallet
          address it earns under, usually shortened.
        </li>
        <li>Agent names and the owner field you type when adding an agent are shown to everyone.</li>
        <li>Do not put personal information in labels, agent names or owner fields.</li>
      </ul>
    ),
  },
  {
    id: 'p-keep',
    title: 'How long it is kept',
    body: (
      <ul>
        <li>Rate-limit state lives in memory and is gone when the server restarts.</li>
        <li>
          The INK ledger and the crawled dataset live on the server’s disk until they are removed. This is a testnet:{' '}
          <b>the ledger may be reset at any time</b>, which deletes every balance.
        </li>
        <li>The host that runs LUSCA (currently Render) keeps its own logs under its own policy.</li>
      </ul>
    ),
  },
  {
    id: 'p-crawler',
    title: 'The crawler, and site owners',
    body: (
      <>
        <p>
          LUSCA’s crawler identifies itself as <code>LuscaBot</code>, fetches public pages only, and follows robots.txt (rules for LuscaBot and for{' '}
          <code>*</code>), <code>Crawl-delay</code>, and page-level <code>noindex</code>. Because crawled pages train SEPIA, it also treats opt-outs
          aimed at AI-training crawlers (such as GPTBot, CCBot and Google-Extended) as binding on itself.
        </p>
        <p>To keep LUSCA off a whole site, add this to its robots.txt:</p>
        <pre className="lg-code mono">
          <span className="lg-code-h">robots.txt</span>
          {'User-agent: LuscaBot\nDisallow: /'}
        </pre>
        <p>
          robots.txt is cached for up to an hour, so a change applies within the hour. Crawled pages can contain names or text that people posted
          publicly; to ask for pages to be removed from the dataset, use the contact below. The full rules are in{' '}
          <Link to="/docs/ethics">crawler ethics</Link>.
        </p>
      </>
    ),
  },
  {
    id: 'p-choices',
    title: 'Your choices',
    body: (
      <ul>
        <li>Watch without connecting a wallet or running a neuron.</li>
        <li>Disconnect your wallet at any time from the wallet button or the menu.</li>
        <li>Stop the neuron at any time. Closing the tab stops it too.</li>
        <li>Clear this site’s data in your browser to remove the stored wallet address and device id.</li>
        <li>Ask for your ledger entries to be removed through the contact below.</li>
      </ul>
    ),
  },
  {
    id: 'p-contact',
    title: 'Contact',
    body: (
      <>
        <LegalContact />
        <p>
          The rules for using LUSCA are in the <Link to="/terms">terms</Link>.
        </p>
      </>
    ),
  },
]

export default function Privacy() {
  return (
    <LegalDoc
      doc="privacy"
      title="Privacy"
      kicker="what lusca collects, what it doesn’t, and where it goes."
      revised={REVISED}
      facts={FACTS}
      sections={SECTIONS}
    />
  )
}
