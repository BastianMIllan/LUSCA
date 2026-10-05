# Contributing to LUSCA

Thanks for helping. This file covers setup, tests and the conventions the code follows.

## Setup

Requires Node 20+ (tested on Node 24) and npm.

```bash
git clone <your fork URL> lusca && cd lusca
npm install
npm run dev          # server on :8787, web app on :5173
```

Runtime data (dataset, SEPIA checkpoint, INK ledger, salts, auth secret) is written to
`server/data/` or `LUSCA_DATA` and is git-ignored. Never commit it.

## Before you open a pull request

```bash
npm test             # coordinator, wallet auth and payout engine tests
npm run typecheck    # client + server, must be clean
npm run lint         # oxlint
npx tsx shared/sepia/_test.ts   # when you touch SEPIA math, the GPU trainer or the gradient codec
```

If you change anything a user sees, run `npm run dev` and check the page in a browser at desktop
and phone widths. If you change the WGSL training kernels (`src/lib/gpu/train`), run the in-browser
self-test, which compares the GPU gradient against `shared/sepia` on a fixed batch.

## Where things live

- `shared/protocol.ts` is the wire contract between server, browser and desktop neuron. Changes
  must stay backward compatible: add optional fields; do not rename or repurpose existing ones.
- `shared/sepia/` is the single SEPIA implementation. The server audits neuron gradients against it,
  so the browser and desktop paths must produce the same math.
- `src/components/docs/facts.ts` transcribes every constant the in-app manual quotes. If you change a
  constant in the server, update it there in the same pull request.
- `server/neurons/` decides what earns INK. Changes there need a test in `server/neurons/_test.ts`.

## Code style

- TypeScript everywhere except the dependency-free `.mjs` modules shared with workers (each has a
  `.d.mts` next to it).
- Formatting follows the existing files: 2-space indent, single quotes, no semicolons in `src/`,
  lines up to about 150 columns.
- Prefer small, pure functions and explicit units in names (`ms`, `kb`, `flops`).
- No new runtime dependency without a reason in the pull request description.
- UI numbers come from the server. If a value is unavailable, show "—"; never fill in recorded or
  generated values.
- User-facing copy is plain and technical: say what the code does, label anything not built yet as
  planned, and do not promise returns.

## Commits and pull requests

- One topic per pull request, with a description of what changed and how you checked it.
- Do not include secrets, keypairs, `.env` files or anything from `server/data/`.
- By contributing you agree that your contribution is licensed under the MIT License in `LICENSE`.
