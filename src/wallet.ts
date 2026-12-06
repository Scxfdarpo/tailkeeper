import * as fs from "node:fs";
import * as path from "node:path";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  type PublicKey,
} from "@solana/web3.js";

/**
 * Agent wallet handling. The keypair file (Solana CLI JSON format: an array
 * of secret-key bytes) lives OUTSIDE the repo and is created with mode 600.
 * The secret key is never printed, logged or committed.
 */

export function loadOrCreateKeypair(keypairPath: string): {
  keypair: Keypair;
  created: boolean;
} {
  if (fs.existsSync(keypairPath)) {
    const raw = JSON.parse(fs.readFileSync(keypairPath, "utf8")) as number[];
    return { keypair: Keypair.fromSecretKey(Uint8Array.from(raw)), created: false };
  }
  const keypair = Keypair.generate();
  fs.mkdirSync(path.dirname(keypairPath), { recursive: true });
  fs.writeFileSync(
    keypairPath,
    JSON.stringify(Array.from(keypair.secretKey)),
    { mode: 0o600 },
  );
  fs.chmodSync(keypairPath, 0o600);
  return { keypair, created: true };
}

export function loadKeypair(keypairPath: string): Keypair {
  const raw = JSON.parse(fs.readFileSync(keypairPath, "utf8")) as number[];
  return Keypair.fromSecretKey(Uint8Array.from(raw));
}

export async function getBalanceSol(
  connection: Connection,
  pubkey: PublicKey,
): Promise<number> {
  const lamports = await connection.getBalance(pubkey, "confirmed");
  return lamports / LAMPORTS_PER_SOL;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Request a devnet airdrop, retrying patiently through faucet rate limits.
 * Returns the airdrop signature, or null if every attempt failed.
 */
export async function airdropWithRetry(
  connection: Connection,
  pubkey: PublicKey,
  sol: number,
  attempts = 5,
): Promise<string | null> {
  const lamports = Math.round(sol * LAMPORTS_PER_SOL);
  for (let i = 1; i <= attempts; i++) {
    try {
      const sig = await connection.requestAirdrop(pubkey, lamports);
      const latest = await connection.getLatestBlockhash("confirmed");
      await connection.confirmTransaction(
        { signature: sig, ...latest },
        "confirmed",
      );
      return sig;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`  airdrop attempt ${i}/${attempts} failed: ${msg}`);
      if (i < attempts) await sleep(Math.min(60_000, 8000 * i));
    }
  }
  return null;
}
