# TailKeeper

**An autonomous agent that operates a rules-based index of Solana's long tail — 200+ tokens nobody watches — rebalancing itself on a fixed cycle, with every decision hash-anchored on Solana devnet and every number traceable to a CoinGecko API response.**

Built for the **Long Tail hackathon (CoinGecko × Superteam), AI Agents track** — December 2026.

> Status: under active development (hackathon build window, 1–15 Dec 2026).
> Live-run evidence, run statistics and the demo video link will be added here as the run progresses.

## What it does

- **Universe builder** — pulls Solana's long tail from CoinGecko (onchain token list, Solana-ecosystem markets, onchain data), filters out the majors (top-200 by market cap) and dead/scam-grade pools with liquidity and volume floors. Every filter decision records the CoinGecko values that caused it.
- **Strategy engine** — deterministic, no LLM in the money path: scores the universe on momentum, liquidity and volatility bands; holds an equal-weight basket of the top 25; rebalances on a fixed daily cycle with turnover caps and a circuit-breaker. Fills are executed at CoinGecko reference prices and labelled as such.
- **On-chain anchors** — for every cycle the agent signs a Solana devnet Memo transaction containing the journal hash, the CoinGecko snapshot hash and the portfolio state hash: a tamper-evident, explorer-verifiable chain of custody for every decision.
- **Journal + reconciler** — an append-only, hash-chained journal records universe, scores, fills and portfolio state per cycle. An independent reconcile script recomputes the entire run from the committed CoinGecko snapshots and verifies the hash chain and every devnet anchor (target: EXACT).
- **Dashboard + daily brief** — a static dashboard shows the live basket, index vs SOL benchmark, every cycle with links to its devnet anchor transaction and source data, and the reconciliation status.

## Setup

Requirements: Node.js ≥ 20, npm. No Rust, no Anchor, no Solana CLI — everything on-chain is done with `@solana/web3.js`.

```bash
git clone https://github.com/Scxfdarpo/tailkeeper.git
cd tailkeeper
npm install
cp .env.example .env        # fill in COINGECKO_API_KEY if you have one
npm test                    # unit tests (journal hash chain)
npm run probe               # fetch the Solana long-tail universe once, print its size
npm run wallet:init         # create the devnet agent wallet + request a faucet airdrop
npm run anchor-test         # write one Memo anchor transaction on devnet
```

The CoinGecko client works **keyless** (public API, with disk cache and pacing) and automatically uses a Demo or Analyst/Pro key from `.env` when present. See `.env.example` for all settings. The agent wallet keypair lives outside this repo (path in `.env`) and is never committed.

## How CoinGecko API is used

CoinGecko data is the core of the product — the universe *is* CoinGecko's Solana long tail:

- **Onchain token list (Solana)** — `tokens.coingecko.com/solana/all.json`: every token CoinGecko tracks on Solana; the raw material of the universe.
- **`/coins/markets` with `category=solana-ecosystem`** — market cap, price, 24h volume and rank for ecosystem coins; drives the top-200 exclusion and the liquidity/volume floors.
- **`/coins/markets` batch by id** — per-cycle reference prices and scoring inputs for the basket candidates.
- **Onchain endpoints (Analyst tier, when the key is present)** — pool/token data for liquidity checks on tokens without a centralised listing.

All responses go through a disk cache with rate-limit backoff; every number the agent acts on is stored as a snapshot in this repo, so any decision can be traced back to the exact CoinGecko response that caused it. Data provided by CoinGecko — see Attribution below.

## How Solana is used

Solana devnet only; no custom programs, no real funds.

- The agent operates its **own Solana wallet** (keypair generated locally, stored outside the repo) and **signs transactions itself**.
- For every rebalance cycle it submits a **Memo program** transaction whose payload is `tailkeeper:v1:<cycle>:<journal-hash>:<snapshot-hash>:<state-hash>` — anchoring the cycle's evidence on-chain, verifiable by anyone on the Solana Explorer.
- The wallet's devnet SOL balance and full transaction history are public, so the anchor chain can be audited independently of this repo.

## Attribution

Market and onchain data: [CoinGecko](https://www.coingecko.com) — data provided by the CoinGecko API, shown in accordance with the CoinGecko attribution guide. Solana devnet anchors are verifiable on the [Solana Explorer](https://explorer.solana.com/?cluster=devnet).

## Repository layout

```
src/         agent code (CoinGecko client, journal, wallet, probe, anchor test)
test/        unit tests
data/        committed CoinGecko snapshots, probe summaries, run evidence
```

## Screenshots / demo

<!-- TODO (before submission): 2–4 screenshots/GIFs of the dashboard + link to the ≤3-minute demo video. -->
