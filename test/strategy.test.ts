import assert from "node:assert/strict";
import { test } from "node:test";
import type { MarketCoin } from "../src/coingecko.js";
import {
  applyOutcome,
  FEE_RATE,
  initialState,
  planRebalance,
  scoreUniverse,
  selectBasket,
  TURNOVER_CAP_FRACTION,
  type PortfolioState,
} from "../src/strategy.js";

function coin(partial: Partial<MarketCoin> & { id: string }): MarketCoin {
  return {
    symbol: partial.id,
    name: partial.id,
    current_price: 1,
    market_cap: 1_000_000,
    market_cap_rank: 500,
    total_volume: 100_000,
    price_change_percentage_24h: 0,
    price_change_percentage_7d: 0,
    price_change_percentage_30d: 0,
    circulating_supply: 1_000_000,
    last_updated: "2026-12-08T00:00:00.000Z",
    ...partial,
  };
}

/** 30 coins with strictly increasing momentum/liquidity, ids c00..c29. */
function ladder(n = 30): MarketCoin[] {
  return Array.from({ length: n }, (_, i) =>
    coin({
      id: `c${String(i).padStart(2, "0")}`,
      price_change_percentage_7d: i,
      price_change_percentage_30d: i,
      price_change_percentage_24h: 1, // constant |24h| -> vol percentile mid for all
      total_volume: 10_000 * (i + 1),
      market_cap: 1_000_000 + i,
    }),
  );
}

test("basket selection is stable and deterministic", () => {
  const coins = ladder();
  const a = selectBasket(scoreUniverse(coins)).map((b) => b.id);
  const b = selectBasket(scoreUniverse([...coins].reverse())).map((x) => x.id);
  assert.deepEqual(a, b); // input order must not matter
  assert.equal(a.length, 25);
  // Highest momentum + liquidity names win; the top of the ladder leads.
  assert.equal(a[0], "c29");
  assert.equal(a[24], "c05");
  assert.ok(!a.includes("c04"));
});

test("score components stay within [0, 1]", () => {
  for (const s of scoreUniverse(ladder())) {
    assert.ok(s.score >= 0 && s.score <= 1, `score ${s.score}`);
    assert.ok(s.components.momentum >= 0 && s.components.momentum <= 1);
    assert.ok(s.components.liquidity >= 0 && s.components.liquidity <= 1);
    assert.ok(s.components.volatilityBand >= 0 && s.components.volatilityBand <= 1);
  }
});

test("fee arithmetic: fee = notional * 25bps on every fill", () => {
  const state = initialState();
  const prices = new Map([["aaa", 2]]);
  const outcome = planRebalance(state, ["aaa"], (id) => prices.get(id) ?? null);
  assert.equal(outcome.fills.length, 1);
  const fill = outcome.fills[0]!;
  assert.equal(fill.side, "buy");
  assert.ok(Math.abs(fill.feeUsd - fill.notionalUsd * FEE_RATE) < 1e-9);
  assert.ok(Math.abs(fill.qty * fill.priceUsd - fill.notionalUsd) < 1e-9);
  // Cash after: spent notional + fee exactly.
  const next = applyOutcome(state, outcome, (id) => prices.get(id) ?? null, 1);
  assert.ok(Math.abs(next.cashUsd - (100_000 - fill.notionalUsd - fill.feeUsd)) < 1e-9);
  assert.ok(Math.abs(next.totalFeesUsd - fill.feeUsd) < 1e-9);
});

test("turnover cap: traded notional never exceeds the cap fraction of NAV", () => {
  // Hold 4 names at $25k each; the new basket is 4 entirely different
  // names -> desired turnover is 200% of NAV, cap is 50%.
  const state: PortfolioState = {
    cycle: 1,
    navUsd: 100_000,
    cashUsd: 0,
    peakNavUsd: 100_000,
    totalFeesUsd: 0,
    totalFills: 4,
    positions: ["a", "b", "c", "d"].map((id) => ({
      id,
      qty: 25_000,
      priceUsd: 1,
    })),
  };
  const priceOf = () => 1;
  const outcome = planRebalance(state, ["e", "f", "g", "h"], priceOf);
  assert.equal(outcome.breakerTripped, false);
  assert.ok(
    outcome.turnoverUsd <= TURNOVER_CAP_FRACTION * 100_000 + 1e-6,
    `turnover ${outcome.turnoverUsd} exceeds cap`,
  );
  assert.ok(outcome.turnoverUsd > 0);
  // Sells are scaled to half the book: only ~$25k of sells can fund buys.
  const sellNotional = outcome.fills
    .filter((f) => f.side === "sell")
    .reduce((s, f) => s + f.notionalUsd, 0);
  assert.ok(Math.abs(sellNotional - 25_000) < 1e-6, `sells ${sellNotional}`);
});

test("circuit breaker: drawdown at/over the threshold blocks all trades", () => {
  const state: PortfolioState = {
    cycle: 3,
    navUsd: 100_000,
    cashUsd: 0,
    peakNavUsd: 100_000,
    totalFeesUsd: 0,
    totalFills: 10,
    positions: [{ id: "a", qty: 100_000, priceUsd: 1 }],
  };
  // Price falls 20%: drawdown 0.20 > 0.15 threshold -> breaker trips.
  const tripped = planRebalance(state, ["a"], () => 0.8);
  assert.equal(tripped.breakerTripped, true);
  assert.equal(tripped.fills.length, 0);
  assert.equal(tripped.turnoverUsd, 0);
  assert.ok(Math.abs(tripped.drawdown - 0.2) < 1e-12);

  // A 14% drawdown stays under the threshold and trades again.
  const aboveLine = planRebalance(state, ["a"], () => 0.86);
  assert.equal(aboveLine.breakerTripped, false);
});

test("initial deployment is exempt from the turnover cap", () => {
  const state = initialState();
  const basket = ladder(25).map((c) => c.id);
  const outcome = planRebalance(state, basket, () => 1);
  assert.equal(outcome.fills.length, 25);
  assert.ok(outcome.turnoverUsd > TURNOVER_CAP_FRACTION * 100_000);
});

test("plan + apply round-trips: replaying the same inputs is bit-identical", () => {
  const state = initialState();
  const priceOf = (id: string) => (id === "x" ? 3 : 1);
  const o1 = planRebalance(state, ["x", "y"], priceOf);
  const o2 = planRebalance(state, ["x", "y"], priceOf);
  assert.deepEqual(o1, o2);
  const s1 = applyOutcome(state, o1, priceOf, 1);
  const s2 = applyOutcome(state, o2, priceOf, 1);
  assert.deepEqual(s1, s2);
  // NAV only leaks the fees.
  assert.ok(Math.abs(s1.navUsd - (100_000 - o1.feesUsd)) < 1e-6);
});
