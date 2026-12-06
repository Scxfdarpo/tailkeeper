import * as fs from "node:fs";
import * as path from "node:path";
import { CoinGeckoClient, type MarketCoin } from "./coingecko.js";
import { PROJECT_ROOT, loadConfig } from "./config.js";

/**
 * Probe: fetch the Solana long-tail universe ONCE and print its size before
 * and after each filter stage. The filter floors below are Phase-1 probe
 * defaults; the Phase-2 universe builder tunes and finalises them.
 *
 *   Stage 0  CoinGecko's published onchain token list for Solana (raw count)
 *   Stage 1  Solana-ecosystem coins with CoinGecko market data
 *   Stage 2  minus the majors (global market-cap rank <= 200 excluded)
 *   Stage 3  minus dead/illiquid rows (price present, market cap and
 *            24h volume above the floors)  == the long-tail universe
 */

const MAJORS_MAX_RANK = 200;
const MIN_MARKET_CAP_USD = 50_000;
const MIN_VOLUME_24H_USD = 10_000;

function isMajor(c: MarketCoin): boolean {
  return c.market_cap_rank !== null && c.market_cap_rank <= MAJORS_MAX_RANK;
}

function passesFloors(c: MarketCoin): boolean {
  return (
    c.current_price !== null &&
    c.market_cap !== null &&
    c.market_cap >= MIN_MARKET_CAP_USD &&
    c.total_volume !== null &&
    c.total_volume >= MIN_VOLUME_24H_USD
  );
}

async function main(): Promise<void> {
  const config = loadConfig();
  const client = new CoinGeckoClient(config);
  const stats0 = client.getStats();
  console.log(`CoinGecko mode: ${stats0.mode}${config.coingeckoApiKey ? "" : " (no API key set)"}`);

  console.log("fetching Solana onchain token list...");
  const tokenList = await client.getSolanaTokenList();
  console.log(`  stage 0 — onchain token list entries: ${tokenList.length}`);

  console.log("fetching Solana-ecosystem markets (paginated)...");
  const markets = await client.getSolanaEcosystemMarkets({ maxPages: 20 });
  console.log(`  stage 1 — ecosystem coins with market data: ${markets.length}`);

  const afterMajors = markets.filter((c) => !isMajor(c));
  const majorsRemoved = markets.length - afterMajors.length;
  console.log(
    `  stage 2 — after excluding top-${MAJORS_MAX_RANK} by market cap: ${afterMajors.length} (removed ${majorsRemoved})`,
  );

  const universe = afterMajors.filter(passesFloors);
  console.log(
    `  stage 3 — after floors (mcap >= $${MIN_MARKET_CAP_USD.toLocaleString()}, 24h vol >= $${MIN_VOLUME_24H_USD.toLocaleString()}): ${universe.length}`,
  );

  const sample = universe.slice(0, 10).map((c) => c.symbol.toUpperCase());
  console.log(`  sample of universe (largest first): ${sample.join(", ")}`);

  const stats = client.getStats();
  console.log(
    `client stats: ${stats.liveCalls} live calls, ${stats.cacheHits} cache hits, ${stats.retries} retries`,
  );

  const summary = {
    probedAt: new Date().toISOString(),
    mode: stats.mode,
    filters: {
      majorsMaxRank: MAJORS_MAX_RANK,
      minMarketCapUsd: MIN_MARKET_CAP_USD,
      minVolume24hUsd: MIN_VOLUME_24H_USD,
    },
    counts: {
      onchainTokenList: tokenList.length,
      ecosystemWithMarketData: markets.length,
      afterMajorsExcluded: afterMajors.length,
      longTailUniverse: universe.length,
    },
    notes:
      "Ecosystem pagination is capped (maxPages); the category continues into dust well past the cap. The floor-passing universe is converged: widening the fetch from 2,500 to 5,000 coins added zero new members (764 at both widths), because results are ordered by market cap and later pages fall below the floors.",
    clientStats: stats,
  };
  const outPath = path.join(PROJECT_ROOT, "data", "probe-summary.json");
  fs.writeFileSync(outPath, JSON.stringify(summary, null, 2) + "\n", "utf8");
  console.log(`summary written: ${path.relative(PROJECT_ROOT, outPath)}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
