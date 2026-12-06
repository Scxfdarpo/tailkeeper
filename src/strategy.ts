import type { MarketCoin } from "./coingecko.js";
import { canonical, sha256Hex } from "./journal.js";

/**
 * Strategy engine — deterministic, no LLM anywhere in the decision path.
 * The same pure functions drive the live cycle and the reconciler, so a
 * cycle replayed from its snapshot must reproduce every number exactly.
 *
 * SCORING (per universe member, all components in [0, 1]):
 *   momentum raw  = 0.6 * pctChange7d + 0.4 * pctChange30d
 *                   (if only one is present it is used alone; if neither,
 *                   the momentum component is 0)
 *   liquidity raw = 24h volume in USD (floors guarantee it is present)
 *   volatility raw = |pctChange24h|, falling back to |pctChange7d|;
 *                   if neither exists the volatility percentile is 0.5
 *   Each raw value is converted to a mid-rank percentile within the
 *   universe: pct(x) = (count(< x) + 0.5 * count(== x)) / N.
 *   volatilityBand = 1 - 2 * |volPct - 0.5|   (peaks at median volatility:
 *                   the band prefers neither dead nor manic names)
 *   score = 0.5 * momentumPct + 0.3 * liquidityPct + 0.2 * volatilityBand
 *   Ranking: score desc, then market cap desc, then CoinGecko id asc.
 *   The basket is the top 25, equal-weighted.
 *
 * REBALANCE (daily cycle):
 *   Targets are equal weight over pre-trade NAV. Trades below
 *   MIN_TRADE_USD are dust and skipped (except full exits). Total traded
 *   notional is capped at TURNOVER_CAP_FRACTION of NAV per cycle by
 *   proportional scaling (the initial all-cash deployment is exempt).
 *   Sells execute before buys; a buy is clamped to the cash available.
 *
 * CIRCUIT BREAKER: if mark-to-market NAV is BREAKER_DRAWDOWN or more
 * below the running peak NAV, the cycle trades nothing at all.
 *
 * FEE MODEL (explicit, charged on every fill): fee = notional * 25 bps.
 * A buy costs notional + fee in cash; a sell yields notional - fee.
 * Fills execute at the cycle's CoinGecko reference prices.
 */

export const BASKET_SIZE = 25;
export const TURNOVER_CAP_FRACTION = 0.5;
export const BREAKER_DRAWDOWN = 0.15;
export const FEE_BPS = 25;
export const MIN_TRADE_USD = 25;
export const INITIAL_NAV_USD = 100_000;

export const FEE_RATE = FEE_BPS / 10_000;

// ---------------------------------------------------------------- scoring

export interface ScoredToken {
  id: string;
  symbol: string;
  score: number;
  components: {
    momentum: number;
    liquidity: number;
    volatilityBand: number;
  };
  inputs: {
    pct24h: number | null;
    pct7d: number | null;
    pct30d: number | null;
    volume24h: number | null;
    marketCap: number | null;
  };
}

/** Mid-rank percentiles; null inputs stay null and leave the population. */
function percentileRanks(values: (number | null)[]): (number | null)[] {
  const present = values.filter((v): v is number => v !== null);
  const n = present.length;
  return values.map((v) => {
    if (v === null || n === 0) return null;
    let less = 0;
    let equal = 0;
    for (const u of present) {
      if (u < v) less += 1;
      else if (u === v) equal += 1;
    }
    return (less + 0.5 * equal) / n;
  });
}

export function scoreUniverse(coins: MarketCoin[]): ScoredToken[] {
  const momRaw: (number | null)[] = coins.map((c) => {
    const p7 = c.price_change_percentage_7d;
    const p30 = c.price_change_percentage_30d;
    if (p7 !== null && p30 !== null) return 0.6 * p7 + 0.4 * p30;
    return p7 ?? p30; // one of them, or null
  });
  const liqRaw: (number | null)[] = coins.map((c) => c.total_volume);
  const volRaw: (number | null)[] = coins.map((c) => {
    if (c.price_change_percentage_24h !== null) {
      return Math.abs(c.price_change_percentage_24h);
    }
    if (c.price_change_percentage_7d !== null) {
      return Math.abs(c.price_change_percentage_7d);
    }
    return null;
  });

  const momPct = percentileRanks(momRaw);
  const liqPct = percentileRanks(liqRaw);
  const volPct = percentileRanks(volRaw);

  const scored: ScoredToken[] = coins.map((c, i) => {
    const momentum = momPct[i] ?? 0;
    const liquidity = liqPct[i] ?? 0;
    const v = volPct[i] ?? 0.5;
    const volatilityBand = 1 - 2 * Math.abs(v - 0.5);
    return {
      id: c.id,
      symbol: c.symbol,
      score: 0.5 * momentum + 0.3 * liquidity + 0.2 * volatilityBand,
      components: { momentum, liquidity, volatilityBand },
      inputs: {
        pct24h: c.price_change_percentage_24h,
        pct7d: c.price_change_percentage_7d,
        pct30d: c.price_change_percentage_30d,
        volume24h: c.total_volume,
        marketCap: c.market_cap,
      },
    };
  });

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const mcapA = a.inputs.marketCap ?? -1;
    const mcapB = b.inputs.marketCap ?? -1;
    if (mcapB !== mcapA) return mcapB - mcapA;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return scored;
}

export function selectBasket(
  scored: ScoredToken[],
  size: number = BASKET_SIZE,
): ScoredToken[] {
  return scored.slice(0, size);
}

// -------------------------------------------------------------- portfolio

export interface Position {
  id: string;
  qty: number;
  /** Last mark price (USD) this position was valued at. */
  priceUsd: number;
}

export interface PortfolioState {
  cycle: number;
  navUsd: number;
  cashUsd: number;
  peakNavUsd: number;
  totalFeesUsd: number;
  totalFills: number;
  positions: Position[];
}

export function initialState(): PortfolioState {
  return {
    cycle: 0,
    navUsd: INITIAL_NAV_USD,
    cashUsd: INITIAL_NAV_USD,
    peakNavUsd: INITIAL_NAV_USD,
    totalFeesUsd: 0,
    totalFills: 0,
    positions: [],
  };
}

export function portfolioStateHash(state: PortfolioState): string {
  return sha256Hex(canonical(state));
}

export interface Fill {
  id: string;
  side: "buy" | "sell";
  priceUsd: number;
  qty: number;
  notionalUsd: number;
  feeUsd: number;
}

export interface RebalanceOutcome {
  fills: Fill[];
  turnoverUsd: number;
  feesUsd: number;
  breakerTripped: boolean;
  drawdown: number;
  navPreTradeUsd: number;
}

type PriceOf = (id: string) => number | null;

function markPrice(state: PortfolioState, priceOf: PriceOf, id: string): number {
  const live = priceOf(id);
  if (live !== null && live > 0) return live;
  const pos = state.positions.find((p) => p.id === id);
  return pos ? pos.priceUsd : 0;
}

/**
 * Plan one rebalance. Pure: same (state, basket, prices) in, same fills
 * out. Cash is simulated through the fill sequence (sells first) so buy
 * clamps are part of the plan, not an execution afterthought.
 */
export function planRebalance(
  state: PortfolioState,
  basketIds: string[],
  priceOf: PriceOf,
): RebalanceOutcome {
  const held = new Map(state.positions.map((p) => [p.id, p]));
  const navPre =
    state.cashUsd +
    state.positions.reduce(
      (sum, p) => sum + p.qty * markPrice(state, priceOf, p.id),
      0,
    );
  const peak = Math.max(state.peakNavUsd, navPre);
  const drawdown = peak > 0 ? (peak - navPre) / peak : 0;

  if (drawdown >= BREAKER_DRAWDOWN) {
    return {
      fills: [],
      turnoverUsd: 0,
      feesUsd: 0,
      breakerTripped: true,
      drawdown,
      navPreTradeUsd: navPre,
    };
  }

  const basket = new Set(basketIds);
  const weight = basketIds.length > 0 ? 1 / basketIds.length : 0;
  const ids = new Set<string>([...held.keys(), ...basketIds]);

  interface Delta {
    id: string;
    price: number;
    deltaUsd: number;
    fullExit: boolean;
  }
  const deltas: Delta[] = [];
  for (const id of ids) {
    const price = markPrice(state, priceOf, id);
    if (price <= 0) continue; // no usable price: hold, never trade blind
    const current = (held.get(id)?.qty ?? 0) * price;
    const target = basket.has(id) ? navPre * weight : 0;
    const deltaUsd = target - current;
    if (deltaUsd === 0) continue;
    const fullExit = target === 0 && current > 0;
    if (Math.abs(deltaUsd) < MIN_TRADE_USD && !fullExit) continue;
    deltas.push({ id, price, deltaUsd, fullExit });
  }

  // Turnover cap (initial deployment from all cash is exempt).
  if (state.positions.length > 0) {
    const totalAbs = deltas.reduce((s, d) => s + Math.abs(d.deltaUsd), 0);
    const cap = TURNOVER_CAP_FRACTION * navPre;
    if (totalAbs > cap && totalAbs > 0) {
      const scale = cap / totalAbs;
      for (const d of deltas) d.deltaUsd *= scale;
    }
  }

  const byId = (a: Delta, b: Delta) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const sells = deltas.filter((d) => d.deltaUsd < 0).sort(byId);
  const buys = deltas.filter((d) => d.deltaUsd > 0).sort(byId);

  const fills: Fill[] = [];
  let cash = state.cashUsd;

  for (const d of sells) {
    const posQty = held.get(d.id)?.qty ?? 0;
    const qty = Math.min(posQty, Math.abs(d.deltaUsd) / d.price);
    if (qty <= 0) continue;
    const notionalUsd = qty * d.price;
    const feeUsd = notionalUsd * FEE_RATE;
    fills.push({
      id: d.id,
      side: "sell",
      priceUsd: d.price,
      qty,
      notionalUsd,
      feeUsd,
    });
    cash += notionalUsd - feeUsd;
  }

  for (const d of buys) {
    let notionalUsd = d.deltaUsd;
    if (notionalUsd * (1 + FEE_RATE) > cash) {
      notionalUsd = cash / (1 + FEE_RATE);
    }
    if (notionalUsd < MIN_TRADE_USD) continue;
    const feeUsd = notionalUsd * FEE_RATE;
    fills.push({
      id: d.id,
      side: "buy",
      priceUsd: d.price,
      qty: notionalUsd / d.price,
      notionalUsd,
      feeUsd,
    });
    cash -= notionalUsd + feeUsd;
  }

  return {
    fills,
    turnoverUsd: fills.reduce((s, f) => s + f.notionalUsd, 0),
    feesUsd: fills.reduce((s, f) => s + f.feeUsd, 0),
    breakerTripped: false,
    drawdown,
    navPreTradeUsd: navPre,
  };
}

/** Apply a planned outcome: re-mark positions, settle fills, restate NAV. */
export function applyOutcome(
  state: PortfolioState,
  outcome: RebalanceOutcome,
  priceOf: PriceOf,
  cycle: number,
): PortfolioState {
  const positions = new Map<string, Position>();
  for (const p of state.positions) {
    positions.set(p.id, {
      id: p.id,
      qty: p.qty,
      priceUsd: markPrice(state, priceOf, p.id),
    });
  }
  let cash = state.cashUsd;
  for (const f of outcome.fills) {
    const pos = positions.get(f.id) ?? { id: f.id, qty: 0, priceUsd: f.priceUsd };
    if (f.side === "buy") {
      pos.qty += f.qty;
      cash -= f.notionalUsd + f.feeUsd;
    } else {
      pos.qty -= f.qty;
      cash += f.notionalUsd - f.feeUsd;
    }
    pos.priceUsd = f.priceUsd;
    positions.set(f.id, pos);
  }
  const kept = [...positions.values()]
    .filter((p) => p.qty > 1e-9)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const navUsd = cash + kept.reduce((s, p) => s + p.qty * p.priceUsd, 0);
  return {
    cycle,
    navUsd,
    cashUsd: cash,
    peakNavUsd: Math.max(state.peakNavUsd, navUsd),
    totalFeesUsd: state.totalFeesUsd + outcome.feesUsd,
    totalFills: state.totalFills + outcome.fills.length,
    positions: kept,
  };
}
