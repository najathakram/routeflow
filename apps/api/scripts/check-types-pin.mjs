#!/usr/bin/env node
// W-1609 B2: the pin. check-types (the ratchet) runs the api type check as K chunks; this runs it as ONE program
// too and fails unless both report the same diagnostics (count per position + code, scripts/lib/check-types-chunks.mjs
// pinDiff), file count and @ts-nocheck list. A difference prints one ::error annotation naming the commit.
// Run by hand or on a self-hosted runner, never on a hosted one: the one-program run peaks near 12.7 GB, above
// the hosted runner's memory (lead ruling 12-03: no CI job for it until a runner can hold it).
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HEAP_MB } from "./lib/check-types-ratchet-core.mjs";
import { chooseChunks, chunkHeapMb, pinDiff, runChunks } from "./lib/check-types-chunks.mjs";

const API_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG = path.join(API_DIR, "tsconfig.spec.json");
const WORKER = path.join(API_DIR, "scripts/lib/check-types-worker.mjs");
const TITLE = "type-check-chunk-pin";

// The one program peaks near 12.7 GB, so a run is always deliberate: a CI job on a runner that holds it, or
// `--by-hand` on a machine with the RAM free (no hosted ci.yml job runs it: lead ruling 12-03).
if (process.env.CI !== "true" && !process.argv.includes("--by-hand")) {
  console.error(
    `${TITLE}: one program peaks near 12.7 GB; run it deliberately with --by-hand (or CI=true on a runner that holds it).`,
  );
  process.exit(2);
}
const { chunks, parallel } = chooseChunks(process.env);
if (chunks === 1) {
  console.error(`${TITLE}: CHECK_TYPES_CHUNKS=1 leaves nothing to pin.`);
  process.exit(2);
}
const sha = process.env.GITHUB_SHA || "this commit";
const check = (K, P) =>
  runChunks({
    worker: WORKER,
    config: CONFIG,
    chunks: K,
    parallel: P,
    heapMb: chunkHeapMb(HEAP_MB, K),
  });
const secs = (r) => `${Math.round(r.wallMs / 1000)} s, peak ${r.peakRssMb} MB`;

let chunked;
let one;
try {
  chunked = await check(chunks, parallel);
  one = await check(1, 1);
} catch (e) {
  console.log(`::error title=${TITLE}::${sha}: the type check did not finish: ${e.message}`);
  process.exit(1);
}
console.log(
  `${TITLE}: one program ${one.diagnostics.length} diagnostic(s) (${secs(one)}); ` +
    `${chunks} chunks at ${parallel}: ${chunked.diagnostics.length} (${secs(chunked)} per chunk)`,
);
const diff = pinDiff(one, chunked);
if (diff.ok) {
  console.log(`${TITLE}: the chunks equal one program on ${sha}.`);
  process.exit(0);
}
console.log(
  `::error title=${TITLE}::${sha}: the chunked api type check differs from one program in ` +
    `${diff.lines.length} place(s); first: ${diff.lines[0]}`,
);
for (const l of diff.lines.slice(0, 50)) console.log(`  ${l}`);
process.exit(1);
