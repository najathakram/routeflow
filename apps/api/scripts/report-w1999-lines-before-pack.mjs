// W-1999: sold lines from before their product's pack answer, for a person to look at: the profit reports keep their box
// count. DRY RUN, writes nothing. Core: src/common/lines-before-pack-report.ts; wrapper: lib/dry-run-report.mjs.
import { runDryReport } from "./lib/dry-run-report.mjs";

process.exitCode = await runDryReport({
  tag: "report-w1999-lines-before-pack",
  help: "Per line: ids, invoice number, qty, amount, the pack answer, the cost the reports charge and the cost if the qty was boxes at a piece cost.",
  core: "common/lines-before-pack-report",
  entry: "findLinesBeforePack",
  summary: "summarizeLinesBeforePack",
});
