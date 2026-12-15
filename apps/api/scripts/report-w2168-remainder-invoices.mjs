// W-2168 (panel 2026-12-15-w2168-w2158, PR A3): live invoices billing a route-origin line above min(qty, route delivery
// rows). DRY RUN, writes nothing. Core: src/invoices/remainder-overbill-report.ts; wrapper: lib/dry-run-report.mjs.
import { runDryReport } from "./lib/dry-run-report.mjs";

process.exitCode = await runDryReport({
  tag: "report-w2168-remainder-invoices",
  help: "Per invoice: number, status, line status, extra quantity and extraAmountBeforeTax (the line's stored subtotal prorated, before tax); pickupHandOver=true marks an order handed over at the counter (not a repair).",
  core: "invoices/remainder-overbill-report",
  entry: "findRemainderOverbills",
  summary: "summarizeRemainders",
});
