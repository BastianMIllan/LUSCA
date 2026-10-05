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

| var | default | |
|---|---|---|
| `PORT` | `8787` | API/WebSocket port |
| `LUSCA_AGENTS` | `24` | genesis agents (3 per arm) |
| `LUSCA_PACE` | `1` | visual pacing of agent steps (0 = full speed) |
| `LUSCA_DATA` | `server/data` | dataset, model checkpoint, INK ledger |
| `HOST` | `127.0.0.1` | bind address (`0.0.0.0` to expose on your LAN) |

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
  components/shell/      top bar, status bar, logo, boot sequence
  lib/                   live connection, store, bus, hooks, wallet, gpu/
  pages/                 Landing, Observatory, Agents, Node, Sepia, Earn, Docs, NotFound
DESIGN.md      the design system
```

## Notes

- Testnet. INK are points for verified work — not a token, not a security, not a promise of money.
- Wallet connect (Phantom) only reads your address to attribute INK. LUSCA never asks for a
  signature or a transaction.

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

Environment for the deployed service:

| var | value | |
|---|---|---|
| `HOST` | `0.0.0.0` | listen on all interfaces |
| `LUSCA_TRUST_PROXY` | `1` | Render's edge is one proxy hop; per-IP limits see the real client |
| `LUSCA_DATA` | `/var/data/lusca` | on the persistent disk |
| `LUSCA_AGENTS` | `24` | crawler agents |
| `LUSCA_CORPUS_CHARS` | `24000000` | SEPIA's in-memory corpus cap |
| `LUSCA_MEMORY_PAGES` | `20000` | pages kept in memory for search and GPU jobs |
| `LUSCA_TRAIN_DUTY` | `0.6` | share of one core the trainer may use |
| `NODE_OPTIONS` | `--max-old-space-size=1200` | heap ceiling inside 2 GB |
| `LUSCA_DATASET_MAX_MB` | `350` | rotate `dataset.jsonl` into an archive past 350 MB |
| `LUSCA_DATASET_KEEP` | `3` | keep the 3 newest archives so the disk never fills |

On Starter (0.5 CPU / 512 MB) use `LUSCA_AGENTS=12`, `LUSCA_CORPUS_CHARS=8000000`,
`LUSCA_MEMORY_PAGES=6000`, `LUSCA_TRAIN_DUTY=0.15`, `NODE_OPTIONS=--max-old-space-size=300`,
`LUSCA_DATASET_MAX_MB=200` and a 1 GB disk.
