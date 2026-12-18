<p align="center">
  <img src=".github/assets/hero.svg" width="100%" alt="LUSCA ($INK) on Solana: all-time-high market cap $215K">
</p>

<p align="center">
  <a href="https://gmgn.ai/sol/token/7E17FfBVYfQLAdQiSMK3ESNwkiYGdZPTVvB5b5oypump"><img src=".github/assets/btn-chart.svg" height="34" alt="LUSCA chart on GMGN"></a>&nbsp;
  <a href="https://x.com/lusca_ai"><img src=".github/assets/btn-x.svg" height="34" alt="LUSCA on X"></a>
</p>

**LUSCA** is an open crypto-text corpus, a small language model trained on it, and a network of
volunteer GPUs that train that model. Data agents read the public crypto web and keep what is
relevant, browser GPUs compute the model's training gradients, and the server checks every result
and credits verified work in INK. $INK launched on pump.fun and peaked at a **$215K** market cap.

> [!NOTE]
> The hosted site is offline. Everything here runs locally with `npm install` and `npm run dev`.
> See [Run locally](#run-locally).

## How it works

<img src=".github/assets/how.svg" width="100%" alt="How LUSCA works: agents read the web, only the good text stays, GPUs train SEPIA, checked work earns INK">

- **Data agents** fetch public crypto web pages (DAO forums, protocol research, developer docs,
  standards, security write-ups), honour `robots.txt`, score each page for relevance, drop near
  duplicates and append the accepted text to an open dataset.
- **SEPIA-0** is a character-level language model (MLP · context 16 · embedding 24 · hidden 384 ·
  vocabulary 96 · 187,104 parameters) that trains continuously on that dataset.
- **Neurons** are GPUs (a browser tab with WebGPU, or the desktop program on CPU) that compute
  SEPIA training gradients on batches the server picks. The server checks every result, recomputes
  a share of them in full, and applies accepted gradients with its Adam optimizer. Neurons also run
  near-duplicate (dedupe) jobs for the data pipeline.
- **INK** is points for verified GPU work. Training INK is pending until an audit confirms it. Each
  payout period, the payout pool is split by confirmed INK and paid in SOL to verified wallets.

Every number in the UI comes from the running server. When the server is unreachable the client
shows "—" and reconnects; it never substitutes recorded or generated data.

## Screens

<img src=".github/assets/screens.svg" width="100%" alt="LUSCA screens: the live observatory, the agents, the GPU node page and the SEPIA model page">

## Architecture

```
                ┌──────────────────────── one Node process (server/) ────────────────────────┐
 public web ──► │ ingest/   data agents → taste → dedupe → dataset.jsonl                       │
                │ trainer/  SEPIA-0: Adam, checkpoints, weight snapshots, audits (worker)      │
                │ neurons/  coordinator: job issue, checks, INK ledger                         │
                │ payouts/  periodic SOL payouts · auth/ wallet sign-in                        │
                │ http.ts   REST /api/*  ·  WebSocket /ws                                      │
                └───────────────▲───────────────────────────────▲────────────────────────────┘
                                │ JSON over /ws                  │
        browser (src/)  ────────┘                                └──────── desktop neuron
        live UI · WebGPU neuron                                            node neuron.mjs
        (src/lib/gpu/train)                                                (CPU, shared/sepia)
```

| directory | contents |
|---|---|
| `shared/` | wire protocol (`protocol.ts`), sectors, vectorizer, and `sepia/`: the one SEPIA implementation (forward, backward, f16 gradient codec, `trainFlops`) used by server, browser and desktop neuron |
| `server/` | `index.ts` (HTTP + WebSocket), `ingest/` (data agents), `trainer/` (SEPIA training and audits), `neurons/` (coordinator and ledger), `payouts/`, `auth/` |
| `src/` | React 19 + Vite client. `lib/gpu/` holds WebGPU detection, the benchmark, the dedupe kernel and `train/` (WGSL forward/backward for SEPIA) |
| `scripts/` | `neuron.ts` (desktop neuron, source of `neuron.mjs`) |
| `DESIGN.md` | the design system |

### How GPU training works

1. A neuron sends `job.request` with `caps: { train: true, version }`, where `version` is the
   weights version it already holds.
2. The server replies with a `TrainJob`: the weights for that version as base64 f16 (or `null` if
   the neuron already holds them) and a batch of `B` (16-character context, next character) pairs.
   `B` depends on the GPU tier: EPI 256, MESO 512, BATHY 1024, ABYSSO 2048, HADAL 4096, CPU 128.
3. The neuron runs the forward and backward pass and returns `train.result` with the gradient of the
   mean cross-entropy, encoded as per-tensor scaled f16, plus its loss and time.
4. The server runs cheap checks on every result (decodes, finite, norm in range, cosine against a
   gradient it computes on a random sub-batch of the same data, plausible loss). A full audit
   recomputes the whole gradient from the same weight snapshot and requires cosine ≥ ~0.99 and a small
   relative error. Each identity's first 3 jobs are audited, then a share set by
   `LUSCA_TRAIN_AUDIT_P` (default 0.2), within a CPU budget.
5. Accepted gradients go through the server's Adam optimizer and advance the weights version.
   Results computed against weights more than `LUSCA_TRAIN_MAX_STALE` (default 64) versions old are
   not applied.
6. INK per job is `GFLOP × 10 × (1 + 0.15 × tier)` with `flops = trainFlops(B)`, credited as
   pending. The identity's next passed audit confirms it; a failed audit forfeits all pending INK and
   counts as a strike. Only confirmed INK counts toward payouts.

The full protocol and the threat model are in the in-app manual: `/docs/neurons` and
`/docs/protocol` (source: `src/components/docs/content/`).

## Run locally

Requires Node 20+ (tested on Node 24).

```bash
git clone https://github.com/BastianMIllan/LUSCA.git lusca && cd lusca
npm install
npm run dev
```

Open **http://localhost:5173**. `npm run dev` starts both:

| process | port | what |
|---|---|---|
| `server` (tsx) | 8787 | data agents, SEPIA trainer, GPU neuron coordinator, payouts, REST + WebSocket |
| `web` (vite) | 5173 | the app (proxies `/api` and `/ws` to 8787) |

Production-style single process (builds the frontend and serves it from the API server):

```bash
npm start            # → http://localhost:8787
```

The server starts with an empty dataset in `server/data/` (git-ignored). SEPIA starts training once
the agents have collected enough text.

## Run a neuron

**Browser:** open http://localhost:5173/node, detect the GPU, run the benchmark and start. WebGPU is used when available; otherwise the tab computes on the CPU.

**Desktop (CPU), single file:** `npm run build:neuron` writes `dist/neuron.mjs`, which runs on
Node 20+ with no install step. A running server also serves it at `/neuron.mjs`.

```bash
npm run build:neuron
node dist/neuron.mjs --server ws://localhost:8787/ws --label my-machine
```

**Desktop, from source:**

```bash
npx tsx scripts/neuron.ts --server ws://localhost:8787/ws --label my-machine
```

INK is kept on the device account. To receive SOL, pass `--auth <token>` (a sign-in token copied
from the Node page after signing one plain-text message with your browser wallet) or
`--keypair <file>` (a dedicated payout-only keypair, never a wallet that holds funds).


## Environment

Every knob has a working default; invalid numbers fall back to it with a warning, and
out-of-range values are clamped.

**Core**

| var | default | |
|---|---|---|
| `PORT` | `8787` | API/WebSocket port |
| `HOST` | `127.0.0.1` | bind address (`0.0.0.0` to expose on your LAN) |
| `LUSCA_AGENTS` | `24` | genesis agents (3 per arm) |
| `LUSCA_PACE` | `1` | visual pacing of agent steps (0 = full speed) |
| `LUSCA_DATA` | `server/data` | dataset, model checkpoint, INK ledger, issuance log, denylist |
| `LUSCA_REQUIRE_DISK` | off | `1` = refuse to boot unless `LUSCA_DATA` is on a different filesystem than the app (the mounted persistent disk) |
| `LUSCA_SHUTDOWN_TIMEOUT_S` | `25` | force exit after this many seconds of graceful shutdown (above the agents' 15 s drain) |
| `LUSCA_LEDGER_RESET` | off | `1` = start a fresh INK ledger when `ledger.json` is unreadable |
| `LUSCA_CORS_ORIGINS` | empty | extra allowed origins, comma list |
| `LUSCA_DATASET_MAX_MB` | `2048` | rotate `dataset.jsonl` into an archive past this size (0 = never) |
| `LUSCA_DATASET_KEEP` | `0` | archives kept (0 = all) |
| `LUSCA_MEMORY_PAGES` | `20000` | pages kept in memory for search and GPU jobs |
| `LUSCA_CORPUS_CHARS` | `24000000` | SEPIA's in-memory corpus cap |
| `LUSCA_TRAIN_DUTY` | `0.85` | share of one core the trainer may use |
| `LUSCA_TRAIN_AUDIT_P` | `0.2` | probability that a GPU training result gets a full server recompute (after the first 3 per identity, which are always audited) |
| `LUSCA_TRAIN_MAX_STALE` | `64` | GPU gradients computed against weights more than this many versions old are not applied (still paid if honest) |
| `LUSCA_TRAIN_AUDIT_CPU` | `0.35` | share of one core that full audits may use (refilled continuously; forced first-3 audits may overdraw it) |
| `LUSCA_TRAIN_AUDIT_COS` | `0.99` | full audit: minimum cosine between the submitted gradient and the server recompute |
| `LUSCA_TRAIN_AUDIT_REL` | `0.05` | full audit: maximum relative L2 error against the server recompute |
| `LUSCA_TRAIN_MIN_COS` | `0.08` | spot check: cosine floor against a server gradient on random rows of the same batch; the effective floor is min(this, ½·√(rows/B)). A result below it (or failing the projection, norm or loss screen) is escalated to a full audit, not rejected; only a cosine below −0.1 is rejected outright |
| `LUSCA_TRAIN_CHECK_ROWS` | `64` | rows the server recomputes for the spot check on every result (8 groups) |
| `LUSCA_TRAIN_SPOT_CPU` | `0.25` | share of one core spot checks may use; new train jobs pause while they are behind |
| `LUSCA_TRAIN_MAX_NORM` | `1000` | spot check: maximum gradient L2 norm |
| `LUSCA_TRAIN_DUTY_GPU` | `0.02` | share of one core the server's own training loop keeps while GPU results are arriving (0 = pause it) |
| `LUSCA_TRAIN_REUSE` | `MAX_STALE/2` (32) | a job reuses weights the neuron already holds (no re-send) when they are at most this many versions old |
| `LUSCA_TRAIN_WEIGHTS_GAP_S` | `20` | a neuron that downloaded weights less than this long ago keeps them while they are within the staleness window |
| `LUSCA_TRAIN_SNAPSHOTS` | `24` | weight snapshots kept for audits (f16, ~0.37 MB each) |
| `LUSCA_TRAIN_JOB_TTL_S` | `90` | how long the trainer keeps an issued train job's batch and base weights |

**Proxy, connection and bandwidth limits**

| var | default | |
|---|---|---|
| `LUSCA_TRUST_PROXY` | `0` | N ≥ 1 = read `X-Forwarded-For` from a trusted proxy: skipping trusted hops from the right, the N-th untrusted entry is the client |
| `LUSCA_TRUSTED_PROXIES` | empty = `loopback,private` | peers / hops whose forwarded headers are believed: IPs, IPv4/IPv6 CIDRs and the keywords `loopback`, `private`, `cloudflare`; a list replaces the default |
| `LUSCA_MAX_CLIENTS` | `1000` | WebSocket clients in total |
| `LUSCA_MAX_CLIENTS_PER_IP` | `16` | WebSocket clients per address (IPv6 counted per /64) |
| `LUSCA_TOTAL_BUFFER_MB` | `128` | bytes queued on all sockets before non-essential traffic is shed and jobs are deferred |
| `LUSCA_HARD_BUFFER_MB` | `8` | per-socket backlog that disconnects a client (plus the size of a GPU job sent in the last 2 min) |
| `LUSCA_WS_MAX_KBPS` | `24` | live-stream budget per viewer in KB/s (0 = off); traces and discoveries are dropped first |
| `LUSCA_API_READS_PER_MIN` | `120` | per-address requests/min to `/api/ledger`, `/api/neurons`, `/api/agents/:id/traces` |

**Security headers and health**

| var | default | |
|---|---|---|
| `LUSCA_CSP` | `on` | Content-Security-Policy: `on`, `report` (Report-Only) or `off` |
| `LUSCA_HSTS_MAX_AGE` | `15552000` | HSTS max-age in seconds, sent only over https (0 = off) |
| `LUSCA_HEALTH_LAG_MS` | `500` | event-loop p99 delay above which `/api/health` reports `event-loop-lag` |
| `LUSCA_HEALTH_CKPT_MIN` | `10` | minutes without a SEPIA checkpoint (while training) before `checkpoint-stale` |
| `LUSCA_HEALTH_DISK_PCT` | `10` | free-disk percentage below which `disk-low` is reported |

`/api/health` always answers 200 (Render's check must not flap); problems are listed in
`status` / `degraded[]` and logged as `[health] degraded: …` / `recovered`.

**Agent identity and opt-outs**

| var | default | |
|---|---|---|
| `LUSCA_BOT_URL` | `https://lusca.ink/docs/ethics` | page linked from LuscaBot's user-agent |
| `LUSCA_BOT_CONTACT` | empty | takedown / abuse contact (e-mail or URL): in the user-agent, sent as `From:` when it is an e-mail, and shown on `/privacy` and `/terms` (via `GET /api/bot`) |
| `LUSCA_DENYLIST_FILE` | `<LUSCA_DATA>/denylist.json` | hosts / URL prefixes LuscaBot never fetches (format below) |
| `LUSCA_DENYLIST_RELOAD_SEC` | `60` | re-read period for the denylist (0 = start-up only; else 5–86400) |

**GPU neurons and INK**

| var | default | |
|---|---|---|
| `LUSCA_ISSUE_MB_PER_SEC` | `2` | job payload egress shared by all neurons, MB/s |
| `LUSCA_JOB_FILL_WAIT_S` | `30` | hold a request until JOB_ROWS/2 new rows exist, at most this long (0 = never hold) |
| `LUSCA_NEURONS_TOP` | `50` | neurons listed in broadcasts, the hello and `/api/neurons` (top N by INK) |
| `LUSCA_MAX_ACCOUNTS` | `50000` | ledger account cap; near it, idle low-INK accounts are evicted |
| `LUSCA_ACCOUNT_IDLE_DAYS` | `7` | idle days before an account under 1 INK may be evicted (only above 90 % of the cap) |
| `LUSCA_NEW_ACCOUNTS_PER_HOUR` | `30` | new ledger accounts per IPv4 address / IPv6 /56 per hour |
| `LUSCA_MAX_PENDING_MB` | `64` | vector bytes held for outstanding jobs, all neurons |
| `LUSCA_MAX_BIG_JOBS` | `8` | concurrent ABYSSO / HADAL sized jobs |
| `LUSCA_VERIFY_MS_PER_SEC` | `200` | main-thread ms per second for CPU spot-checks (50 on a 0.5 CPU instance) |
| `LUSCA_ISSUANCE_LOG_MB` | `50` | rotate `issuance.log` (one JSON line per credit) at this size into `.log.gz` (0 = log off) |
| `LUSCA_ISSUANCE_LOG_KEEP` | `10` | rotated issuance archives kept (0 = all) |
| `LUSCA_HASH_SALT` | `<LUSCA_DATA>/hash.salt` | salt for hashed device ids / IPs in public payloads and the issuance log; the file is created on first start — back it up with the ledger |

**Wallet sign-in and payouts** (see [Payouts](#payouts))

| var | default | |
|---|---|---|
| `LUSCA_AUTH_SECRET` | `<LUSCA_DATA>/auth.secret` | HMAC key for 30-day wallet session tokens; unset = generated once into the data dir (mode 0600). Changing it signs every wallet out |
| `LUSCA_PUBLIC_HOST` | request `Host` header | host named in the sign-in message (`lusca.ink` in production); the desktop neuron refuses a message for any other host |
| `LUSCA_CANONICAL_HOST` | empty | page requests arriving on `*.onrender.com` are redirected (301) to this host; API, WebSocket and health requests are not |
| `LUSCA_PAYOUTS` | `off` | `off` · `dryrun` (plan and publish each period, never sign or send) · `live` (send SOL) |
| `LUSCA_SOLANA_RPC` | `https://api.mainnet-beta.solana.com` | Solana JSON-RPC endpoint |
| `LUSCA_SOLANA_CLUSTER` | from the RPC URL | `mainnet-beta` · `devnet` · `custom` (Solscan links only) |
| `LUSCA_TREASURY_SECRET` | empty | treasury secret key, base58 or a JSON array of 64 bytes. Required for `live`. Store it as a secret, never in the repo |
| `LUSCA_TREASURY_ADDRESS` | empty | treasury address for balance reads without a key (`off` / `dryrun`) |
| `LUSCA_PAYOUT_EVERY_H` | `12` | period length in hours, aligned to UTC (12 → 00:00 / 12:00 UTC); 0.01–720 |
| `LUSCA_PAYOUT_SHARE` | `0.5` | share of (treasury balance − reserve − est. fees) paid per period |
| `LUSCA_PAYOUT_RESERVE_SOL` | `0.05` | never spent (≥ 0.002) |
| `LUSCA_PAYOUT_MAX_SOL` | `5` | pool cap per period |
| `LUSCA_PAYOUT_MAX_WALLET_SOL` | `1` | cap per wallet per period; INK above it carries over |
| `LUSCA_PAYOUT_MIN_SOL` | `0.001` | amounts below this carry over (≥ 0.0009) |
| `LUSCA_AUTH` | empty | desktop neuron only: session token sent as `auth` in `neuron.register` (same as `--auth`) |

**Client (read at build time by Vite)**

| var | default | |
|---|---|---|
| `VITE_LUSCA_HIDDEN_CLOSE_S` | `60` | a hidden tab closes its socket after this long and reconnects when visible (0 = never) |
| `VITE_LUSCA_RECONNECT_JITTER` | `0.5` | ± random fraction on reconnect delays (max 0.9) |
| `VITE_LUSCA_RELOAD_GUARD_S` | `60` | after a stale-deploy chunk error the page reloads once; a second automatic reload within this window is refused |

## Payouts

`server/payouts` closes a payout period every `LUSCA_PAYOUT_EVERY_H` hours (default 12, at 00:00 and
12:00 UTC) and pays SOL from the treasury wallet to verified wallets, split by the INK each wallet
earned in that period. `GET /api/payouts` returns the rules in force, the treasury balance, the
current period and the history; `GET /api/payouts/wallet/:address` returns one wallet's INK and
payouts; the WebSocket pushes `{ t: 'payout', overview }` on every change.

- **Pool:** `min(LUSCA_PAYOUT_MAX_SOL, LUSCA_PAYOUT_SHARE × (balance − LUSCA_PAYOUT_RESERVE_SOL − est. fees))`.
- **Split:** by period INK among verified wallets. A wallet receives at most
  `LUSCA_PAYOUT_MAX_WALLET_SOL` per period; INK above the cap carries over. Amounts under
  `LUSCA_PAYOUT_MIN_SOL` carry over.
- **Funding:** the owner's token creator fees are routed to the treasury wallet. No amount is
  guaranteed. When payouts are off (the default) the UI shows "Payouts not started — the payout pool
  has not been funded yet."; when they are live and the treasury holds nothing above the reserve, it
  says so and the period pool is 0 SOL.
- **Verification:** a wallet signs one plain-text message (`GET /api/auth/nonce` →
  `POST /api/auth/verify`), which returns a 30-day token. The browser and the desktop neuron send it
  as `auth` in `neuron.register`; only INK earned under a valid token is credited to the wallet.
  Desktop: `--auth <token>` reuses a token from the Node page (preferred), or
  `npx tsx scripts/neuron.ts --keypair <file>` signs locally with a dedicated payout-only keypair
  (`solana-keygen new -o lusca-payout.json`), never a wallet that holds funds.
- **Safety:** each period plan and every signed transaction are written to `<LUSCA_DATA>` before
  broadcast, so a restart re-checks signatures and never pays a row twice.

**Modes**

| `LUSCA_PAYOUTS` | behaviour |
|---|---|
| `off` (default) | no periods close; the treasury balance is still shown when an address is set |
| `dryrun` | periods close and the plan is published ("planned — no transfer"); nothing is signed or sent. Note: period INK resets at each dryrun close, as in `live` |
| `live` | needs `LUSCA_TREASURY_SECRET`; transfers are sent and linked on Solscan |

**Treasury key:** set `LUSCA_TREASURY_SECRET` only as a Render secret env var (`sync: false` in
`render.yaml`; enter it in the dashboard). Never commit it or paste it into logs. Keep only working
funds in that wallet.

**Devnet rehearsal** (throwaway keys only):

```bash
solana-keygen new --no-bip39-passphrase -o /tmp/treasury.json   # throwaway treasury
solana airdrop 2 $(solana-keygen pubkey /tmp/treasury.json) -u devnet
LUSCA_PAYOUTS=live LUSCA_SOLANA_RPC=https://api.devnet.solana.com \
LUSCA_TREASURY_SECRET="$(cat /tmp/treasury.json)" LUSCA_PAYOUT_EVERY_H=0.05 \
LUSCA_DATA=/tmp/lusca-devnet PORT=8805 npm start
npx tsx scripts/neuron.ts --server http://localhost:8805 --keypair /tmp/worker.json
```

`npx tsx server/payouts/_devnet.ts [dataDir]` runs the same rehearsal against the engine alone.

## Deploy (Render)

`render.yaml` is a Render Blueprint: one web service runs the API, the WebSocket and the built
frontend from a single Node process, with a 2 GB persistent disk for the dataset, the SEPIA
checkpoint and the INK ledger.

| setting | value |
|---|---|
| build | `npm ci --include=dev && npm run build` |
| start | `node --import tsx server/index.ts` |
| health check | `/api/health` |
| plan | Standard (1 CPU / 2 GB) |
| shutdown delay | `maxShutdownDelaySeconds: 30` (the server force-exits after 25 s) |

Create the service **from the Blueprint**, so the disk and the env vars apply; a service
created through the dashboard or API without the disk would write the ledger to ephemeral
storage (`LUSCA_REQUIRE_DISK=1` makes it refuse to boot instead). Production starts with an
empty ledger and dataset: do not upload the local `server/data`.

Environment for the deployed service (everything else keeps the defaults above):

| var | value | |
|---|---|---|
| `HOST` | `0.0.0.0` | listen on all interfaces |
| `LUSCA_TRUST_PROXY` | `1` | Render's edge is one proxy hop; per-IP limits see the real client |
| `LUSCA_DATA` | `/var/data/lusca` | on the persistent disk |
| `LUSCA_REQUIRE_DISK` | `1` | refuse to boot if the disk is not mounted |
| `LUSCA_AGENTS` | `24` | data agents |
| `LUSCA_CORPUS_CHARS` | `24000000` | SEPIA's in-memory corpus cap |
| `LUSCA_MEMORY_PAGES` | `20000` | pages kept in memory for search and GPU jobs |
| `LUSCA_TRAIN_DUTY` | `0.6` | share of one core the trainer may use |
| `NODE_OPTIONS` | `--max-old-space-size=1200` | heap ceiling inside 2 GB |
| `LUSCA_DATASET_MAX_MB` | `350` | rotate `dataset.jsonl` into an archive past 350 MB |
| `LUSCA_DATASET_KEEP` | `3` | keep the 3 newest archives so the disk never fills |
| `LUSCA_ISSUE_MB_PER_SEC` | `1` | GPU job egress cap (bandwidth is billed per GB) |
| `LUSCA_BOT_CONTACT` | set in the dashboard | takedown contact; Render asks for it when the Blueprint is created |
| `LUSCA_PUBLIC_HOST` | `lusca.ink` | host named in the wallet sign-in message |
| `LUSCA_AUTH_SECRET` | secret, set in the dashboard | wallet session-token key (unset = generated on the disk) |
| `LUSCA_PAYOUTS` | `off` | switch to `dryrun`, then `live`, once the treasury is funded |
| `LUSCA_SOLANA_RPC` | `https://api.mainnet-beta.solana.com` | use a dedicated RPC provider for `live` |
| `LUSCA_PAYOUT_*` | defaults (12 h, 0.5, 0.05, 5, 1, 0.001) | payout rules, see [Payouts](#payouts) |
| `LUSCA_TREASURY_SECRET` | secret, set in the dashboard | treasury key; required for `live` |

After the first deploy:

1. Find the `[proxy] first forwarded request` line in the logs. It shows `remoteAddress`,
   `X-Forwarded-For` and the client it resolved to. If that client is a Cloudflare address (a
   `[proxy]` warning says so), set `LUSCA_TRUST_PROXY=2`. Leave `LUSCA_TRUSTED_PROXIES` unset
   unless the peer is outside the private ranges (another warning says so).
2. Set `LUSCA_BOT_CONTACT` if it is empty, then check `GET /api/bot`: the same contact appears
   in LuscaBot's user-agent and on `/privacy` and `/terms`.
3. Watch `/api/health` (`status`, `degraded[]`) from an external uptime monitor, and turn on a
   Render bandwidth / billing alert.
4. Rotate any Render API key that was shared while setting this up.

On Starter (0.5 CPU / 512 MB) use `LUSCA_AGENTS=12`, `LUSCA_CORPUS_CHARS=8000000`,
`LUSCA_MEMORY_PAGES=6000`, `LUSCA_TRAIN_DUTY=0.15`, `NODE_OPTIONS=--max-old-space-size=300`,
`LUSCA_DATASET_MAX_MB=200` and a 1 GB disk, plus `LUSCA_TOTAL_BUFFER_MB=48`,
`LUSCA_HARD_BUFFER_MB=4`, `LUSCA_MAX_CLIENTS=300`, `LUSCA_MAX_CLIENTS_PER_IP=8`,
`LUSCA_MAX_PENDING_MB=24`, `LUSCA_MAX_BIG_JOBS=2`, `LUSCA_ISSUE_MB_PER_SEC=0.5` and
`LUSCA_VERIFY_MS_PER_SEC=50`.

## Contact and takedown

`/privacy` and `/terms` point here. Questions, removal of your ledger entries, and requests from
site owners to keep LuscaBot off their pages go to the operator contact configured as
`LUSCA_BOT_CONTACT` on the running server. It is the address in LuscaBot's user-agent
(`LuscaBot/0.1 (+https://lusca.ink/docs/ethics; <contact>; respects robots.txt)`),
and `/privacy`, `/terms` and `GET /api/bot` show it too.

Site owners can opt out without asking: LuscaBot obeys `robots.txt` groups for `LuscaBot` and `*`,
the groups of the AI-training bots it lists (GPTBot, CCBot, Google-Extended, ClaudeBot,
anthropic-ai, Applebot-Extended, meta-externalagent, Bytespider, PerplexityBot, cohere-ai,
Amazonbot), and `Content-Signal: ai-train=no` in `robots.txt` or a response header.

Operators handle a takedown with the denylist, `<LUSCA_DATA>/denylist.json`, a JSON array
that is re-read every 60 s with no restart (on Render, edit it from the service Shell):

```json
[
  "example.com",
  "news.example.net/private/",
  { "host": "example.io", "reason": "owner request", "added": "2026-10-05" }
]
```

A bare host covers its subdomains, and `host/path` is a prefix on that exact host. Listed URLs
are never fetched (not even `robots.txt`), queued URLs are dropped, and stored pages are hidden
from search, recent pages and GPU jobs. `dataset.jsonl` itself is not rewritten; purging stored
text is a separate step.


## Tests and checks

```bash
npm test             # neuron coordinator, wallet auth and payout engine tests
npm run typecheck    # client + server
npm run lint         # oxlint
npx tsx shared/sepia/_test.ts     # SEPIA math: gradient check, f16 codec, determinism
```

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) for setup, tests and
code style, and [SECURITY.md](SECURITY.md) before reporting a vulnerability (please do not open a
public issue for one).

## License

MIT. See [LICENSE](LICENSE).

---

<sub>Built by <a href="https://github.com/BastianMIllan">Bastian Milan</a> · <a href="https://x.com/Kvothe_Web3">@Kvothe_Web3</a></sub>
