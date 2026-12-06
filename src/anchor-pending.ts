import { Connection } from "@solana/web3.js";
import {
  drainPendingAnchors,
  explorerTxUrl,
  loadPendingAnchors,
} from "./anchor.js";
import { loadConfig } from "./config.js";
import { Journal } from "./journal.js";
import { JOURNAL_PATH, PENDING_ANCHORS_PATH } from "./paths.js";
import { loadKeypair } from "./wallet.js";

/**
 * Settle the pending-anchor queue without running a cycle: for anchors
 * that failed to land when their cycle closed (flaky RPC, wallet
 * temporarily unfunded, …). Each settled anchor is journaled with
 * `delayed: true`; failures stay queued with their error updated.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  const queue = loadPendingAnchors(PENDING_ANCHORS_PATH);
  if (queue.length === 0) {
    console.log("pending-anchor queue is empty");
    return;
  }
  console.log(`settling ${queue.length} pending anchor(s)...`);
  const keypair = loadKeypair(config.walletKeypairPath);
  const connection = new Connection(config.solanaRpcUrl, "confirmed");
  const journal = new Journal(JOURNAL_PATH);
  const { settled, failed } = await drainPendingAnchors(
    connection,
    keypair,
    journal,
    PENDING_ANCHORS_PATH,
    null,
  );
  for (const { entry, signature } of settled) {
    console.log(
      `anchor: cycle ${entry.cycle} settled (delayed): ${explorerTxUrl(signature)}`,
    );
  }
  for (const { entry, error } of failed) {
    console.log(`anchor: cycle ${entry.cycle} still pending: ${error}`);
  }
  if (failed.length > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
