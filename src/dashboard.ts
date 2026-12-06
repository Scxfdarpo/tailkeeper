import * as fs from "node:fs";
import * as path from "node:path";
import { explorerAddressUrl, explorerTxUrl } from "./anchor.js";
import { PROJECT_ROOT, loadConfig } from "./config.js";
import { readRecords, type JournalRecord } from "./journal.js";
import {
  DOCS_DIR,
  JOURNAL_PATH,
  RECONCILE_STATUS_PATH,
  STATE_PATH,
} from "./paths.js";
import { readGzipJson } from "./snapshot.js";
import {
  INITIAL_NAV_USD,
  type PortfolioState,
} from "./strategy.js";
import type { UniverseSnapshot } from "./universe.js";
import { loadKeypair } from "./wallet.js";

/**
 * Static dashboard generator. Reads the journal, the portfolio state,
 * the committed CoinGecko snapshots and the latest reconcile status,
 * and writes a single self-contained docs/index.html (no external
 * assets) for GitHub Pages. Every number on the page traces to a
 * journal record; every cycle links to its devnet anchor transaction.
 */

function esc(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function usd(n: number, digits = 2): string {
  return (
    "$" +
    n.toLocaleString("en-US", {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    })
  );
}

function pct(n: number): string {
  return `${n >= 0 ? "+" : ""}${(n * 100).toFixed(2)}%`;
}

function fmtQty(n: number): string {
  if (n >= 1000) return n.toLocaleString("en-US", { maximumFractionDigits: 2 });
  if (n >= 1) return n.toFixed(4);
  return n.toPrecision(4);
}

function fmtPrice(n: number): string {
  if (n >= 100) return n.toFixed(2);
  if (n >= 1) return n.toFixed(4);
  return n.toPrecision(4);
}

interface CycleRow {
  cycle: number;
  cycleId: string;
  ts: number;
  fills: number;
  turnoverUsd: number;
  feesUsd: number;
  breakerTripped: boolean;
  navUsd: number;
  universeSize: number | null;
  snapshotFile: string | null;
  anchorSignature: string | null;
  anchorDelayed: boolean;
  anchorPending: boolean;
}

interface ReconcileStatus {
  verdict: string;
  detail: string;
  checkedAt: string;
  cycles: number;
  fills: number;
  anchorsVerified: number;
  journalRecords: number;
}

function main(): void {
  const records = readRecords(JOURNAL_PATH);
  if (records.length === 0) {
    console.error("no journal records yet — run a cycle first");
    process.exit(1);
  }
  const state = JSON.parse(
    fs.readFileSync(STATE_PATH, "utf8"),
  ) as PortfolioState;

  // ---- per-cycle rows from the journal
  const cycles = new Map<number, CycleRow>();
  const row = (cycle: number, cycleId: string): CycleRow => {
    let r = cycles.get(cycle);
    if (!r) {
      r = {
        cycle,
        cycleId,
        ts: 0,
        fills: 0,
        turnoverUsd: 0,
        feesUsd: 0,
        breakerTripped: false,
        navUsd: 0,
        universeSize: null,
        snapshotFile: null,
        anchorSignature: null,
        anchorDelayed: false,
        anchorPending: false,
      };
      cycles.set(cycle, r);
    }
    return r;
  };
  let latestScores: JournalRecord | null = null;
  for (const rec of records) {
    const d = rec.data;
    if (typeof d.cycle !== "number") continue;
    const r = row(d.cycle, rec.subject);
    if (rec.kind === "universe") {
      const counts = d.counts as { included?: number } | undefined;
      r.universeSize = counts?.included ?? null;
      r.snapshotFile = typeof d.snapshotFile === "string" ? d.snapshotFile : null;
    } else if (rec.kind === "scores") {
      latestScores = rec;
    } else if (rec.kind === "fills") {
      r.fills = Array.isArray(d.fills) ? d.fills.length : 0;
      r.turnoverUsd = Number(d.turnoverUsd ?? 0);
      r.feesUsd = Number(d.feesUsd ?? 0);
      r.breakerTripped = d.breakerTripped === true;
    } else if (rec.kind === "state") {
      r.navUsd = Number(d.navUsd ?? 0);
      r.ts = rec.ts;
    } else if (rec.kind === "anchor") {
      r.anchorSignature = String(d.signature);
      r.anchorDelayed = d.delayed === true;
      r.anchorPending = false;
    } else if (rec.kind === "anchor-pending") {
      if (!r.anchorSignature) r.anchorPending = true;
    }
  }
  const cycleRows = [...cycles.values()]
    .filter((r) => r.navUsd > 0)
    .sort((a, b) => a.cycle - b.cycle);

  // ---- token metadata + SOL benchmark from the committed snapshots
  const nameById = new Map<string, { name: string; symbol: string }>();
  const solPriceByCycle = new Map<number, number>();
  for (const r of cycleRows) {
    if (!r.snapshotFile) continue;
    const snap = readGzipJson<UniverseSnapshot>(
      path.join(PROJECT_ROOT, r.snapshotFile),
    );
    for (const c of snap.markets) {
      nameById.set(c.id, { name: c.name, symbol: c.symbol });
      if (c.id === "solana" && c.current_price) {
        solPriceByCycle.set(r.cycle, c.current_price);
      }
    }
  }
  const firstSol = cycleRows.length
    ? solPriceByCycle.get(cycleRows[0]!.cycle)
    : undefined;

  // ---- NAV vs SOL benchmark series (both start at the $100k reference)
  interface Point {
    label: string;
    nav: number;
    bench: number | null;
  }
  const series: Point[] = [
    { label: "start", nav: INITIAL_NAV_USD, bench: INITIAL_NAV_USD },
  ];
  for (const r of cycleRows) {
    const sol = solPriceByCycle.get(r.cycle);
    series.push({
      label: `cycle ${r.cycle}`,
      nav: r.navUsd,
      bench:
        sol && firstSol ? INITIAL_NAV_USD * (sol / firstSol) : null,
    });
  }

  // ---- inline SVG chart
  const chart = (points: Point[]): string => {
    const W = 760;
    const H = 280;
    const PAD = { l: 64, r: 16, t: 16, b: 30 };
    const values = points.flatMap((p) =>
      p.bench === null ? [p.nav] : [p.nav, p.bench],
    );
    let min = Math.min(...values);
    let max = Math.max(...values);
    if (max - min < 1) {
      min -= 1;
      max += 1;
    }
    const padY = (max - min) * 0.1;
    min -= padY;
    max += padY;
    const x = (i: number) =>
      PAD.l + (i * (W - PAD.l - PAD.r)) / Math.max(1, points.length - 1);
    const y = (v: number) =>
      PAD.t + ((max - v) * (H - PAD.t - PAD.b)) / (max - min);
    const line = (pick: (p: Point) => number | null, color: string) => {
      const pts = points
        .map((p, i) => {
          const v = pick(p);
          return v === null ? null : `${x(i).toFixed(1)},${y(v).toFixed(1)}`;
        })
        .filter((s): s is string => s !== null)
        .join(" ");
      const dots = points
        .map((p, i) => {
          const v = pick(p);
          return v === null
            ? ""
            : `<circle cx="${x(i).toFixed(1)}" cy="${y(v).toFixed(1)}" r="3.5" fill="${color}"><title>${esc(p.label)}: ${usd(v)}</title></circle>`;
        })
        .join("");
      return `<polyline points="${pts}" fill="none" stroke="${color}" stroke-width="2"/>${dots}`;
    };
    const grid = [0, 0.25, 0.5, 0.75, 1]
      .map((f) => {
        const v = min + f * (max - min);
        const yy = y(v).toFixed(1);
        return `<line x1="${PAD.l}" y1="${yy}" x2="${W - PAD.r}" y2="${yy}" stroke="#2a3140" stroke-width="1"/><text x="${PAD.l - 8}" y="${yy}" fill="#8b94a7" font-size="11" text-anchor="end" dominant-baseline="middle">${usd(v, 0)}</text>`;
      })
      .join("");
    const xlabels = points
      .map(
        (p, i) =>
          `<text x="${x(i).toFixed(1)}" y="${H - 8}" fill="#8b94a7" font-size="11" text-anchor="middle">${esc(p.label)}</text>`,
      )
      .join("");
    return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="NAV versus SOL benchmark chart">${grid}${line((p) => p.nav, "#4da3ff")}${line((p) => p.bench, "#f5b84c")}${xlabels}</svg>`;
  };

  // ---- reconcile badge
  let status: ReconcileStatus | null = null;
  if (fs.existsSync(RECONCILE_STATUS_PATH)) {
    status = JSON.parse(
      fs.readFileSync(RECONCILE_STATUS_PATH, "utf8"),
    ) as ReconcileStatus;
  }
  const badge = status
    ? `<span class="badge ${status.verdict === "EXACT" ? "ok" : "bad"}">reconcile: ${esc(status.verdict)}</span> <span class="muted">${esc(status.detail)} · checked ${esc(status.checkedAt.replace("T", " ").replace(/\..*$/, " UTC"))}</span>`
    : `<span class="badge warn">reconcile: not run yet</span>`;

  // ---- wallet (public address only; the keypair never leaves the VM)
  let walletHtml = "";
  try {
    const config = loadConfig();
    const pub = loadKeypair(config.walletKeypairPath).publicKey.toBase58();
    walletHtml = `<a href="${explorerAddressUrl(pub)}">${esc(pub)}</a>`;
  } catch {
    walletHtml = `<span class="muted">unavailable</span>`;
  }

  // ---- basket table
  const scoreById = new Map<string, number>();
  if (latestScores) {
    const basket = latestScores.data.basket as
      | { id: string; score: number }[]
      | undefined;
    for (const b of basket ?? []) scoreById.set(b.id, b.score);
  }
  const basketRows = [...state.positions]
    .map((p) => ({ ...p, value: p.qty * p.priceUsd }))
    .sort((a, b) => b.value - a.value)
    .map((p) => {
      const meta = nameById.get(p.id);
      const score = scoreById.get(p.id);
      return `<tr>
        <td><strong>${esc(meta?.name ?? p.id)}</strong> <span class="muted">${esc((meta?.symbol ?? "").toUpperCase())}</span></td>
        <td class="num">${fmtQty(p.qty)}</td>
        <td class="num">$${fmtPrice(p.priceUsd)}</td>
        <td class="num">${usd(p.value)}</td>
        <td class="num">${((p.value / state.navUsd) * 100).toFixed(2)}%</td>
        <td class="num">${score === undefined ? "—" : score.toFixed(3)}</td>
      </tr>`;
    })
    .join("\n");

  const cycleTableRows = [...cycleRows]
    .sort((a, b) => b.cycle - a.cycle)
    .map((r) => {
      const when = r.ts
        ? new Date(r.ts * 1000).toISOString().replace("T", " ").replace(/\..*$/, " UTC")
        : "—";
      const anchor = r.anchorSignature
        ? `<a href="${explorerTxUrl(r.anchorSignature)}">devnet tx</a>${r.anchorDelayed ? ` <span class="muted">(delayed)</span>` : ""}`
        : r.anchorPending
          ? `<span class="badge warn">anchor pending</span>`
          : `<span class="muted">—</span>`;
      return `<tr>
        <td>${esc(r.cycleId)}</td>
        <td>${esc(when)}</td>
        <td class="num">${r.universeSize ?? "—"}</td>
        <td class="num">${r.breakerTripped ? "breaker" : r.fills}</td>
        <td class="num">${usd(r.turnoverUsd)}</td>
        <td class="num">${usd(r.feesUsd)}</td>
        <td class="num">${usd(r.navUsd)}</td>
        <td>${anchor}</td>
      </tr>`;
    })
    .join("\n");

  const latest = cycleRows[cycleRows.length - 1];
  const navChange = state.navUsd / INITIAL_NAV_USD - 1;
  const latestBench = series[series.length - 1]?.bench ?? null;
  const benchChange =
    latestBench === null ? null : latestBench / INITIAL_NAV_USD - 1;
  const latestUniverse = latest?.universeSize ?? null;

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>TailKeeper — Solana long-tail index agent</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; background: #0d1117; color: #e6edf3; }
  main { max-width: 880px; margin: 0 auto; padding: 28px 20px 48px; }
  h1 { font-size: 28px; margin: 0 0 4px; }
  h2 { font-size: 18px; margin: 32px 0 10px; }
  .sub { color: #8b94a7; margin: 0 0 18px; }
  .muted { color: #8b94a7; }
  a { color: #4da3ff; }
  .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin: 18px 0 6px; }
  .stat { background: #161b26; border: 1px solid #2a3140; border-radius: 10px; padding: 12px 14px; }
  .stat .k { color: #8b94a7; font-size: 12px; text-transform: uppercase; letter-spacing: .04em; }
  .stat .v { font-size: 20px; font-weight: 600; margin-top: 4px; }
  .card { background: #11161f; border: 1px solid #2a3140; border-radius: 10px; padding: 16px; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; }
  th, td { padding: 7px 8px; border-bottom: 1px solid #232a38; text-align: left; }
  th { color: #8b94a7; font-weight: 500; }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
  .badge { display: inline-block; padding: 2px 9px; border-radius: 999px; font-size: 12.5px; font-weight: 600; }
  .badge.ok { background: #123524; color: #3fb96f; border: 1px solid #1f5c3a; }
  .badge.bad { background: #3d1620; color: #f26d6d; border: 1px solid #6e2434; }
  .badge.warn { background: #3a2f12; color: #f5b84c; border: 1px solid #6b5518; }
  .legend { font-size: 13px; color: #8b94a7; }
  .legend .sw { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin: 0 5px 0 14px; }
  footer { margin-top: 36px; color: #8b94a7; font-size: 13px; line-height: 1.6; }
</style>
</head>
<body>
<main>
  <h1>TailKeeper</h1>
  <p class="sub">An autonomous agent operating a rules-based index of Solana's long tail — rebalancing itself on a fixed cycle, with every decision hash-anchored on Solana devnet and every number traceable to a CoinGecko response.</p>
  <p>${badge}</p>

  <div class="stats">
    <div class="stat"><div class="k">Portfolio NAV</div><div class="v">${usd(state.navUsd)}</div></div>
    <div class="stat"><div class="k">NAV change</div><div class="v">${pct(navChange)}</div></div>
    <div class="stat"><div class="k">SOL benchmark</div><div class="v">${benchChange === null ? "—" : pct(benchChange)}</div></div>
    <div class="stat"><div class="k">Cycles run</div><div class="v">${cycleRows.length}</div></div>
    <div class="stat"><div class="k">Total fills</div><div class="v">${state.totalFills}</div></div>
    <div class="stat"><div class="k">Total fees</div><div class="v">${usd(state.totalFeesUsd)}</div></div>
    <div class="stat"><div class="k">Universe size</div><div class="v">${latestUniverse ?? "—"}</div></div>
    <div class="stat"><div class="k">Cash</div><div class="v">${usd(state.cashUsd)}</div></div>
  </div>

  <h2>Index vs SOL benchmark</h2>
  <div class="card">
    ${chart(series)}
    <p class="legend"><span class="sw" style="background:#4da3ff"></span>TailKeeper NAV<span class="sw" style="background:#f5b84c"></span>$100k held in SOL (CoinGecko reference prices)</p>
  </div>

  <h2>Current holdings — ${state.positions.length} positions</h2>
  <p class="sub" style="margin-bottom:10px">The target basket is the top 25, equal-weighted. Holdings above 25 are residuals from earlier baskets: the 50%-of-NAV turnover cap scales every rebalance — exits included — so a departing name can take more than one cycle to fully leave.</p>
  <div class="card">
    <table>
      <thead><tr><th>Token</th><th class="num">Quantity</th><th class="num">Price</th><th class="num">Value</th><th class="num">Weight</th><th class="num">Score</th></tr></thead>
      <tbody>
${basketRows}
      </tbody>
    </table>
  </div>

  <h2>Cycles</h2>
  <div class="card">
    <table>
      <thead><tr><th>Cycle</th><th>Closed (UTC)</th><th class="num">Universe</th><th class="num">Fills</th><th class="num">Turnover</th><th class="num">Fees</th><th class="num">End NAV</th><th>Devnet anchor</th></tr></thead>
      <tbody>
${cycleTableRows}
      </tbody>
    </table>
  </div>

  <footer>
    <p>Agent wallet (Solana devnet): ${walletHtml}. Every cycle's journal hash, CoinGecko snapshot hash and portfolio state hash are anchored in a devnet Memo transaction — follow the links in the cycle table to verify them on the Solana Explorer.</p>
    <p>Reference portfolio: fills execute at CoinGecko reference prices under an explicit 25&nbsp;bps fee model; no real funds are traded. The reconciler (<code>npm run reconcile</code>) replays the full run from the committed snapshots and verifies every anchor on devnet.</p>
    <p>Market and onchain data: <a href="https://www.coingecko.com">CoinGecko</a> — data provided by the CoinGecko API. Anchors verifiable on the <a href="https://explorer.solana.com/?cluster=devnet">Solana Explorer (devnet)</a>.</p>
    <p class="muted">Generated ${esc(new Date().toISOString().replace("T", " ").replace(/\..*$/, " UTC"))} from the hash-chained journal (${records.length} records).</p>
  </footer>
</main>
</body>
</html>
`;

  fs.mkdirSync(DOCS_DIR, { recursive: true });
  fs.writeFileSync(path.join(DOCS_DIR, "index.html"), html, "utf8");
  fs.writeFileSync(path.join(DOCS_DIR, ".nojekyll"), "", "utf8");
  console.log(
    `dashboard written: ${path.relative(PROJECT_ROOT, path.join(DOCS_DIR, "index.html"))} (${cycleRows.length} cycles, ${state.positions.length} positions, reconcile ${status?.verdict ?? "not run"})`,
  );
}

main();
