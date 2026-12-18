# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately, not in a public issue:

- GitHub: **Security → Report a vulnerability** on this repository (private advisory), or
- the operator contact a running server shows at `/privacy` (also returned by `GET /api/bot`).

Include what you found, how to reproduce it and its impact. We aim to acknowledge reports within
3 days and to keep you informed until a fix ships. Please allow reasonable time for a fix before
disclosing, and do not access other people's data, disrupt the service or move funds while testing.

In scope: the server (`server/`), the wire protocol (`shared/`), the web client (`src/`), the
desktop neuron (`scripts/neuron.ts`, `neuron.mjs`), the INK ledger and the payout engine. Of
particular interest:

- earning INK without doing the work, including passing training-gradient checks or audits with
  fabricated gradients;
- redirecting another identity's INK or session;
- anything that could make the payout engine sign an unintended transaction.

## Secrets

- Never commit secrets. `.gitignore` excludes `.env*`, `server/data/`, `keys/`, keypair files and
  checkpoints; still check `git status` before every commit.
- `LUSCA_TREASURY_SECRET` (the treasury signing key) is set only as a secret environment variable on
  the host (on Render: `sync: false` in `render.yaml`, entered in the dashboard). The server never
  writes it to disk or logs. Keep only working funds in the treasury wallet.
- `LUSCA_AUTH_SECRET` signs wallet session tokens; rotating it signs every wallet out.
- `<LUSCA_DATA>/hash.salt` protects hashed device ids and IPs in public payloads. Back it up with the
  ledger and treat it as a secret.
- If a secret is exposed (committed, pasted into an issue or a log), rotate it immediately. Removing
  it from git history is not enough.

## For neuron operators

LUSCA never asks for a transaction, a private key or a seed phrase. Wallet verification is one signed
plain-text message. For the desktop neuron use `--auth <token>` or a dedicated payout-only keypair
(`--keypair`), never a wallet that holds funds. Build `neuron.mjs` from this repository
(`npm run build:neuron`) rather than taking a copy from anyone else.
