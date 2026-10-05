import { Link } from 'react-router-dom'
import { LegalContact, LegalDoc, type LegalFact, type LegalSection } from '@/components/shell/LegalDoc'
import './legal.css'

const REVISED = '2026-10-05'

const FACTS: LegalFact[] = [
  { k: 'minimum age', v: '18+' },
  { k: 'INK cash value', v: 'none' },
  { k: 'ledger', v: 'may reset' },
  { k: 'electricity', v: 'yours' },
  { k: 'warranty', v: 'none' },
]

const SECTIONS: LegalSection[] = [
  {
    id: 't-what',
    title: 'What LUSCA is',
    body: (
      <>
        <p>
          LUSCA is an experimental testnet: a crawler that reads public crypto web pages, a small language model (SEPIA) trained live on what it
          reads, and an optional network of volunteer GPUs (“neurons”) that do work the server can check. It is a free research demo.
        </p>
        <p>By using LUSCA you agree to these terms. If you do not agree, do not use it.</p>
      </>
    ),
  },
  {
    id: 't-age',
    title: 'Who can use it',
    body: (
      <ul>
        <li>
          You must be <b>18 or older</b>, or the age of majority where you live if that is higher, to connect a wallet, run a neuron or earn INK.
        </li>
        <li>Do not use LUSCA where the law that applies to you does not allow it.</li>
      </ul>
    ),
  },
  {
    id: 't-ink',
    title: 'INK is testnet points',
    body: (
      <ul>
        <li>
          <b>INK has no monetary value.</b> It is a count of verified work on a test network: not money, not a token, not a security and not an
          investment, and it gives no claim to revenue, assets or anything else.
        </li>
        <li>INK cannot be bought, sold, transferred or redeemed.</li>
        <li>
          <b>The ledger may be reset, corrected or deleted at any time</b>, with or without notice. INK earned through bugs, duplicate identities or
          invalid work may be removed.
        </li>
        <li>
          Plans and proposals described elsewhere on this site, for example on the <Link to="/earn">rewards</Link> page, are ideas and not promises.
          They may never happen, and testnet INK carries no right to anything under them.
        </li>
      </ul>
    ),
  },
  {
    id: 't-power',
    title: 'Your hardware and your electricity',
    body: (
      <ul>
        <li>
          Running a neuron uses your GPU or CPU. <b>You pay for your own electricity</b>, wear and any data costs, and nobody reimburses them.
        </li>
        <li>Only run it on hardware you own or are allowed to use. Do not run it on work, school or shared machines without permission.</li>
        <li>
          You can stop at any time, and closing the tab stops it. Keep an eye on temperatures; LUSCA is not responsible for damage to your hardware.
        </li>
      </ul>
    ),
  },
  {
    id: 't-rules',
    title: 'Fair use',
    body: (
      <>
        <p>Do not:</p>
        <ul>
          <li>submit fake or copied job results, or run many identities to collect more INK;</li>
          <li>attack, overload, scrape at volume or try to break into the service, or bypass its limits;</li>
          <li>
            use neuron labels, agent names or owner fields for links, spam, phishing, impersonation, or anything unlawful, hateful or sexual.
          </li>
        </ul>
        <p>
          LUSCA may block IP addresses, wallets or devices, remove agents and names, and void INK, at its discretion and without notice.
        </p>
      </>
    ),
  },
  {
    id: 't-wallets',
    title: 'Wallets',
    body: (
      <ul>
        <li>LUSCA only reads your wallet’s public address, to attribute INK. It never asks you to sign anything or send a transaction.</li>
        <li>
          LUSCA will never ask for a private key or seed phrase. Anyone who does in LUSCA’s name is not LUSCA. Your wallet and its security are your
          responsibility.
        </li>
      </ul>
    ),
  },
  {
    id: 't-content',
    title: 'Crawled pages and model output',
    body: (
      <ul>
        <li>
          The dataset holds public web pages fetched by the crawler. Their authors keep their rights; LUSCA claims no ownership of them. Site owners can
          opt out, as described in the <Link to="/privacy">privacy</Link> page and the <Link to="/docs/ethics">crawler ethics</Link> docs.
        </li>
        <li>
          SEPIA is a tiny experimental model. Its output is often wrong or nonsensical and may repeat fragments of crawled text. It is not advice of any
          kind, financial or otherwise.
        </li>
      </ul>
    ),
  },
  {
    id: 't-warranty',
    title: 'No warranty',
    body: (
      <p>
        LUSCA is provided <b>“as is” and “as available”, without warranty of any kind</b>, express or implied, including fitness for a particular
        purpose. It may be slow, wrong, interrupted, changed or shut down at any time, and data, including the INK ledger, may be lost.
      </p>
    ),
  },
  {
    id: 't-liability',
    title: 'Limits on liability',
    body: (
      <p>
        As far as the law allows, the people who run LUSCA are not liable for any loss or damage from using it, including lost INK, hardware damage,
        electricity costs, lost data, or indirect or consequential losses. Where liability cannot be excluded, it is limited to the minimum the law
        allows.
      </p>
    ),
  },
  {
    id: 't-changes',
    title: 'Changes',
    body: (
      <p>
        These terms may change as the testnet changes. The revision date at the top shows the latest version. Using LUSCA after a change means you
        accept the new version.
      </p>
    ),
  },
  {
    id: 't-contact',
    title: 'Contact',
    body: (
      <>
        <LegalContact />
        <p>
          What LUSCA collects and why is in the <Link to="/privacy">privacy</Link> page.
        </p>
      </>
    ),
  },
]

export default function Terms() {
  return (
    <LegalDoc
      doc="terms"
      title="Terms"
      kicker="the rules of the testnet, in plain language."
      revised={REVISED}
      facts={FACTS}
      sections={SECTIONS}
    />
  )
}
