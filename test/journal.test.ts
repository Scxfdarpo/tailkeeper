import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { Journal, verifyChain } from "../src/journal.js";

function tempJournal(): { dir: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tailkeeper-journal-"));
  return { dir, file: path.join(dir, "journal.jsonl") };
}

function readRecords(file: string): Record<string, unknown>[] {
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

function writeRecords(file: string, recs: Record<string, unknown>[]): void {
  fs.writeFileSync(
    file,
    recs.map((r) => JSON.stringify(r)).join("\n") + "\n",
    "utf8",
  );
}

test("append + verify: a fresh chain verifies and resumes", () => {
  const { file } = tempJournal();
  const j = new Journal(file);
  const r1 = j.append("cycle", "universe", { size: 231 });
  const r2 = j.append("cycle", "fills", { count: 25 });
  assert.equal(r1.seq, 1);
  assert.equal(r2.seq, 2);
  assert.equal(r2.prev, r1.hash);

  const v = verifyChain(file);
  assert.equal(v.ok, true);
  assert.equal(v.count, 2);
  assert.equal(v.head, r2.hash);

  // A second Journal on the same file continues the chain.
  const j2 = new Journal(file);
  const r3 = j2.append("cycle", "anchor", { tx: "sig" });
  assert.equal(r3.seq, 3);
  assert.equal(r3.prev, r2.hash);
  assert.equal(verifyChain(file).ok, true);
});

test("tampering with a record body is caught", () => {
  const { file } = tempJournal();
  const j = new Journal(file);
  j.append("cycle", "universe", { size: 231 });
  j.append("cycle", "fills", { count: 25 });
  j.append("cycle", "anchor", { tx: "sig" });

  const recs = readRecords(file);
  (recs[1]!.data as Record<string, unknown>).count = 9999; // silent edit
  writeRecords(file, recs);

  const v = verifyChain(file);
  assert.equal(v.ok, false);
  assert.equal(v.badSeq, 2);
});

test("tampering with a prev link is caught", () => {
  const { file } = tempJournal();
  const j = new Journal(file);
  j.append("cycle", "universe", { size: 231 });
  j.append("cycle", "fills", { count: 25 });

  const recs = readRecords(file);
  recs[1]!.prev = "f".repeat(64); // relink attempt
  writeRecords(file, recs);

  const v = verifyChain(file);
  assert.equal(v.ok, false);
  assert.equal(v.badSeq, 2);
});

test("deleting a middle record is caught", () => {
  const { file } = tempJournal();
  const j = new Journal(file);
  j.append("cycle", "universe", { size: 231 });
  j.append("cycle", "fills", { count: 25 });
  j.append("cycle", "anchor", { tx: "sig" });

  const recs = readRecords(file);
  recs.splice(1, 1); // drop the fills record entirely
  writeRecords(file, recs);

  const v = verifyChain(file);
  assert.equal(v.ok, false);
});
