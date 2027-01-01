// W-1999: sold lines whose cost no record settles, for a person to look at. DRY RUN, writes nothing.
// Core: src/common/lines-before-pack-report.ts; wrapper: lib/dry-run-report.mjs.
import { runDryReport } from "./lib/dry-run-report.mjs";

process.exitCode = await runDryReport({
  tag: "report-w1999-lines-before-pack",
  help: "Per line: ids, invoice number, qty, pack, why it is listed, the amount, the cost the reports charge and the cost the other way.",
  core: "common/lines-before-pack-report",
  entry: "findLinesBeforePack",
  summary: "summarizeLinesBeforePack",
});
