import {
  Connection,
  PublicKey,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import { loadConfig } from "./config.js";
import { sha256Hex } from "./journal.js";
import { getBalanceSol, loadKeypair } from "./wallet.js";

/** SPL Memo program (v2). */
const MEMO_PROGRAM_ID = new PublicKey(
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
);

/**
 * Anchor-test: write ONE Memo transaction on devnet whose payload carries a
 * SHA-256 hash, in the exact format cycle anchors will use:
 *   tailkeeper:v1:<subject>:<sha256-hex>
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
      "BLOCKED: wallet is not funded. Run `npm run wallet:init` to request a faucet airdrop, then rerun.",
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

  const instruction = new TransactionInstruction({
    programId: MEMO_PROGRAM_ID,
    keys: [
      { pubkey: keypair.publicKey, isSigner: true, isWritable: false },
    ],
    data: Buffer.from(payload, "utf8"),
  });
  const tx = new Transaction().add(instruction);
  const { blockhash, lastValidBlockHeight } =
    await connection.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.feePayer = keypair.publicKey;
  tx.sign(keypair);

  const signature = await connection.sendRawTransaction(tx.serialize());
  await connection.confirmTransaction(
    { signature, blockhash, lastValidBlockHeight },
    "confirmed",
  );

  console.log(`memo payload: ${payload}`);
  console.log(`tx signature: ${signature}`);
  console.log(
    `explorer    : https://explorer.solana.com/tx/${signature}?cluster=devnet`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
