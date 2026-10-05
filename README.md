# LUSCA — eight arms, one mind

A living swarm of autonomous agents that reads the crypto web, keeps only signal, and trains a
language model from scratch — while you watch every arm think. Plug in your GPU through the
browser and earn INK for work the network can verify.

> LUSCA is a legendary giant octopus said to live in the blue holes of the Bahamas. Two-thirds of an
> octopus's neurons live in its arms; each arm tastes, decides and grabs on its own. So do our agents.

## Run it

Requires Node 20+ (tested on Node 24).

```bash
npm install
npm run dev
```

Open **http://localhost:5173**. `npm run dev` starts both:

| process | port | what |
|---|---|---|
| `server` (tsx) | 8787 | crawler agents, SEPIA trainer, GPU neuron coordinator, REST + WebSocket |
| `web` (vite) | 5173 | the app (proxies `/api` and `/ws` to 8787) |

Production-style single process (builds the frontend and serves it from the API server):

```bash
npm start            # → http://localhost:8787
```

### Environment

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
| `LUSCA_SHUTDOWN_TIMEOUT_S` | `25` | force exit after this many seconds of graceful shutdown (above the crawler's 15 s drain) |
| `LUSCA_LEDGER_RESET` | off | `1` = start a fresh INK ledger when `ledger.json` is unreadable |
| `LUSCA_CORS_ORIGINS` | empty | extra allowed origins, comma list |
| `LUSCA_DATASET_MAX_MB` | `2048` | rotate `dataset.jsonl` into an archive past this size (0 = never) |
| `LUSCA_DATASET_KEEP` | `0` | archives kept (0 = all) |
| `LUSCA_MEMORY_PAGES` | `20000` | pages kept in memory for search and GPU jobs |
| `LUSCA_CORPUS_CHARS` | `24000000` | SEPIA's in-memory corpus cap |
| `LUSCA_TRAIN_DUTY` | `0.85` | share of one core the trainer may use |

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

**Crawler identity and opt-outs**

| var | default | |
|---|---|---|
| `LUSCA_BOT_URL` | `https://lusca.onrender.com/docs/ethics` | page linked from LuscaBot's user-agent |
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

**Client (read at build time by Vite)**

| var | default | |
|---|---|---|
| `VITE_LUSCA_HIDDEN_CLOSE_S` | `60` | a hidden tab closes its socket after this long and reconnects when visible (0 = never) |
| `VITE_LUSCA_RECONNECT_JITTER` | `0.5` | ± random fraction on reconnect delays (max 0.9) |
| `VITE_LUSCA_RELOAD_GUARD_S` | `60` | after a stale-deploy chunk error the page reloads once; a second automatic reload within this window is refused |
| `VITE_STATIC` | unset | `1` = static replay build (`npm run build:static`) |

### Other commands

```bash
npm run typecheck                       # client + server
npm run record                          # record 150 s of the live feed → public/replay/session.json
npm run build:static                    # static site in dist-static/ — replays the recording, no server needed
npm run preview:static                  # serve dist-static/ at http://localhost:4173
npx tsx scripts/neuron.ts               # desktop (CPU) neuron: joins the network, does verified jobs
```

### Measured on the dev machine (2026-10-04)

| | |
|---|---|
| crawl rate at default pace | ~300 pages/min, 24 agents, ≥2 s between requests to any one host |
| first 3 minutes | ~3,100 pages kept, ~8M tokens, 80+ hosts, 90% accept rate |
| SEPIA-0 | 187,104 params · ~48 steps/s on one CPU core · loss 4.56 → 2.3 within minutes |
| browser neuron | RTX 40-series (Lovelace) benchmarks ~14.6 TFLOPS via WebGPU → HADAL zone; 93/93 jobs server-verified |
| server memory | ~80 MB heap, ~380 MB RSS (incl. trainer worker) |

## What is real

Everything on screen is driven by the running system — nothing is a canned animation.

- **Crawler** (`server/crawler`): 24 agents on 8 arms (sectors) really fetch the crypto web.
  `robots.txt` honored, identifies as `LuscaBot`, one request per host, crawl-delay respected,
  2 MB cap, HTML only. Each agent seeks → fetches → parses → **tastes** (crypto-relevance score
  from a weighted lexicon) → dedupes (64-bit SimHash) → stores (GPT tokenizer count), narrating
  every decision as a trace. Accepted pages are appended to `server/data/dataset.jsonl`.
- **SEPIA-0** (`server/trainer`): a character-level MLP language model trained continuously in a
  worker thread on the accepted text. Real backprop, Adam, checkpoints. Loss curve and samples
  stream to the UI; `/sepia` lets you talk to it.
- **Neurons** (`src/lib/gpu`, `server/neurons`): the browser detects your GPU with WebGPU,
  benchmarks it with a tiled WGSL matmul, assigns a depth zone (EPI → HADAL), then runs
  near-duplicate jobs (hashed word vectors) over the corpus on your GPU. The coordinator re-computes random
  rows of every job on CPU; pass → INK. Results flag real duplicates in the dataset.
- **Replay**: if no server is reachable, the client replays a recorded real session
  (`public/replay/session.json`); with no recording either, a clearly-labelled `SIM` feed runs.

## Map

```
shared/        wire protocol, sectors (8 arms), vectorizer — used by server + client
server/        index.ts (HTTP + WS), crawler/, trainer/, neurons/
scripts/       record.ts (replay capture), neuron.ts (desktop neuron)
src/
  components/creature/   the WebGL octopus (three.js, point-cloud body, live filaments)
  components/obs/        observatory panels: roster, inspector, pipeline, tape
  components/shell/      top bar, status bar, logo, boot sequence, legal-page layout, error panel styles
  components/ErrorBoundary.tsx   crash panel + one-time reload after a deploy replaced the chunks
  lib/                   live connection, store, bus, hooks, wallet, gpu/
  pages/                 Landing, Observatory, Agents, Node, Sepia, Earn, Docs, Privacy, Terms, NotFound
DESIGN.md      the design system
```

## Notes

- Testnet. INK are points for verified work — not a token, not a security, not a promise of money.
- Wallet connect (Phantom) only reads your address to attribute INK. LUSCA never asks for a
  signature or a transaction. The server accepts only a Solana (base58) or EVM (`0x` + 40 hex)
  address; anything else counts as no wallet.
- Public payloads (leaderboard, neuron list) carry salted hashes, never raw device ids or IPs.
  Every INK credit is appended to `<LUSCA_DATA>/issuance.log` (hashed ids), the start of an audit trail.
- `/privacy` and `/terms` are testnet drafts, not legal advice.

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
| `LUSCA_AGENTS` | `24` | crawler agents |
| `LUSCA_CORPUS_CHARS` | `24000000` | SEPIA's in-memory corpus cap |
| `LUSCA_MEMORY_PAGES` | `20000` | pages kept in memory for search and GPU jobs |
| `LUSCA_TRAIN_DUTY` | `0.6` | share of one core the trainer may use |
| `NODE_OPTIONS` | `--max-old-space-size=1200` | heap ceiling inside 2 GB |
| `LUSCA_DATASET_MAX_MB` | `350` | rotate `dataset.jsonl` into an archive past 350 MB |
| `LUSCA_DATASET_KEEP` | `3` | keep the 3 newest archives so the disk never fills |
| `LUSCA_ISSUE_MB_PER_SEC` | `1` | GPU job egress cap (bandwidth is billed per GB) |
| `LUSCA_BOT_CONTACT` | set in the dashboard | takedown contact; Render asks for it when the Blueprint is created |

After the first deploy:

1. Find the `[proxy] first forwarded request` line in the logs. It shows `remoteAddress`,
   `X-Forwarded-For` and the client it resolved to. If that client is a Cloudflare address (a
   `[proxy]` warning says so), set `LUSCA_TRUST_PROXY=2`. Leave `LUSCA_TRUSTED_PROXIES` unset
   unless the peer is outside the private ranges (another warning says so).
2. Set `LUSCA_BOT_CONTACT` if it is empty, then check `GET /api/bot`: the same contact appears
   in the crawler's user-agent and on `/privacy` and `/terms`.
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
(`LuscaBot/0.1 (+https://lusca.onrender.com/docs/ethics; <contact>; respects robots.txt)`),
and `/privacy`, `/terms` and `GET /api/bot` show it too.

Site owners can opt out without asking: LuscaBot obeys `robots.txt` groups for `LuscaBot` and `*`,
the groups of the AI-training crawlers it lists (GPTBot, CCBot, Google-Extended, ClaudeBot,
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
