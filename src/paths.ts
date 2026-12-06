import * as path from "node:path";
import { PROJECT_ROOT } from "./config.js";

/** Canonical locations of the live-run evidence files. */
export const RUN_DIR = path.join(PROJECT_ROOT, "data", "run");
export const JOURNAL_PATH = path.join(RUN_DIR, "journal.jsonl");
export const STATE_PATH = path.join(RUN_DIR, "portfolio.json");
export const SNAPSHOTS_DIR = path.join(PROJECT_ROOT, "data", "snapshots");
