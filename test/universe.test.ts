import assert from "node:assert/strict";
import { test } from "node:test";
import type { MarketCoin } from "../src/coingecko.js";
import { decideUniverse, REASON, UNIVERSE_FILTERS } from "../src/universe.js";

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

test("a clean long-tail token is included with its deciding values", () => {
  const [d] = decideUniverse([
    coin({ id: "tail", market_cap_rank: 900, market_cap: 250_000, total_volume: 42_000 }),
  ]);
  assert.equal(d!.included, true);
  assert.deepEqual(d!.reasons, [REASON.INCLUDED]);
  assert.equal(d!.values.rank, 900);
  assert.equal(d!.values.marketCap, 250_000);
  assert.equal(d!.values.volume24h, 42_000);
});

test("majors are excluded by rank even when everything else passes", () => {
  const [d] = decideUniverse([coin({ id: "solana", market_cap_rank: 6 })]);
  assert.equal(d!.included, false);
  assert.deepEqual(d!.reasons, [REASON.MAJOR_RANK]);
});

test("floor failures stack: every applicable reason is recorded", () => {
  const [d] = decideUniverse([
    coin({
      id: "dust",
      market_cap_rank: 42, // major
      market_cap: 10_000, // below the $50k floor
      total_volume: 500, // below the $10k floor
    }),
  ]);
  assert.equal(d!.included, false);
  assert.deepEqual(d!.reasons, [
    REASON.MAJOR_RANK,
    REASON.MCAP_BELOW_FLOOR,
    REASON.VOLUME_BELOW_FLOOR,
  ]);
});

test("missing values are their own reasons, distinct from below-floor", () => {
  const [d] = decideUniverse([
    coin({ id: "ghost", current_price: null, market_cap: null, total_volume: null }),
  ]);
  assert.equal(d!.included, false);
  assert.deepEqual(d!.reasons, [
    REASON.PRICE_MISSING,
    REASON.MCAP_MISSING,
    REASON.VOLUME_MISSING,
  ]);
});

test("boundary values pass: rank 201, mcap exactly at floor, volume at floor", () => {
  const [d] = decideUniverse([
    coin({
      id: "edge",
      market_cap_rank: UNIVERSE_FILTERS.majorsMaxRank + 1,
      market_cap: UNIVERSE_FILTERS.minMarketCapUsd,
      total_volume: UNIVERSE_FILTERS.minVolume24hUsd,
    }),
  ]);
  assert.equal(d!.included, true);
});
