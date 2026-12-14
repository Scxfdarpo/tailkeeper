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
npm test                    # unit tests (journal hash chain, universe floors, strategy)
npm run probe               # fetch the Solana long-tail universe once, print its size
npm run universe            # production universe build: snapshot + journal + summary
npm run cycle               # one full rebalance cycle against live CoinGecko data
npm run reconcile           # independently replay the journal from the snapshots -> EXACT
npm run wallet:init         # create the devnet agent wallet + request a faucet airdrop
npm run anchor-test         # write one Memo anchor transaction on devnet
npm run anchor-pending      # settle anchors that failed to land when their cycle closed
npm run dashboard           # regenerate the static dashboard in docs/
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
- For every rebalance cycle it submits a **Memo program** transaction whose payload is `tailkeeper:v1:cycle:<n>:<journal-hash>:<snapshot-hash>:<state-hash>` — the three hashes in full (the payload is ~216 bytes, inside the Memo program's 566-byte limit), anchoring the cycle's evidence on-chain, verifiable by anyone on the Solana Explorer. Confirmation is polled over HTTP, and an anchor that cannot land (flaky RPC, …) waits in a persistent pending queue and settles in a later run — the journal records the delay honestly (`anchor-pending`, then `anchor` with `delayed: true`).
- The wallet's devnet SOL balance and full transaction history are public, so the anchor chain can be audited independently of this repo.

## Attribution

Market and onchain data: [CoinGecko](https://www.coingecko.com) — data provided by the CoinGecko API, shown in accordance with the CoinGecko attribution guide. Solana devnet anchors are verifiable on the [Solana Explorer](https://explorer.solana.com/?cluster=devnet).

## Strategy — the exact rules

Deterministic; no LLM anywhere in the decision path. The same pure
functions (`src/strategy.ts`) drive the live cycle and the reconciler, so
a cycle replayed from its snapshot reproduces every number bit-for-bit.

**Universe floors** (applied to CoinGecko's Solana-ecosystem markets
listing; every token's decision record keeps the values that decided it):
exclude global market-cap rank ≤ 200; require a live price, market cap
≥ $50,000 and 24h volume ≥ $10,000.

**Scoring** (per universe member, components in [0, 1]; raw values become
mid-rank percentiles within the universe):

- momentum raw = 0.6 · (7d % change) + 0.4 · (30d % change) — if only one
  is present it is used alone; if neither, the component is 0
- liquidity raw = 24h volume (USD)
- volatility raw = |24h % change| (fallback |7d % change|; if neither, the
  percentile is 0.5); band score = 1 − 2·|volPct − 0.5|, peaking at median
  volatility — the band prefers neither dead nor manic names
- **score = 0.5 · momentum + 0.3 · liquidity + 0.2 · volatility band**

Ranking: score desc, then market cap desc, then CoinGecko id asc. The
basket is the **top 25, equal-weighted**.

> **A note on what can end up in the basket:** CoinGecko's
> Solana-ecosystem listing includes tokenized-stock listings (for
> example xStocks and Ondo tokenized stocks). They are Solana-ecosystem
> listings like any other, and the index is **rules-based and
> category-blind**: if a tokenized stock passes the same floors and
> scores in the top 25, it is held; if it doesn't, it isn't. There is
> deliberately **no post-hoc filter** removing them for appearances —
> the rules you see above are the whole strategy, and the reconciler
> replays them exactly.

**Rebalance** (daily cycle): targets are equal weight over pre-trade NAV.
Trades under $25 are dust and skipped (except full exits). Total traded
notional is capped at **50% of NAV** per cycle by proportional scaling
(the initial all-cash deployment is exempt). Sells execute before buys; a
buy is clamped to the cash available. **Circuit-breaker:** if
mark-to-market NAV is **≥ 15% below the running peak NAV**, the cycle
trades nothing. **Fee model:** 25 bps of notional on every fill (a buy
costs notional + fee; a sell yields notional − fee), executed at the
cycle's CoinGecko reference prices against a $100,000 reference portfolio
(no real funds).

**Phase-2 dry run (keyless CoinGecko):** universe **764** tokens
(5,000 ecosystem rows decided, 4,236 excluded with reasons);
cycle-0001 selected the top-25 basket and executed **25 fills, turnover
$99,750.62, fees $249.38**, end NAV $99,750.62. `npm run reconcile`
replays the journal from the committed snapshots and reports **EXACT**.

**Phase 3 — anchors live (6 Dec 2026):** the agent wallet
(`9RpQrshG746XDgJxQqiT8E1RhqnpZS3vyYZpKE4Xgu5G`, devnet) holds 10 SOL
from the official faucet. Cycle-0002 ran end-to-end with anchoring:
universe **761** tokens, **33 fills, turnover $49,306.99, fees
$123.27**, end NAV **$98,768.66**. Both cycles are anchored on devnet —
cycle-0001 retroactively via the pending queue (it closed before the
anchor layer existed; its anchor record is marked `delayed: true`):

- cycle-0001: [GzFHr62r…pQ9M98B](https://explorer.solana.com/tx/GzFHr62ro8hubQs4RaKZfhQqpw5cZSW2bLbVjcqpqS7jCjnCXox1Jf5Cpp5ae1V2vCeuCL34WWZ2nG32pQ9M98B?cluster=devnet)
- cycle-0002: [29J7Rd77…6h13HKga4](https://explorer.solana.com/tx/29J7Rd77xrhdJyHz13n5JbmSpDTcRKAbLLeMakkjzucg9J3EHt5tZwUh3LugBdGa8fF4SgeCJjS7ebt6h13HKga4?cluster=devnet)

`npm run reconcile` now also fetches each anchor transaction from
devnet and checks its Memo payload against the journal: **2 anchors
verified, EXACT**. The live dashboard is generated with
`npm run dashboard` (see `docs/`).

## Repository layout

```
src/         agent code (CoinGecko client, universe builder, strategy,
             cycle runner, reconciler, journal, wallet, probe, anchors)
test/        unit tests (journal, universe floors, strategy fixtures)
data/        committed CoinGecko snapshots, probe summaries, run evidence
```

## Screenshots / demo

**Demo video (2:09, unlisted):** https://youtu.be/CdLy9A_XNNU

Final live run (cycle-0007, 2026-12-14): 7 cycles, 386 fills, 717-token
universe, final NAV $93,773.54 (−6.23% from $100,000; SOL benchmark
−3.20%), 7 devnet Memo anchors, independent reconcile verdict **EXACT**.
Live dashboard: https://scxfdarpo.github.io/tailkeeper/

![Universe from CoinGecko — 717 tokens survive the filters](docs/screenshots/universe.png)

![Final run — 7 live cycles, 386 fills, NAV vs SOL benchmark](docs/screenshots/final-run.png)

![Cycle-0007 devnet Memo anchor](docs/screenshots/anchor.png)

![Independent reconcile — EXACT](docs/screenshots/reconcile.png)
