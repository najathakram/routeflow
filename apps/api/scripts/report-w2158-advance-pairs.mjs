// W-2158 (panel 2026-12-15-w2168-w2158, PR B2): available advances paired with an open post-delivery invoice, by customer,
// amount and date. DRY RUN, writes nothing. Core: src/customers/advance-pairs-report.ts; wrapper: lib/dry-run-report.mjs.
import { runDryReport } from "./lib/dry-run-report.mjs";

process.exitCode = await runDryReport({
  tag: "report-w2158-advance-pairs",
  help: "Per (advance, invoice) pair: ids, amounts, the advance received date, the invoice created date and a confidence HIGH, MEDIUM or LOW from amount and date.",
  core: "customers/advance-pairs-report",
  entry: "findAdvanceInvoicePairs",
  summary: "summarizePairs",
});
