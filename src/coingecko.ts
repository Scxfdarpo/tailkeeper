import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Config } from "./config.js";

/**
 * Typed CoinGecko client.
 *
 * - Works keyless (public API), with a Demo key, or with an Analyst/Pro key
 *   (chosen from .env; see config.ts). The key is only ever sent as a header
 *   to the matching CoinGecko host and is never logged or cached.
 * - Every GET goes through a disk cache (data/cache) keyed by URL hash, so
 *   repeated runs are cheap and every response the agent acts on can be
 *   traced to a stored snapshot.
 * - Live calls are paced and retried with exponential backoff; HTTP 429
 *   honours the Retry-After header.
 */

export interface MarketCoin {
  id: string;
  symbol: string;
  name: string;
  current_price: number | null;
  market_cap: number | null;
  market_cap_rank: number | null;
  total_volume: number | null;
  price_change_percentage_24h: number | null;
  /** Normalised from the API's `price_change_percentage_7d_in_currency`. */
  price_change_percentage_7d: number | null;
  /** Normalised from the API's `price_change_percentage_30d_in_currency`. */
  price_change_percentage_30d: number | null;
  circulating_supply: number | null;
  last_updated: string;
}

/** Raw /coins/markets row as the API returns it (extra fields ignored). */
type RawMarketCoin = Omit<
  MarketCoin,
  "price_change_percentage_7d" | "price_change_percentage_30d"
> & {
  price_change_percentage_7d_in_currency?: number | null;
  price_change_percentage_30d_in_currency?: number | null;
};

function normalizeMarketCoin(raw: RawMarketCoin): MarketCoin {
  const { price_change_percentage_7d_in_currency: p7, price_change_percentage_30d_in_currency: p30, ...rest } = raw;
  return {
    ...rest,
    price_change_percentage_7d: p7 ?? null,
    price_change_percentage_30d: p30 ?? null,
  };
}

export interface TokenListEntry {
  chainId: number;
  address: string;
  name: string;
  symbol: string;
  decimals: number;
  logoURI?: string;
}

interface CacheEntry {
  fetchedAt: number;
  url: string;
  body: unknown;
}

export interface ClientStats {
  liveCalls: number;
  cacheHits: number;
  retries: number;
  mode: "keyless" | "demo" | "pro";
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class CoinGeckoClient {
  private readonly apiKey: string | null;
  private readonly tier: "demo" | "pro";
  private readonly cacheDir: string;
  private readonly minIntervalMs: number;
  private readonly maxRetries = 4;
  private lastLiveCallAt = 0;
  private readonly stats: ClientStats;

  constructor(config: Config) {
    this.apiKey = config.coingeckoApiKey;
    this.tier = config.coingeckoTier;
    this.cacheDir = config.cacheDir;
    fs.mkdirSync(this.cacheDir, { recursive: true });
    const mode: ClientStats["mode"] = !this.apiKey
      ? "keyless"
      : this.tier === "demo"
        ? "demo"
        : "pro";
    // Public API is ~5-15 calls/min; Demo ~100k/month plans are similarly
    // paced; Analyst/Pro allows 500 RPM. Conservative defaults throughout.
    const defaultInterval = mode === "keyless" ? 6500 : mode === "demo" ? 4000 : 300;
    this.minIntervalMs = config.coingeckoMinIntervalMs ?? defaultInterval;
    this.stats = { liveCalls: 0, cacheHits: 0, retries: 0, mode };
  }

  getStats(): ClientStats {
    return { ...this.stats };
  }

  private get baseUrl(): string {
    return this.apiKey && this.tier === "pro"
      ? "https://pro-api.coingecko.com/api/v3"
      : "https://api.coingecko.com/api/v3";
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { accept: "application/json" };
    if (this.apiKey) {
      h[this.tier === "pro" ? "x-cg-pro-api-key" : "x-cg-demo-api-key"] =
        this.apiKey;
    }
    return h;
  }

  private cacheFile(url: string): string {
    const hash = createHash("sha256").update(url).digest("hex");
    return path.join(this.cacheDir, hash + ".json");
  }

  private readCache(url: string, ttlMs: number): unknown | undefined {
    const file = this.cacheFile(url);
    if (!fs.existsSync(file)) return undefined;
    try {
      const entry = JSON.parse(fs.readFileSync(file, "utf8")) as CacheEntry;
      if (Date.now() - entry.fetchedAt < ttlMs) return entry.body;
    } catch {
      return undefined;
    }
    return undefined;
  }

  private writeCache(url: string, body: unknown): void {
    const file = this.cacheFile(url);
    const tmp = file + ".tmp";
    const entry: CacheEntry = { fetchedAt: Date.now(), url, body };
    fs.writeFileSync(tmp, JSON.stringify(entry), "utf8");
    fs.renameSync(tmp, file);
  }

  private async pace(): Promise<void> {
    const wait = this.lastLiveCallAt + this.minIntervalMs - Date.now();
    if (wait > 0) await sleep(wait);
    this.lastLiveCallAt = Date.now();
  }

  /** GET a JSON resource (API path or absolute URL) with cache + backoff. */
  async getJson<T>(urlOrPath: string, ttlMs: number): Promise<T> {
    const url = urlOrPath.startsWith("http")
      ? urlOrPath
      : this.baseUrl + urlOrPath;
    const cached = this.readCache(url, ttlMs);
    if (cached !== undefined) {
      this.stats.cacheHits += 1;
      return cached as T;
    }
    let lastError: unknown = null;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      await this.pace();
      try {
        const res = await fetch(url, {
          headers: this.headers(),
          signal: AbortSignal.timeout(30_000),
        });
        if (res.status === 429 || res.status >= 500) {
          const retryAfter = Number(res.headers.get("retry-after") ?? "");
          const backoff = Number.isFinite(retryAfter) && retryAfter > 0
            ? retryAfter * 1000
            : Math.min(30_000, 3000 * 2 ** attempt) + Math.random() * 500;
          this.stats.retries += 1;
          lastError = new Error(`HTTP ${res.status} for ${url}`);
          if (attempt < this.maxRetries) await sleep(backoff);
          continue;
        }
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} for ${url}: ${await res.text()}`);
        }
        const body = (await res.json()) as T;
        this.stats.liveCalls += 1;
        this.writeCache(url, body);
        return body;
      } catch (err) {
        lastError = err;
        if (attempt < this.maxRetries) {
          this.stats.retries += 1;
          await sleep(Math.min(30_000, 3000 * 2 ** attempt));
        }
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error(`CoinGecko request failed: ${url}`);
  }

  /**
   * All coins in CoinGecko's "Solana Ecosystem" category with market data,
   * ordered by market cap descending. Paginates until a short page.
   */
  async getSolanaEcosystemMarkets(
    opts: { perPage?: number; maxPages?: number; ttlMs?: number } = {},
  ): Promise<MarketCoin[]> {
    const perPage = opts.perPage ?? 250;
    const maxPages = opts.maxPages ?? 10;
    const ttlMs = opts.ttlMs ?? 10 * 60_000;
    const out: MarketCoin[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const qs = new URLSearchParams({
        vs_currency: "usd",
        category: "solana-ecosystem",
        order: "market_cap_desc",
        per_page: String(perPage),
        page: String(page),
        sparkline: "false",
        price_change_percentage: "24h,7d,30d",
      });
      const rows = await this.getJson<RawMarketCoin[]>(
        `/coins/markets?${qs.toString()}`,
        ttlMs,
      );
      out.push(...rows.map(normalizeMarketCoin));
      if (rows.length < perPage) break;
    }
    return out;
  }

  /** CoinGecko's published onchain token list for Solana (all tracked tokens). */
  async getSolanaTokenList(ttlMs = 6 * 3_600_000): Promise<TokenListEntry[]> {
    const doc = await this.getJson<{ tokens: TokenListEntry[] }>(
      "https://tokens.coingecko.com/solana/all.json",
      ttlMs,
    );
    return doc.tokens;
  }

  /** /coins/markets for an explicit id list, chunked to 100 ids per call. */
  async getMarketsByIds(
    ids: string[],
    ttlMs = 5 * 60_000,
  ): Promise<MarketCoin[]> {
    const out: MarketCoin[] = [];
    for (let i = 0; i < ids.length; i += 100) {
      const chunk = ids.slice(i, i + 100);
      const qs = new URLSearchParams({
        vs_currency: "usd",
        ids: chunk.join(","),
        sparkline: "false",
        price_change_percentage: "24h,7d,30d",
      });
      const rows = await this.getJson<RawMarketCoin[]>(
        `/coins/markets?${qs.toString()}`,
        ttlMs,
      );
      out.push(...rows.map(normalizeMarketCoin));
    }
    return out;
  }
}
