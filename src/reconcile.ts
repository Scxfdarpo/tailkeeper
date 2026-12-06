import * as fs from "node:fs";
import * as path from "node:path";
import { PROJECT_ROOT } from "./config.js";
import {
  canonical,
  verifyChain,
  type JournalRecord,
} from "./journal.js";
import { JOURNAL_PATH, STATE_PATH } from "./paths.js";
import { readGzipJson, sha256FileHex } from "./snapshot.js";
import {
  applyOutcome,
  initialState,
  planRebalance,
  portfolioStateHash,
  scoreUniverse,
  selectBasket,
  type PortfolioState,
  type RebalanceOutcome,
} from "./strategy.js";
import {
  decideUniverse,
  universeHashOf,
  type UniverseSnapshot,
} from "./universe.js";

/**
 * Independent reconciliation. Replays the whole run from the committed
 * snapshots and the journal alone:
 *
 *   1. verify the journal hash chain;
 *   2. for every universe record, reload its snapshot file, check its
 *      content hash, and recompute every filter decision from the raw
 *      CoinGecko rows;
 *   3. for every scores record, recompute scores + basket;
 *   4. for every fills record, re-plan the rebalance from the replayed
 *      portfolio state and compare every fill (price, qty, notional, fee);
 *   5. for every state record, re-apply the fills and compare the
 *      portfolio state hash; finally compare the replayed end state with
 *      the committed data/run/portfolio.json.
 *
 * Prints EXACT when every number reproduces; otherwise names the first
 * discrepancy and exits 1.
 */

class Mismatch extends Error {}

function expectEqual(what: string, a: unknown, b: unknown): void {
  if (canonical(a) !== canonical(b)) {
    throw new Mismatch(
      `${what}\n  journal:    ${canonical(b)}\n  recomputed: ${canonical(a)}`,
    );
  }
}

function readJournal(): JournalRecord[] {
  if (!fs.existsSync(JOURNAL_PATH)) return [];
  return fs
    .readFileSync(JOURNAL_PATH, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as JournalRecord);
}

async function main(): Promise<void> {
  const chain = verifyChain(JOURNAL_PATH);
  if (!chain.ok) {
    console.log(`MISMATCH: journal hash chain broken at record #${chain.badSeq}`);
    process.exit(1);
  }
  console.log(`hash chain: OK (${chain.count} records)`);

  const records = readJournal();
  let state: PortfolioState = initialState();
  let snapshot: UniverseSnapshot | null = null;
  let basketIds: string[] | null = null;
  let pendingOutcome: RebalanceOutcome | null = null;
  let cycles = 0;
  let fillsChecked = 0;

  const priceOf = (id: string): number | null => {
    if (!snapshot) return null;
    const row = snapshot.markets.find((c) => c.id === id);
    return row ? row.current_price : null;
  };

  try {
    for (const rec of records) {
      const d = rec.data;
      if (rec.kind === "universe") {
        const file = path.join(PROJECT_ROOT, String(d.snapshotFile));
        if (!fs.existsSync(file)) {
          throw new Mismatch(`record #${rec.seq}: snapshot file missing: ${d.snapshotFile}`);
        }
        const fileHash = sha256FileHex(file);
        if (fileHash !== d.snapshotHash) {
          throw new Mismatch(
            `record #${rec.seq}: snapshot hash mismatch (file ${fileHash.slice(0, 12)}… != journal ${String(d.snapshotHash).slice(0, 12)}…)`,
          );
        }
        snapshot = readGzipJson<UniverseSnapshot>(file);
        const decisions = decideUniverse(snapshot.markets, snapshot.filters);
        expectEqual(
          `record #${rec.seq}: filter decisions`,
          decisions,
          snapshot.decisions,
        );
        const uh = universeHashOf(snapshot.filters, decisions);
        if (uh !== d.universeHash) {
          throw new Mismatch(`record #${rec.seq}: universe hash mismatch`);
        }
        const included = decisions
          .filter((x) => x.included)
          .map((x) => x.id)
          .sort();
        expectEqual(`record #${rec.seq}: included ids`, included, d.includedIds);
        basketIds = null;
        pendingOutcome = null;
      } else if (rec.kind === "scores") {
        if (!snapshot) throw new Mismatch(`record #${rec.seq}: scores before universe`);
        const includedSet = new Set(
          snapshot.decisions.filter((x) => x.included).map((x) => x.id),
        );
        const coins = snapshot.markets.filter((c) => includedSet.has(c.id));
        const basket = selectBasket(scoreUniverse(coins));
        const projection = basket.map((b) => ({
          id: b.id,
          symbol: b.symbol,
          score: b.score,
          components: b.components,
        }));
        expectEqual(`record #${rec.seq}: basket`, projection, d.basket);
        basketIds = basket.map((b) => b.id);
      } else if (rec.kind === "fills") {
        if (!snapshot || !basketIds) {
          throw new Mismatch(`record #${rec.seq}: fills before scores`);
        }
        const outcome = planRebalance(state, basketIds, priceOf);
        expectEqual(
          `record #${rec.seq}: fills`,
          {
            fills: outcome.fills,
            turnoverUsd: outcome.turnoverUsd,
            feesUsd: outcome.feesUsd,
            breakerTripped: outcome.breakerTripped,
            drawdown: outcome.drawdown,
            navPreTradeUsd: outcome.navPreTradeUsd,
          },
          {
            fills: d.fills,
            turnoverUsd: d.turnoverUsd,
            feesUsd: d.feesUsd,
            breakerTripped: d.breakerTripped,
            drawdown: d.drawdown,
            navPreTradeUsd: d.navPreTradeUsd,
          },
        );
        fillsChecked += outcome.fills.length;
        pendingOutcome = outcome;
      } else if (rec.kind === "state") {
        if (!pendingOutcome) {
          throw new Mismatch(`record #${rec.seq}: state before fills`);
        }
        const next = applyOutcome(state, pendingOutcome, priceOf, Number(d.cycle));
        const hash = portfolioStateHash(next);
        if (hash !== d.stateHash) {
          throw new Mismatch(
            `record #${rec.seq}: state hash mismatch (recomputed ${hash.slice(0, 12)}… != journal ${String(d.stateHash).slice(0, 12)}…)`,
          );
        }
        state = next;
        cycles += 1;
        pendingOutcome = null;
      }
    }

    if (cycles > 0) {
      if (!fs.existsSync(STATE_PATH)) {
        throw new Mismatch("portfolio state file missing");
      }
      const committed = JSON.parse(
        fs.readFileSync(STATE_PATH, "utf8"),
      ) as PortfolioState;
      expectEqual("final portfolio state", state, committed);
    }
  } catch (err) {
    if (err instanceof Mismatch) {
      console.log(`MISMATCH: ${err.message}`);
      process.exit(1);
    }
    throw err;
  }

  console.log(
    `replayed: ${cycles} cycle(s), ${fillsChecked} fills re-derived, end NAV $${state.navUsd.toFixed(2)}`,
  );
  console.log("EXACT");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
