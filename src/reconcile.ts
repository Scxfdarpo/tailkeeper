import * as fs from "node:fs";
import * as path from "node:path";
import { Connection } from "@solana/web3.js";
import {
  buildAnchorPayload,
  fetchMemoPayload,
  parseAnchorPayload,
} from "./anchor.js";
import { PROJECT_ROOT, loadConfig } from "./config.js";
import {
  canonical,
  verifyChain,
  type JournalRecord,
} from "./journal.js";
import {
  JOURNAL_PATH,
  RECONCILE_STATUS_PATH,
  STATE_PATH,
} from "./paths.js";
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
 *      the committed data/run/portfolio.json;
 *   6. for every cycle, verify its devnet anchor: the journal's anchor
 *      record must carry exactly the cycle's journal/snapshot/state
 *      hashes, and the Memo payload fetched back from Solana devnet
 *      must equal the journaled payload byte-for-byte. A cycle whose
 *      anchor is still queued (anchor-pending, not yet on-chain) is a
 *      mismatch — reconciliation only passes when every cycle's anchor
 *      has actually landed.
 *
 * Prints EXACT when every number and every anchor reproduces; otherwise
 * names the first discrepancy and exits 1. Either way it writes
 * data/run/reconcile-status.json, which the dashboard badge reads.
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

interface StatusInfo {
  cycles: number;
  fills: number;
  anchorsVerified: number;
  journalRecords: number;
}

function writeStatus(
  verdict: "EXACT" | "MISMATCH",
  detail: string,
  info: StatusInfo,
): void {
  fs.mkdirSync(path.dirname(RECONCILE_STATUS_PATH), { recursive: true });
  fs.writeFileSync(
    RECONCILE_STATUS_PATH,
    JSON.stringify(
      {
        verdict,
        detail,
        checkedAt: new Date().toISOString(),
        ...info,
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
}

async function main(): Promise<void> {
  const info: StatusInfo = {
    cycles: 0,
    fills: 0,
    anchorsVerified: 0,
    journalRecords: 0,
  };
  const fail = (msg: string): never => {
    writeStatus("MISMATCH", msg, info);
    console.log(`MISMATCH: ${msg}`);
    process.exit(1);
  };

  const chain = verifyChain(JOURNAL_PATH);
  info.journalRecords = chain.count;
  if (!chain.ok) {
    fail(`journal hash chain broken at record #${chain.badSeq}`);
  }
  console.log(`hash chain: OK (${chain.count} records)`);

  const records = readJournal();
  let state: PortfolioState = initialState();
  let snapshot: UniverseSnapshot | null = null;
  let basketIds: string[] | null = null;
  let pendingOutcome: RebalanceOutcome | null = null;
  let cycles = 0;
  let fillsChecked = 0;

  // Per-cycle evidence taken from the journal (each value is itself
  // cross-checked against recomputation during the replay below).
  const snapshotHashByCycle = new Map<number, string>();
  const stateByCycle = new Map<
    number,
    { stateHash: string; journalHash: string }
  >();
  const anchorRecords: JournalRecord[] = [];
  const pendingCycles = new Set<number>();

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
        if (typeof d.cycle === "number") {
          snapshotHashByCycle.set(d.cycle, String(d.snapshotHash));
        }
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
        if (typeof d.cycle === "number") {
          stateByCycle.set(d.cycle, {
            stateHash: String(d.stateHash),
            journalHash: rec.hash,
          });
        }
        pendingOutcome = null;
      } else if (rec.kind === "anchor") {
        anchorRecords.push(rec);
      } else if (rec.kind === "anchor-pending") {
        if (typeof d.cycle === "number") pendingCycles.add(d.cycle);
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

    info.cycles = cycles;
    info.fills = fillsChecked;

    // 6. Anchor verification against live devnet.
    if (stateByCycle.size > 0) {
      const config = loadConfig();
      const connection = new Connection(config.solanaRpcUrl, "confirmed");
      const anchorsByCycle = new Map<number, JournalRecord[]>();
      for (const rec of anchorRecords) {
        const c = rec.data.cycle;
        if (typeof c !== "number") {
          throw new Mismatch(`record #${rec.seq}: anchor record without a cycle`);
        }
        const list = anchorsByCycle.get(c) ?? [];
        list.push(rec);
        anchorsByCycle.set(c, list);
      }
      for (const [cycle, ev] of [...stateByCycle.entries()].sort(
        (a, b) => a[0] - b[0],
      )) {
        const anchors = anchorsByCycle.get(cycle) ?? [];
        if (anchors.length === 0) {
          throw new Mismatch(
            pendingCycles.has(cycle)
              ? `cycle ${cycle}: anchor still pending (queued, not yet on-chain)`
              : `cycle ${cycle}: no anchor record in the journal`,
          );
        }
        const snapshotHash = snapshotHashByCycle.get(cycle);
        if (!snapshotHash) {
          throw new Mismatch(`cycle ${cycle}: no universe record to anchor against`);
        }
        for (const rec of anchors) {
          const d = rec.data;
          const expectedPayload = buildAnchorPayload(cycle, {
            journalHash: ev.journalHash,
            snapshotHash,
            stateHash: ev.stateHash,
          });
          if (
            d.journalHash !== ev.journalHash ||
            d.snapshotHash !== snapshotHash ||
            d.stateHash !== ev.stateHash ||
            d.payload !== expectedPayload
          ) {
            throw new Mismatch(
              `record #${rec.seq}: anchor fields do not match cycle ${cycle}'s journal/snapshot/state hashes`,
            );
          }
          const onChain = await fetchMemoPayload(
            connection,
            String(d.signature),
          );
          if (onChain === null) {
            throw new Mismatch(
              `record #${rec.seq}: anchor tx ${String(d.signature).slice(0, 12)}… not found on devnet or carries no memo`,
            );
          }
          const parsed = parseAnchorPayload(onChain);
          if (!parsed || onChain !== expectedPayload) {
            throw new Mismatch(
              `record #${rec.seq}: on-chain memo payload for cycle ${cycle} does not match the journal\n  journal:  ${expectedPayload}\n  on-chain: ${onChain}`,
            );
          }
          info.anchorsVerified += 1;
        }
      }
      console.log(
        `anchors: ${info.anchorsVerified} cycle anchor(s) verified on devnet (memo payloads match journal hashes)`,
      );
    }
  } catch (err) {
    if (err instanceof Mismatch) {
      fail(err.message);
    }
    throw err;
  }

  console.log(
    `replayed: ${cycles} cycle(s), ${fillsChecked} fills re-derived, end NAV $${state.navUsd.toFixed(2)}`,
  );
  writeStatus(
    "EXACT",
    `replayed ${cycles} cycle(s), ${fillsChecked} fills, ${info.anchorsVerified} anchor(s) verified on devnet`,
    info,
  );
  console.log("EXACT");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
