import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

/**
 * Content-hashed JSON snapshots (gzip). Every CoinGecko input the agent
 * acts on is stored as one of these files under data/snapshots/, named by
 * the first 12 hex chars of the SHA-256 of its exact bytes, so a journal
 * record can point at the precise input that caused a decision and the
 * reconciler can re-derive everything from it.
 *
 * Gzip is written with mtime 0 so identical content produces identical
 * bytes (and therefore the same file name) on any run.
 */

export function sha256Bytes(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

/** Write value as gzipped JSON; returns the SHA-256 of the file's bytes. */
export function writeGzipJson(file: string, value: unknown): string {
  const gz = gzipSync(Buffer.from(JSON.stringify(value), "utf8"), {
    level: 9,
  });
  // Zero the gzip header MTIME field (bytes 4-7): identical content must
  // produce identical bytes. (The zlib option for this is missing from
  // the installed @types/node, so set the field directly.)
  gz.writeUInt32LE(0, 4);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, gz);
  fs.renameSync(tmp, file);
  return sha256Bytes(gz);
}

export function readGzipJson<T>(file: string): T {
  return JSON.parse(gunzipSync(fs.readFileSync(file)).toString("utf8")) as T;
}

/** SHA-256 of a file's exact bytes, hex. */
export function sha256FileHex(file: string): string {
  return sha256Bytes(fs.readFileSync(file));
}
