// W-2168 (panel 2026-12-15-w2168-w2158, PR A3): live invoices billing a route-origin line above min(qty, route delivery
// rows). DRY RUN, writes nothing. Core: src/invoices/remainder-overbill-report.ts; wrapper: lib/dry-run-report.mjs.
import { runDryReport } from "./lib/dry-run-report.mjs";

process.exitCode = await runDryReport({
  tag: "report-w2168-remainder-invoices",
  help: "Per invoice: number, status, extra quantity and amount; pickupHandOver=true marks an order handed over at the counter (not a repair).",
  core: "invoices/remainder-overbill-report",
  entry: "findRemainderOverbills",
});
