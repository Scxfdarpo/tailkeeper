import * as fs from "node:fs";
import * as path from "node:path";
import { CoinGeckoClient } from "./coingecko.js";
import { loadConfig } from "./config.js";
import { Journal } from "./journal.js";
import { JOURNAL_PATH, STATE_PATH } from "./paths.js";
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

/**
 * One full rebalance cycle, end to end:
 *   1. build the universe from live CoinGecko data (snapshot committed)
 *   2. score the universe, select the equal-weight top-25 basket
 *   3. plan the rebalance against the current portfolio (turnover cap,
 *      drawdown circuit-breaker, explicit 25 bps fee model)
 *   4. apply the fills at CoinGecko reference prices, persist the new
 *      portfolio state
 * Every step is journaled in the hash chain (kinds: universe, scores,
 * fills, state). The Phase-3 anchor layer will sign the cycle's head
 * hash on Solana devnet; `npm run reconcile` replays all of it.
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
  console.log(
    `journal: ${journal.length} records, head ${journal.head.slice(0, 12)}…; client: ${stats.liveCalls} live calls, ${stats.cacheHits} cache hits`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
