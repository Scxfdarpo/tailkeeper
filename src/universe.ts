import * as fs from "node:fs";
import * as path from "node:path";
import {
  CoinGeckoClient,
  type MarketCoin,
  type TokenListEntry,
} from "./coingecko.js";
import { PROJECT_ROOT } from "./config.js";
import { canonical, sha256Hex } from "./journal.js";
import { writeGzipJson } from "./snapshot.js";

/**
 * Universe builder (production version of the Phase-1 probe).
 *
 * The universe is CoinGecko's Solana long tail: every coin in the
 * Solana-ecosystem markets listing, minus the majors and minus
 * dead/scam-grade rows. The floors are the probe's, unchanged:
 *
 *   - exclude global market-cap rank <= 200 (the majors)
 *   - require a live price
 *   - require market cap >= $50,000
 *   - require 24h volume >= $10,000
 *
 * Every token in the markets listing gets a decision record carrying the
 * exact CoinGecko values that decided it and every reason that applied
 * (checks are evaluated independently, so a token can fail on several).
 * Tokens on CoinGecko's onchain Solana list but with no markets row have
 * no CoinGecko market values to decide on; they are counted in aggregate
 * as NO_MARKET_DATA and are never in the universe.
 *
 * The full input (markets rows + decisions) is stored as a content-hashed
 * gzip snapshot under data/snapshots/, so any cycle can be recomputed
 * byte-for-byte by the reconciler.
 */

export interface UniverseFilters {
  majorsMaxRank: number;
  minMarketCapUsd: number;
  minVolume24hUsd: number;
}

export const UNIVERSE_FILTERS: UniverseFilters = {
  majorsMaxRank: 200,
  minMarketCapUsd: 50_000,
  minVolume24hUsd: 10_000,
};

export const REASON = {
  INCLUDED: "INCLUDED",
  MAJOR_RANK: "MAJOR_RANK_LE_200",
  PRICE_MISSING: "PRICE_MISSING",
  MCAP_MISSING: "MARKET_CAP_MISSING",
  MCAP_BELOW_FLOOR: "MARKET_CAP_BELOW_FLOOR",
  VOLUME_MISSING: "VOLUME_MISSING",
  VOLUME_BELOW_FLOOR: "VOLUME_BELOW_FLOOR",
} as const;

export interface TokenDecision {
  id: string;
  symbol: string;
  name: string;
  included: boolean;
  reasons: string[];
  /** The CoinGecko values that decided this token's fate. */
  values: {
    rank: number | null;
    price: number | null;
    marketCap: number | null;
    volume24h: number | null;
  };
}

/** Pure: apply the floors to market rows, one decision per row. */
export function decideUniverse(
  markets: MarketCoin[],
  filters: UniverseFilters = UNIVERSE_FILTERS,
): TokenDecision[] {
  return markets.map((c) => {
    const reasons: string[] = [];
    if (c.market_cap_rank !== null && c.market_cap_rank <= filters.majorsMaxRank) {
      reasons.push(REASON.MAJOR_RANK);
    }
    if (c.current_price === null) reasons.push(REASON.PRICE_MISSING);
    if (c.market_cap === null) reasons.push(REASON.MCAP_MISSING);
    else if (c.market_cap < filters.minMarketCapUsd) {
      reasons.push(REASON.MCAP_BELOW_FLOOR);
    }
    if (c.total_volume === null) reasons.push(REASON.VOLUME_MISSING);
    else if (c.total_volume < filters.minVolume24hUsd) {
      reasons.push(REASON.VOLUME_BELOW_FLOOR);
    }
    const included = reasons.length === 0;
    return {
      id: c.id,
      symbol: c.symbol,
      name: c.name,
      included,
      reasons: included ? [REASON.INCLUDED] : reasons,
      values: {
        rank: c.market_cap_rank,
        price: c.current_price,
        marketCap: c.market_cap,
        volume24h: c.total_volume,
      },
    };
  });
}

export interface UniverseSnapshot {
  fetchedAt: string;
  mode: string;
  filters: UniverseFilters;
  tokenList: { count: number; hash: string };
  markets: MarketCoin[];
  decisions: TokenDecision[];
}

/** Hash over the filters + every decision: the universe's identity. */
export function universeHashOf(
  filters: UniverseFilters,
  decisions: TokenDecision[],
): string {
  return sha256Hex(canonical({ filters, decisions }));
}

export interface BuiltUniverse {
  snapshot: UniverseSnapshot;
  /** Snapshot path relative to the project root (as journaled). */
  snapshotFile: string;
  snapshotHash: string;
  universeHash: string;
  counts: {
    tokenList: number;
    marketsRows: number;
    included: number;
    excluded: number;
    /** Onchain-list tokens with no markets row (aggregate only). */
    noMarketData: number;
  };
}

export async function buildUniverse(
  client: CoinGeckoClient,
  opts: { maxPages?: number } = {},
): Promise<BuiltUniverse> {
  const tokenList: TokenListEntry[] = await client.getSolanaTokenList();
  const markets = await client.getSolanaEcosystemMarkets({
    maxPages: opts.maxPages ?? 20,
  });

  const decisions = decideUniverse(markets, UNIVERSE_FILTERS);
  const included = decisions.filter((d) => d.included).length;

  // The onchain list and the markets listing use different id spaces; the
  // overlap is counted in aggregate only (see header note).
  const tokenListHash = sha256Hex(
    canonical(tokenList.map((t) => t.address).sort()),
  );

  const snapshot: UniverseSnapshot = {
    fetchedAt: new Date().toISOString(),
    mode: client.getStats().mode,
    filters: UNIVERSE_FILTERS,
    tokenList: { count: tokenList.length, hash: tokenListHash },
    markets,
    decisions,
  };
  const universeHash = universeHashOf(UNIVERSE_FILTERS, decisions);

  const dir = path.join(PROJECT_ROOT, "data", "snapshots");
  fs.mkdirSync(dir, { recursive: true });
  const pending = path.join(dir, "snapshot-pending.json.gz");
  const snapshotHash = writeGzipJson(pending, snapshot);
  const finalName = `snapshot-${snapshotHash.slice(0, 12)}.json.gz`;
  const finalPath = path.join(dir, finalName);
  if (fs.existsSync(finalPath)) fs.unlinkSync(pending);
  else fs.renameSync(pending, finalPath);

  return {
    snapshot,
    snapshotFile: path.relative(PROJECT_ROOT, finalPath),
    snapshotHash,
    universeHash,
    counts: {
      tokenList: tokenList.length,
      marketsRows: markets.length,
      included,
      excluded: markets.length - included,
      noMarketData: Math.max(0, tokenList.length - markets.length),
    },
  };
}
