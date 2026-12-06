import * as fs from "node:fs";
import * as path from "node:path";
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import { Journal, type JournalRecord } from "./journal.js";

/**
 * On-chain anchor layer (Solana devnet, Memo program only).
 *
 * At the end of every cycle the agent signs ONE Memo transaction whose
 * payload binds the cycle's three evidence hashes together:
 *
 *   tailkeeper:v1:cycle:<n>:<journalHash>:<snapshotHash>:<stateHash>
 *
 *   journalHash  — SHA-256 of the cycle's `state` journal record (the
 *                  journal head at the moment the cycle closed)
 *   snapshotHash — SHA-256 of the cycle's committed CoinGecko snapshot
 *   stateHash    — hash of the post-cycle portfolio state
 *
 * All three hashes are carried in full (64 hex chars each): the payload
 * is ~216 bytes, comfortably inside the Memo program's 566-byte limit,
 * so nothing needs truncating and an auditor can compare the on-chain
 * bytes against the journal character-for-character.
 *
 * Confirmation is done by polling `getSignatureStatuses` over HTTP —
 * never by websocket subscription — so a flaky RPC (or an environment
 * where wss is unusable) cannot wedge the runner. Sends retry with a
 * fresh blockhash when the previous one expires unlanded.
 *
 * If anchoring still fails (RPC down, wallet unfunded, …) the cycle is
 * NOT lost: the anchor request is kept in a persistent pending queue
 * (data/run/pending-anchors.json) and settled by a later run, and the
 * journal records the delay honestly (`anchor-pending` when queued,
 * `anchor` with `delayed: true` when it finally lands).
 */

export const MEMO_PROGRAM_ID = new PublicKey(
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
);

/** SPL Memo payload size limit, in bytes. */
export const MEMO_MAX_BYTES = 566;

const HEX64 = /^[0-9a-f]{64}$/;

export function explorerTxUrl(signature: string): string {
  return `https://explorer.solana.com/tx/${signature}?cluster=devnet`;
}

export function explorerAddressUrl(address: string): string {
  return `https://explorer.solana.com/address/${address}?cluster=devnet`;
}

// ------------------------------------------------------------- payloads

export interface AnchorHashes {
  journalHash: string;
  snapshotHash: string;
  stateHash: string;
}

export function buildAnchorPayload(
  cycle: number,
  hashes: AnchorHashes,
): string {
  for (const [name, h] of Object.entries(hashes)) {
    if (!HEX64.test(h)) {
      throw new Error(`anchor payload: ${name} is not a SHA-256 hex digest`);
    }
  }
  const payload =
    `tailkeeper:v1:cycle:${cycle}:` +
    `${hashes.journalHash}:${hashes.snapshotHash}:${hashes.stateHash}`;
  const bytes = Buffer.byteLength(payload, "utf8");
  if (bytes > MEMO_MAX_BYTES) {
    throw new Error(`anchor payload too long: ${bytes} > ${MEMO_MAX_BYTES}`);
  }
  return payload;
}

export function parseAnchorPayload(
  payload: string,
): ({ cycle: number } & AnchorHashes) | null {
  const m =
    /^tailkeeper:v1:cycle:(\d+):([0-9a-f]{64}):([0-9a-f]{64}):([0-9a-f]{64})$/.exec(
      payload.trim(),
    );
  if (!m) return null;
  return {
    cycle: Number(m[1]),
    journalHash: m[2]!,
    snapshotHash: m[3]!,
    stateHash: m[4]!,
  };
}

// ------------------------------------------------------------ base58

const B58_ALPHABET =
  "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Minimal base58 decoder (instruction data from getTransaction is base58). */
export function decodeBase58(text: string): Buffer {
  let zeros = 0;
  while (zeros < text.length && text[zeros] === "1") zeros += 1;
  let value = 0n;
  for (const ch of text) {
    const digit = B58_ALPHABET.indexOf(ch);
    if (digit < 0) throw new Error(`invalid base58 character: ${ch}`);
    value = value * 58n + BigInt(digit);
  }
  let hex = value === 0n ? "" : value.toString(16);
  if (hex.length % 2 === 1) hex = "0" + hex;
  const body = hex ? Buffer.from(hex, "hex") : Buffer.alloc(0);
  return Buffer.concat([Buffer.alloc(zeros), body]);
}

// ------------------------------------------------------- send + confirm

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface SendMemoOptions {
  /** Full send attempts (fresh blockhash each) before giving up. */
  maxAttempts?: number;
  /** How long to poll for confirmation of one send, in ms. */
  confirmPollMs?: number;
  pollIntervalMs?: number;
}

/**
 * Sign and send a Memo transaction and confirm it by HTTP polling.
 * Returns the signature of the landed transaction. Throws after
 * `maxAttempts` sends expired unlanded or errored on-chain.
 */
export async function sendMemoAnchor(
  connection: Connection,
  keypair: Keypair,
  payload: string,
  opts: SendMemoOptions = {},
): Promise<string> {
  const maxAttempts = opts.maxAttempts ?? 4;
  const confirmPollMs = opts.confirmPollMs ?? 90_000;
  const pollIntervalMs = opts.pollIntervalMs ?? 2_000;
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const { blockhash, lastValidBlockHeight } =
        await connection.getLatestBlockhash("confirmed");
      const instruction = new TransactionInstruction({
        programId: MEMO_PROGRAM_ID,
        keys: [
          { pubkey: keypair.publicKey, isSigner: true, isWritable: false },
        ],
        data: Buffer.from(payload, "utf8"),
      });
      const tx = new Transaction().add(instruction);
      tx.recentBlockhash = blockhash;
      tx.feePayer = keypair.publicKey;
      tx.sign(keypair);
      const signature = await connection.sendRawTransaction(tx.serialize(), {
        skipPreflight: false,
        preflightCommitment: "confirmed",
      });

      const deadline = Date.now() + confirmPollMs;
      for (;;) {
        const statuses = await connection.getSignatureStatuses([signature], {
          searchTransactionHistory: true,
        });
        const st = statuses.value[0];
        if (st) {
          if (st.err) {
            throw new Error(
              `anchor tx ${signature} failed on-chain: ${JSON.stringify(st.err)}`,
            );
          }
          if (
            st.confirmationStatus === "confirmed" ||
            st.confirmationStatus === "finalized"
          ) {
            return signature;
          }
        }
        const height = await connection.getBlockHeight("confirmed");
        if (height > lastValidBlockHeight) {
          throw new Error(
            `anchor tx ${signature} expired unlanded (block height ${height} > ${lastValidBlockHeight})`,
          );
        }
        if (Date.now() > deadline) {
          throw new Error(
            `anchor tx ${signature} not confirmed within ${confirmPollMs}ms`,
          );
        }
        await sleep(pollIntervalMs);
      }
    } catch (err) {
      lastError = err;
      if (attempt < maxAttempts) await sleep(3_000 * attempt);
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("anchor send failed");
}

// ------------------------------------------------------------ read back

/**
 * Fetch a transaction from devnet and return the payload of its Memo
 * instruction (the agent's anchors carry exactly one), or null when the
 * transaction or the memo is not there. Retries briefly because RPC
 * nodes can lag a just-confirmed signature.
 */
export async function fetchMemoPayload(
  connection: Connection,
  signature: string,
  attempts = 4,
): Promise<string | null> {
  for (let i = 1; i <= attempts; i++) {
    const tx = await connection.getTransaction(signature, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });
    if (tx) {
      if (tx.meta?.err) return null;
      // Legacy and v0 messages differ in how account keys are exposed;
      // read them structurally so both shapes work.
      const message = tx.transaction.message as unknown as {
        staticAccountKeys?: PublicKey[];
        accountKeys?: PublicKey[];
        instructions: { programIdIndex: number; data: string }[];
      };
      const keys = message.staticAccountKeys ?? message.accountKeys ?? [];
      for (const ix of message.instructions) {
        const programId = keys[ix.programIdIndex];
        if (programId && programId.equals(MEMO_PROGRAM_ID)) {
          return decodeBase58(ix.data).toString("utf8");
        }
      }
      return null;
    }
    if (i < attempts) await sleep(2_500 * i);
  }
  return null;
}

// -------------------------------------------------------- pending queue

export interface PendingAnchor extends AnchorHashes {
  cycle: number;
  cycleId: string;
  payload: string;
  /** Unix seconds when the anchor was first queued. */
  queuedAt: number;
  /** Send attempts made so far across all runs. */
  attempts: number;
  lastError: string | null;
  /** Why this anchor is queued late, when applicable (else null). */
  note: string | null;
}

export function loadPendingAnchors(queuePath: string): PendingAnchor[] {
  if (!fs.existsSync(queuePath)) return [];
  const parsed = JSON.parse(
    fs.readFileSync(queuePath, "utf8"),
  ) as PendingAnchor[];
  return Array.isArray(parsed) ? parsed : [];
}

export function savePendingAnchors(
  queuePath: string,
  entries: PendingAnchor[],
): void {
  fs.mkdirSync(path.dirname(queuePath), { recursive: true });
  const sorted = [...entries].sort((a, b) => a.cycle - b.cycle);
  fs.writeFileSync(queuePath, JSON.stringify(sorted, null, 2) + "\n", "utf8");
}

/** Add an entry unless that cycle is already queued. Returns the new list. */
export function enqueuePending(
  entries: PendingAnchor[],
  entry: PendingAnchor,
): PendingAnchor[] {
  if (entries.some((e) => e.cycle === entry.cycle)) return entries;
  return [...entries, entry].sort((a, b) => a.cycle - b.cycle);
}

/**
 * Scan journal records for cycles that closed (have a `state` record)
 * but have no `anchor` record yet, and build their pending entries.
 * This is what retro-anchors cycle-0001: it ran before the anchor layer
 * existed, so its first drain honestly reports `delayed: true`.
 */
export function collectUnanchoredCycles(
  records: JournalRecord[],
  note: string,
): PendingAnchor[] {
  const snapshotByCycle = new Map<number, string>();
  const closed = new Map<number, JournalRecord>();
  const anchored = new Set<number>();
  for (const rec of records) {
    const cycle = rec.data.cycle;
    if (typeof cycle !== "number") continue;
    if (rec.kind === "universe" && typeof rec.data.snapshotHash === "string") {
      snapshotByCycle.set(cycle, rec.data.snapshotHash);
    } else if (rec.kind === "state") {
      closed.set(cycle, rec);
    } else if (rec.kind === "anchor") {
      anchored.add(cycle);
    }
  }
  const out: PendingAnchor[] = [];
  for (const [cycle, stateRec] of [...closed.entries()].sort(
    (a, b) => a[0] - b[0],
  )) {
    if (anchored.has(cycle)) continue;
    const snapshotHash = snapshotByCycle.get(cycle);
    const stateHash = stateRec.data.stateHash;
    if (!snapshotHash || typeof stateHash !== "string") continue;
    const hashes: AnchorHashes = {
      journalHash: stateRec.hash,
      snapshotHash,
      stateHash,
    };
    out.push({
      ...hashes,
      cycle,
      cycleId: stateRec.subject,
      payload: buildAnchorPayload(cycle, hashes),
      queuedAt: Math.floor(Date.now() / 1000),
      attempts: 0,
      lastError: null,
      note,
    });
  }
  return out;
}

// ---------------------------------------------------------------- drain

export interface DrainOutcome {
  settled: { entry: PendingAnchor; signature: string }[];
  failed: { entry: PendingAnchor; error: string }[];
}

/**
 * Settle every queued anchor, oldest cycle first. Each success is
 * journaled as an `anchor` record (with `delayed: true` when the anchor
 * belongs to an earlier cycle than the one currently running); failures
 * stay in the queue with their attempt count and last error updated.
 */
export async function drainPendingAnchors(
  connection: Connection,
  keypair: Keypair,
  journal: Journal,
  queuePath: string,
  settlingCycle: number | null,
  opts: SendMemoOptions = {},
): Promise<DrainOutcome> {
  const queue = loadPendingAnchors(queuePath);
  const settled: DrainOutcome["settled"] = [];
  const failed: DrainOutcome["failed"] = [];
  const remaining: PendingAnchor[] = [];

  for (const entry of queue) {
    const attemptsBefore = entry.attempts;
    try {
      const signature = await sendMemoAnchor(
        connection,
        keypair,
        entry.payload,
        opts,
      );
      journal.append("anchor", entry.cycleId, {
        cycle: entry.cycle,
        signature,
        payload: entry.payload,
        journalHash: entry.journalHash,
        snapshotHash: entry.snapshotHash,
        stateHash: entry.stateHash,
        explorer: explorerTxUrl(signature),
        delayed: settlingCycle !== entry.cycle,
        queuedAt: entry.queuedAt,
        attempts: attemptsBefore + 1,
        note: entry.note,
      });
      settled.push({ entry, signature });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      const updated: PendingAnchor = {
        ...entry,
        attempts: attemptsBefore + (opts.maxAttempts ?? 4),
        lastError: error,
      };
      remaining.push(updated);
      failed.push({ entry: updated, error });
    }
  }
  savePendingAnchors(queuePath, remaining);
  return { settled, failed };
}
