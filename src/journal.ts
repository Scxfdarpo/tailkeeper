import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Append-only, hash-chained decision journal (JSONL).
 *
 * Same construction as the SpreadHawk journal: every record carries the
 * SHA-256 of the previous record, so the log is tamper-evident. Each
 * record's hash covers the canonical JSON of {seq, ts, kind, subject,
 * data, prev}. A cycle's head hash is what gets anchored on Solana
 * devnet via a Memo transaction.
 */

export const GENESIS_PREV = "0".repeat(64);

/** Deterministic JSON: object keys sorted recursively, compact separators. */
export function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return "[" + value.map((v) => canonical(v)).join(",") + "]";
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return (
    "{" +
    keys.map((k) => JSON.stringify(k) + ":" + canonical(obj[k])).join(",") +
    "}"
  );
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export interface JournalRecord {
  seq: number;
  /** Unix seconds. */
  ts: number;
  kind: string;
  subject: string;
  data: Record<string, unknown>;
  prev: string;
  hash: string;
}

function hashRecord(rec: Omit<JournalRecord, "hash">): string {
  return sha256Hex(
    canonical({
      seq: rec.seq,
      ts: rec.ts,
      kind: rec.kind,
      subject: rec.subject,
      data: rec.data,
      prev: rec.prev,
    }),
  );
}

export class Journal {
  readonly path: string;
  private seq = 0;
  private prev = GENESIS_PREV;

  constructor(path: string) {
    this.path = path;
    if (fs.existsSync(path)) {
      for (const line of fs.readFileSync(path, "utf8").split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const rec = JSON.parse(trimmed) as JournalRecord;
        this.seq = rec.seq;
        this.prev = rec.hash;
      }
    }
  }

  get head(): string {
    return this.prev;
  }

  get length(): number {
    return this.seq;
  }

  append(
    kind: string,
    subject: string,
    data: Record<string, unknown>,
  ): JournalRecord {
    this.seq += 1;
    const body: Omit<JournalRecord, "hash"> = {
      seq: this.seq,
      ts: Math.floor(Date.now() / 1000),
      kind,
      subject,
      data,
      prev: this.prev,
    };
    const rec: JournalRecord = { ...body, hash: hashRecord(body) };
    fs.mkdirSync(path.dirname(this.path), { recursive: true });
    fs.appendFileSync(this.path, canonical(rec) + "\n", "utf8");
    this.prev = rec.hash;
    return rec;
  }
}

/** Parse every record in a journal file (empty list when it doesn't exist). */
export function readRecords(path: string): JournalRecord[] {
  if (!fs.existsSync(path)) return [];
  return fs
    .readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as JournalRecord);
}

export interface VerifyResult {
  ok: boolean;
  count: number;
  head: string;
  /** Seq of the first record that failed verification, when ok=false. */
  badSeq: number | null;
}

/** Recompute the whole chain. Any edited, reordered or relinked record fails. */
export function verifyChain(path: string): VerifyResult {
  let prev = GENESIS_PREV;
  let count = 0;
  if (!fs.existsSync(path)) return { ok: true, count: 0, head: prev, badSeq: null };
  for (const line of fs.readFileSync(path, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const rec = JSON.parse(trimmed) as JournalRecord;
    if (rec.prev !== prev) {
      return { ok: false, count, head: prev, badSeq: rec.seq };
    }
    if (hashRecord(rec) !== rec.hash) {
      return { ok: false, count, head: prev, badSeq: rec.seq };
    }
    prev = rec.hash;
    count += 1;
  }
  return { ok: true, count, head: prev, badSeq: null };
}
