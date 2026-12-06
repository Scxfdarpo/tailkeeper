import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

/** Project root (the directory containing package.json). */
export const PROJECT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

export type CoinGeckoTier = "demo" | "pro";

export interface Config {
  /** CoinGecko API key, or null to run keyless against the public API. */
  coingeckoApiKey: string | null;
  /** Which API host/header the key belongs to. Ignored when keyless. */
  coingeckoTier: CoinGeckoTier;
  /** Optional pacing override (ms between live CoinGecko calls). */
  coingeckoMinIntervalMs: number | null;
  /** Solana RPC endpoint (devnet). */
  solanaRpcUrl: string;
  /** Absolute path to the agent wallet keypair file (outside the repo). */
  walletKeypairPath: string;
  /** Disk cache directory for CoinGecko responses. */
  cacheDir: string;
}

let loaded = false;

function loadDotEnv(): void {
  if (loaded) return;
  loaded = true;
  const envPath = path.join(PROJECT_ROOT, ".env");
  if (fs.existsSync(envPath)) {
    // Node >= 20.12 built-in .env loader; no dotenv dependency.
    process.loadEnvFile(envPath);
  }
}

function resolveFromRoot(p: string): string {
  return path.isAbsolute(p) ? p : path.resolve(PROJECT_ROOT, p);
}

export function loadConfig(): Config {
  loadDotEnv();
  const key = (process.env.COINGECKO_API_KEY ?? "").trim();
  const tierRaw = (process.env.COINGECKO_API_TIER ?? "pro").trim().toLowerCase();
  const intervalRaw = (process.env.COINGECKO_MIN_INTERVAL_MS ?? "").trim();
  return {
    coingeckoApiKey: key.length > 0 ? key : null,
    coingeckoTier: tierRaw === "demo" ? "demo" : "pro",
    coingeckoMinIntervalMs: intervalRaw ? Number(intervalRaw) : null,
    solanaRpcUrl:
      (process.env.SOLANA_RPC_URL ?? "").trim() ||
      "https://api.devnet.solana.com",
    walletKeypairPath: resolveFromRoot(
      (process.env.WALLET_KEYPAIR_PATH ?? "").trim() || "../agent-wallet.json",
    ),
    cacheDir: resolveFromRoot(
      (process.env.CACHE_DIR ?? "").trim() || "data/cache",
    ),
  };
}
