import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import {
  MEMO_MAX_BYTES,
  buildAnchorPayload,
  collectUnanchoredCycles,
  decodeBase58,
  enqueuePending,
  loadPendingAnchors,
  parseAnchorPayload,
  savePendingAnchors,
  type PendingAnchor,
} from "../src/anchor.js";
import type { JournalRecord } from "../src/journal.js";

const H = (ch: string) => ch.repeat(64);
const HASHES = {
  journalHash: H("a"),
  snapshotHash: H("b"),
  stateHash: H("c"),
};

test("anchor payload: format, round-trip parse, memo limit", () => {
  const payload = buildAnchorPayload(2, HASHES);
  assert.equal(
    payload,
    `tailkeeper:v1:cycle:2:${H("a")}:${H("b")}:${H("c")}`,
  );
  assert.ok(Buffer.byteLength(payload, "utf8") <= MEMO_MAX_BYTES);
  assert.deepEqual(parseAnchorPayload(payload), { cycle: 2, ...HASHES });
});

test("anchor payload: rejects malformed hashes and payloads", () => {
  assert.throws(() =>
    buildAnchorPayload(1, { ...HASHES, stateHash: "xyz" }),
  );
  assert.equal(parseAnchorPayload("tailkeeper:v1:cycle:2:short"), null);
  assert.equal(parseAnchorPayload(""), null);
  assert.equal(
    parseAnchorPayload(`tailkeeper:v1:anchor-test:${H("a")}`),
    null,
  );
});

test("base58 decode matches known vectors", () => {
  assert.equal(decodeBase58("1").toString("hex"), "00");
  assert.equal(decodeBase58("2").toString("hex"), "01");
  assert.equal(decodeBase58("1112").toString("hex"), "00000001");
  // "hello world" in base58 (canonical bs58 test vector)
  assert.equal(
    decodeBase58("StV1DL6CwTryKyV").toString("utf8"),
    "hello world",
  );
});

function entry(cycle: number): PendingAnchor {
  return {
    ...HASHES,
    cycle,
    cycleId: `cycle-${String(cycle).padStart(4, "0")}`,
    payload: buildAnchorPayload(cycle, HASHES),
    queuedAt: 1_700_000_000,
    attempts: 0,
    lastError: null,
    note: null,
  };
}

test("pending queue: enqueue dedupes by cycle and stays sorted", () => {
  let q = enqueuePending([], entry(3));
  q = enqueuePending(q, entry(1));
  q = enqueuePending(q, entry(3)); // duplicate cycle: ignored
  assert.deepEqual(
    q.map((e) => e.cycle),
    [1, 3],
  );
});

test("pending queue: save/load round-trips through disk", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tailkeeper-anchor-"));
  const file = path.join(dir, "pending-anchors.json");
  assert.deepEqual(loadPendingAnchors(file), []);
  savePendingAnchors(file, [entry(2), entry(1)]);
  const loaded = loadPendingAnchors(file);
  assert.deepEqual(
    loaded.map((e) => e.cycle),
    [1, 2],
  );
  assert.equal(loaded[0]!.payload, buildAnchorPayload(1, HASHES));
  fs.rmSync(dir, { recursive: true, force: true });
});

function rec(
  seq: number,
  kind: string,
  cycle: number | null,
  data: Record<string, unknown>,
  hash: string,
): JournalRecord {
  return {
    seq,
    ts: 1_700_000_000 + seq,
    kind,
    subject: cycle === null ? "standalone" : `cycle-${String(cycle).padStart(4, "0")}`,
    data: { cycle, ...data },
    prev: H("0"),
    hash,
  };
}

test("collectUnanchoredCycles: closed-but-unanchored cycles only", () => {
  const records: JournalRecord[] = [
    rec(1, "universe", null, { snapshotHash: H("d") }, H("1")),
    rec(2, "universe", 1, { snapshotHash: H("b") }, H("2")),
    rec(3, "state", 1, { stateHash: H("c") }, H("a")),
    rec(4, "universe", 2, { snapshotHash: H("e") }, H("4")),
    rec(5, "state", 2, { stateHash: H("f") }, H("5")),
    rec(6, "anchor", 2, { signature: "sig" }, H("6")),
    rec(7, "state", 3, { stateHash: H("7") }, H("7")), // no universe rec: skipped
  ];
  const pending = collectUnanchoredCycles(records, "test note");
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.cycle, 1);
  assert.equal(pending[0]!.journalHash, H("a")); // the state record's own hash
  assert.equal(pending[0]!.snapshotHash, H("b"));
  assert.equal(pending[0]!.stateHash, H("c"));
  assert.equal(pending[0]!.note, "test note");
  assert.equal(
    pending[0]!.payload,
    `tailkeeper:v1:cycle:1:${H("a")}:${H("b")}:${H("c")}`,
  );
});
