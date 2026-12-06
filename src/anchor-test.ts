import { Connection } from "@solana/web3.js";
import { explorerTxUrl, sendMemoAnchor } from "./anchor.js";
import { loadConfig } from "./config.js";
import { sha256Hex } from "./journal.js";
import { getBalanceSol, loadKeypair } from "./wallet.js";

/**
 * Anchor-test: write ONE Memo transaction on devnet whose payload carries
 * a SHA-256 hash, in the format family the cycle anchors use:
 *   tailkeeper:v1:<subject>:<sha256-hex>
 * Confirmation is HTTP polling (see anchor.ts) — no websockets.
 * Prints the transaction signature and its Solana Explorer URL.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  const keypair = loadKeypair(config.walletKeypairPath);
  const connection = new Connection(config.solanaRpcUrl, "confirmed");

  const balance = await getBalanceSol(connection, keypair.publicKey);
  console.log(`agent wallet: ${keypair.publicKey.toBase58()}`);
  console.log(`balance     : ${balance} SOL`);
  if (balance <= 0) {
    console.log(
      "BLOCKED: wallet is not funded. Fund it from https://faucet.solana.com (devnet), then rerun.",
    );
    process.exit(2);
  }

  const digest = sha256Hex(
    JSON.stringify({
      project: "tailkeeper",
      purpose: "anchor-test",
      ts: Math.floor(Date.now() / 1000),
    }),
  );
  const payload = `tailkeeper:v1:anchor-test:${digest}`;

  const signature = await sendMemoAnchor(connection, keypair, payload);

  console.log(`memo payload: ${payload}`);
  console.log(`tx signature: ${signature}`);
  console.log(`explorer    : ${explorerTxUrl(signature)}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
