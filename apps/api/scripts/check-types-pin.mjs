#!/usr/bin/env node
// W-1609 B2: the pin behind CI job `type-check-chunk-pin` (ci.yml, master push only). check-types (the ratchet) runs
// the api type check as K chunks; this runs it as ONE program too and fails unless both report the same
// diagnostics (count per position + code, scripts/lib/check-types-chunks.mjs pinDiff), file count and @ts-nocheck
// list. A difference prints one ::error annotation naming the commit. Report-only until master-green lists the job
// (a one-line follow-up after 7 days with no false red). CI only: the one-program run peaks near 12.7 GB.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HEAP_MB } from "./lib/check-types-ratchet-core.mjs";
import { chooseChunks, chunkHeapMb, pinDiff, runChunks } from "./lib/check-types-chunks.mjs";

const API_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG = path.join(API_DIR, "tsconfig.spec.json");
const WORKER = path.join(API_DIR, "scripts/lib/check-types-worker.mjs");
const TITLE = "type-check-chunk-pin";

if (process.env.CI !== "true") {
  console.error(
    `${TITLE}: CI only (one program peaks near 12.7 GB); it runs in ci.yml on a master push.`,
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
