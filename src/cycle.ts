import * as fs from "node:fs";
import * as path from "node:path";
import { Connection } from "@solana/web3.js";
import {
  buildAnchorPayload,
  collectUnanchoredCycles,
  drainPendingAnchors,
  enqueuePending,
  explorerTxUrl,
  loadPendingAnchors,
  savePendingAnchors,
  type PendingAnchor,
} from "./anchor.js";
import { CoinGeckoClient } from "./coingecko.js";
import { loadConfig } from "./config.js";
import { Journal, readRecords } from "./journal.js";
import { JOURNAL_PATH, PENDING_ANCHORS_PATH, STATE_PATH } from "./paths.js";
import {
  applyOutcome,
  initialState,
  planRebalance,
  portfolioStateHash,
  scoreUniverse,
  selectBasket,
  type PortfolioState,
} from "./strategy.js";
import { buildUniverse } from "./universe.js";
import { loadKeypair } from "./wallet.js";

/**
 * One full rebalance cycle, end to end:
 *   1. build the universe from live CoinGecko data (snapshot committed)
 *   2. score the universe, select the equal-weight top-25 basket
 *   3. plan the rebalance against the current portfolio (turnover cap,
 *      drawdown circuit-breaker, explicit 25 bps fee model)
 *   4. apply the fills at CoinGecko reference prices, persist the new
 *      portfolio state
 *   5. anchor the cycle on Solana devnet: one Memo transaction carrying
 *      the journal head hash, the CoinGecko snapshot hash and the
 *      portfolio state hash (see anchor.ts for the payload format).
 * Every step is journaled in the hash chain (kinds: universe, scores,
 * fills, state, then anchor / anchor-pending). Anchoring is
 * failure-isolated: if the RPC or wallet is unavailable the cycle still
 * closes, the anchor waits in the pending queue, and the journal says
 * so. Cycles that closed before the anchor layer existed are queued
 * the same way and settle as delayed anchors. `npm run reconcile`
 * replays all of it, anchors included.
 */

function loadPriorState(): { state: PortfolioState; cycle: number } {
  if (!fs.existsSync(STATE_PATH)) {
    return { state: initialState(), cycle: 1 };
  }
  const state = JSON.parse(fs.readFileSync(STATE_PATH, "utf8")) as PortfolioState;
  return { state, cycle: state.cycle + 1 };
}

async function main(): Promise<void> {
  const config = loadConfig();
  const client = new CoinGeckoClient(config);
  const journal = new Journal(JOURNAL_PATH);
  const { state, cycle } = loadPriorState();
  const cycleId = `cycle-${String(cycle).padStart(4, "0")}`;

  console.log(`== ${cycleId} ==`);
  console.log(
    `CoinGecko mode: ${client.getStats().mode}${config.coingeckoApiKey ? "" : " (no API key set)"}`,
  );

  // 1. Universe.
  const built = await buildUniverse(client);
  const includedIds = built.snapshot.decisions
    .filter((d) => d.included)
    .map((d) => d.id)
    .sort();
  journal.append("universe", cycleId, {
    cycle,
    snapshotFile: built.snapshotFile,
    snapshotHash: built.snapshotHash,
    universeHash: built.universeHash,
    filters: built.snapshot.filters,
    counts: built.counts,
    includedIds,
  });
  console.log(
    `universe: ${built.counts.included} tokens (snapshot ${built.snapshotHash.slice(0, 12)}…, universe ${built.universeHash.slice(0, 12)}…)`,
  );

  // 2. Scores + basket.
  const includedSet = new Set(includedIds);
  const universeCoins = built.snapshot.markets.filter((c) => includedSet.has(c.id));
  const scored = scoreUniverse(universeCoins);
  const basket = selectBasket(scored);
  journal.append("scores", cycleId, {
    cycle,
    universeHash: built.universeHash,
    universeSize: scored.length,
    basket: basket.map((b) => ({
      id: b.id,
      symbol: b.symbol,
      score: b.score,
      components: b.components,
    })),
  });
  console.log(
    `basket (${basket.length}): ${basket.map((b) => b.symbol.toUpperCase()).join(", ")}`,
  );

  // 3. Plan.
  const priceById = new Map(
    built.snapshot.markets.map((c) => [c.id, c.current_price] as const),
  );
  const priceOf = (id: string): number | null => priceById.get(id) ?? null;
  const outcome = planRebalance(state, basket.map((b) => b.id), priceOf);
  journal.append("fills", cycleId, {
    cycle,
    breakerTripped: outcome.breakerTripped,
    drawdown: outcome.drawdown,
    navPreTradeUsd: outcome.navPreTradeUsd,
    turnoverUsd: outcome.turnoverUsd,
    feesUsd: outcome.feesUsd,
    fills: outcome.fills,
  });

  // 4. Apply + persist state.
  const newState = applyOutcome(state, outcome, priceOf, cycle);
  fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
  fs.writeFileSync(STATE_PATH, JSON.stringify(newState, null, 2) + "\n", "utf8");
  const stateHash = portfolioStateHash(newState);
  journal.append("state", cycleId, {
    cycle,
    stateHash,
    navUsd: newState.navUsd,
    cashUsd: newState.cashUsd,
    peakNavUsd: newState.peakNavUsd,
    totalFeesUsd: newState.totalFeesUsd,
    totalFills: newState.totalFills,
    positions: newState.positions.length,
  });

  const stats = client.getStats();
  console.log(
    outcome.breakerTripped
      ? `CIRCUIT BREAKER TRIPPED (drawdown ${(outcome.drawdown * 100).toFixed(2)}% >= 15%): no trades this cycle`
      : `fills: ${outcome.fills.length} (turnover $${outcome.turnoverUsd.toFixed(2)}, fees $${outcome.feesUsd.toFixed(2)})`,
  );
  console.log(
    `portfolio: NAV $${newState.navUsd.toFixed(2)} (cash $${newState.cashUsd.toFixed(2)}, ${newState.positions.length} positions, total fees $${newState.totalFeesUsd.toFixed(2)})`,
  );

  // 5. Anchor this cycle (and any earlier unanchored cycle) on devnet.
  await settleAnchors(config, journal, {
    cycle,
    cycleId,
    journalHash: journal.head,
    snapshotHash: built.snapshotHash,
    stateHash,
  });

  console.log(
    `journal: ${journal.length} records, head ${journal.head.slice(0, 12)}…; client: ${stats.liveCalls} live calls, ${stats.cacheHits} cache hits`,
  );
}

/**
 * Queue this cycle's anchor plus any earlier cycle that closed without
 * one, then try to settle the whole queue on devnet. Failures never
 * fail the cycle: what cannot land stays queued, and cycles queued in
 * this run get an honest `anchor-pending` journal record.
 */
async function settleAnchors(
  config: ReturnType<typeof loadConfig>,
  journal: Journal,
  current: {
    cycle: number;
    cycleId: string;
    journalHash: string;
    snapshotHash: string;
    stateHash: string;
  },
): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  let queue = loadPendingAnchors(PENDING_ANCHORS_PATH);
  const queuedThisRun = new Set<number>();

  // Earlier cycles that closed unanchored (e.g. cycle-0001, which ran
  // before the anchor layer existed) join the queue as delayed anchors.
  // (The current cycle also matches the scan — it gets its own entry
  // below, with no delay note.)
  for (const entry of collectUnanchoredCycles(
    readRecords(JOURNAL_PATH),
    "cycle closed before its anchor landed; settled later via the pending-anchor queue",
  )) {
    if (entry.cycle === current.cycle) continue;
    if (!queue.some((e) => e.cycle === entry.cycle)) queuedThisRun.add(entry.cycle);
    queue = enqueuePending(queue, entry);
  }

  const hashes = {
    journalHash: current.journalHash,
    snapshotHash: current.snapshotHash,
    stateHash: current.stateHash,
  };
  if (!queue.some((e) => e.cycle === current.cycle)) {
    queuedThisRun.add(current.cycle);
  }
  queue = enqueuePending(queue, {
    ...hashes,
    cycle: current.cycle,
    cycleId: current.cycleId,
    payload: buildAnchorPayload(current.cycle, hashes),
    queuedAt: now,
    attempts: 0,
    lastError: null,
    note: null,
  } satisfies PendingAnchor);
  savePendingAnchors(PENDING_ANCHORS_PATH, queue);

  const notePending = (entry: PendingAnchor, error: string): void => {
    journal.append("anchor-pending", entry.cycleId, {
      cycle: entry.cycle,
      payload: entry.payload,
      journalHash: entry.journalHash,
      snapshotHash: entry.snapshotHash,
      stateHash: entry.stateHash,
      error,
      queuedAt: entry.queuedAt,
    });
    console.log(
      `anchor: cycle ${entry.cycle} PENDING (${error}) — queued, will settle in a later run`,
    );
  };

  try {
    const keypair = loadKeypair(config.walletKeypairPath);
    const connection = new Connection(config.solanaRpcUrl, "confirmed");
    const { settled, failed } = await drainPendingAnchors(
      connection,
      keypair,
      journal,
      PENDING_ANCHORS_PATH,
      current.cycle,
    );
    for (const { entry, signature } of settled) {
      console.log(
        `anchor: cycle ${entry.cycle} on devnet${entry.cycle === current.cycle ? "" : " (delayed)"}: ${explorerTxUrl(signature)}`,
      );
    }
    for (const { entry, error } of failed) {
      if (queuedThisRun.has(entry.cycle)) notePending(entry, error);
    }
  } catch (err) {
    // Wallet unreadable or RPC unreachable before the drain even ran:
    // queue everything from this run as pending and close the cycle.
    const error = err instanceof Error ? err.message : String(err);
    for (const entry of loadPendingAnchors(PENDING_ANCHORS_PATH)) {
      if (queuedThisRun.has(entry.cycle)) notePending(entry, error);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
