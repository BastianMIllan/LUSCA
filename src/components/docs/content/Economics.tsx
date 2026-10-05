import { Link } from 'react-router-dom'
import { NEURON } from '../facts'
import { C, Callout, H3, Spec } from '../ui'

export function Economics() {
  return (
    <>
      <p className="dlead">
        INK is a testnet points balance for work the network has verified. It is not a token, not a security, not transferable, and carries no promise of
        payment or future value. It lives in <C>ledger.json</C> on the server that issued it.
      </p>

      <H3 id="economics-today" n="10.1">
        What earns INK today
      </H3>
      <p>
        Exactly one code path issues INK: a neuron job that passes the CPU spot-check (<Link to="/docs/neurons">08.4</Link>). One INK per 100 MFLOP of
        verified work, +15% per depth zone, minimum 0.01 per verified job, zero for anything that fails.
      </p>
      <Spec
        rows={[
          ['issued by', 'server/neurons/coordinator.ts', 'pass() → ledger account += inkFor(flops, zone)'],
          ['keyed by', 'wallet → device id → label', 'first that is present'],
          ['persisted', `ledger.json every ${NEURON.ledgerSaveS} s`, 'and on shutdown'],
          ['visible at', 'GET /api/ledger', 'totals, top-100 leaderboard, or one account with ?wallet='],
          ['wallet access', 'address only', 'LUSCA never asks for a signature or a transaction'],
        ]}
      />
      <Callout kind="honest">
        Spawning agents, flagging duplicates and other contribution types are described on the <Link to="/earn">Rewards</Link> page as
        design. The crawler does not credit INK for any of them in the current code.
      </Callout>

      <H3 id="economics-model" n="10.2">
        The full model
      </H3>
      <p>
        The proposed mainnet design — how contribution points would map to a contributor pool, which revenue lines would fund it, and what is still
        undecided — is on the <Link to="/earn">Rewards</Link> page. It is a proposal, not a commitment. Testnet INK is a record of verified work, not a claim on
        anything.
      </p>
      <Callout kind="note">Nothing in this manual or on the Rewards page is financial advice. Do not buy hardware to farm INK.</Callout>
    </>
  )
}
