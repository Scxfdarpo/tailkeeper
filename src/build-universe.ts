import * as fs from "node:fs";
import * as path from "node:path";
import { CoinGeckoClient } from "./coingecko.js";
import { PROJECT_ROOT, loadConfig } from "./config.js";
import { Journal } from "./journal.js";
import { JOURNAL_PATH } from "./paths.js";
import { buildUniverse, REASON } from "./universe.js";

/**
 * Standalone production universe build: fetch CoinGecko live, apply the
 * floors, snapshot the full input (content-hashed), journal the universe
 * decision, and write data/universe-latest.json. The cycle runner performs
 * the same build as step 1 of every cycle; this entry point exists so the
 * universe can be rebuilt (and audited) on its own.
 */

async function main(): Promise<void> {
  const config = loadConfig();
  const client = new CoinGeckoClient(config);
  console.log(
    `CoinGecko mode: ${client.getStats().mode}${config.coingeckoApiKey ? "" : " (no API key set)"}`,
  );

  console.log("building universe from live CoinGecko data...");
  const built = await buildUniverse(client);
  const { counts, snapshot } = built;

  const byReason = new Map<string, number>();
  for (const d of snapshot.decisions) {
    for (const r of d.reasons) byReason.set(r, (byReason.get(r) ?? 0) + 1);
  }

  console.log(`  onchain token list entries: ${counts.tokenList}`);
  console.log(`  ecosystem coins with market data: ${counts.marketsRows}`);
  console.log(`  excluded (with market data): ${counts.excluded}`);
  for (const [reason, n] of [...byReason.entries()].sort()) {
    if (reason !== REASON.INCLUDED) console.log(`    ${reason}: ${n}`);
  }
  console.log(`  no market data (aggregate): ${counts.noMarketData}`);
  console.log(`  LONG-TAIL UNIVERSE: ${counts.included}`);
  console.log(`  snapshot: ${built.snapshotFile} (sha256 ${built.snapshotHash.slice(0, 12)}…)`);
  console.log(`  universe hash: ${built.universeHash.slice(0, 12)}…`);

  const includedIds = snapshot.decisions
    .filter((d) => d.included)
    .map((d) => d.id)
    .sort();
  const journal = new Journal(JOURNAL_PATH);
  const rec = journal.append("universe", "standalone", {
    cycle: null,
    snapshotFile: built.snapshotFile,
    snapshotHash: built.snapshotHash,
    universeHash: built.universeHash,
    filters: snapshot.filters,
    counts,
    includedIds,
  });
  console.log(`  journaled as record #${rec.seq} (${rec.hash.slice(0, 12)}…)`);

  const summary = {
    builtAt: snapshot.fetchedAt,
    mode: snapshot.mode,
    snapshotFile: built.snapshotFile,
    snapshotHash: built.snapshotHash,
    universeHash: built.universeHash,
    filters: snapshot.filters,
    counts,
    exclusionsByReason: Object.fromEntries([...byReason.entries()].sort()),
    clientStats: client.getStats(),
  };
  const outPath = path.join(PROJECT_ROOT, "data", "universe-latest.json");
  fs.writeFileSync(outPath, JSON.stringify(summary, null, 2) + "\n", "utf8");
  console.log(`  summary written: ${path.relative(PROJECT_ROOT, outPath)}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
