import * as path from "node:path";
import { PROJECT_ROOT } from "./config.js";

/** Canonical locations of the live-run evidence files. */
export const RUN_DIR = path.join(PROJECT_ROOT, "data", "run");
export const JOURNAL_PATH = path.join(RUN_DIR, "journal.jsonl");
export const STATE_PATH = path.join(RUN_DIR, "portfolio.json");
export const SNAPSHOTS_DIR = path.join(PROJECT_ROOT, "data", "snapshots");
/** Anchors that failed to land and are waiting for a later run to settle. */
export const PENDING_ANCHORS_PATH = path.join(RUN_DIR, "pending-anchors.json");
/** Written by every reconcile run; the dashboard badge reads it. */
export const RECONCILE_STATUS_PATH = path.join(RUN_DIR, "reconcile-status.json");
/** Generated static dashboard (GitHub Pages serves this folder). */
export const DOCS_DIR = path.join(PROJECT_ROOT, "docs");
