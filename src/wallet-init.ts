import { Connection } from "@solana/web3.js";
import { loadConfig } from "./config.js";
import { airdropWithRetry, getBalanceSol, loadOrCreateKeypair } from "./wallet.js";

/**
 * Create the agent's devnet wallet (if needed) and fund it from the faucet.
 * Prints only the PUBLIC key and balances — never the secret key.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  const { keypair, created } = loadOrCreateKeypair(config.walletKeypairPath);
  const pubkey = keypair.publicKey;
  console.log(`wallet file : ${config.walletKeypairPath}${created ? " (created, mode 600)" : ""}`);
  console.log(`public key  : ${pubkey.toBase58()}`);
  console.log(`rpc         : ${config.solanaRpcUrl}`);

  const connection = new Connection(config.solanaRpcUrl, "confirmed");
  let balance = await getBalanceSol(connection, pubkey);
  console.log(`balance     : ${balance} SOL`);

  if (balance < 0.5) {
    console.log("requesting devnet airdrop (1 SOL, retrying through faucet limits)...");
    const sig = await airdropWithRetry(connection, pubkey, 1, 5);
    if (sig) {
      console.log(`airdrop tx  : ${sig}`);
    } else {
      console.log("airdrop     : FAILED after retries (faucet rate limit) — rerun later; wallet is ready.");
    }
    balance = await getBalanceSol(connection, pubkey);
    console.log(`balance now : ${balance} SOL`);
  }
  console.log(`explorer    : https://explorer.solana.com/address/${pubkey.toBase58()}?cluster=devnet`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
