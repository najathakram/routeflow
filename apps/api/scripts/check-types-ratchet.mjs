#!/usr/bin/env node
// B806: `npm run check-types -w @routeflow/api`. Type-checks src AND specs (see
// scripts/lib/check-types-ratchet-core.mjs for why and for the rules). The heap is set HERE, for
// every caller (verify, CI, turbo): src + specs peaks near 3 GB and OOMs at Node's default heap.
// W-1609 B2: the check runs as K chunks, P at a time (scripts/lib/check-types-chunks.mjs; K=8, P=2 by default,
// CHECK_TYPES_CHUNKS=1 = one program). scripts/check-types-pin.mjs proves the chunks equal one program (run by hand).
//
//   node scripts/check-types-ratchet.mjs                  check (exit 0 = pass)
//   node scripts/check-types-ratchet.mjs --lower-baseline  lower the spec baseline to what is left
//   node scripts/check-types-ratchet.mjs --init-baseline   write the first baseline (refused if one exists)
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { enterApiTypecheckGate, waitBeforeSlot } from "../../../scripts/lib/api-typecheck-gate.mjs";
import { spawnAsync, withHeavySlot } from "../../../scripts/lib/heavy-slot.mjs";
import {
  HEAP_MB,
  classifyWorkerExit,
  countByFile,
  describeFailure,
  evaluate,
  lowerBaseline,
} from "./lib/check-types-ratchet-core.mjs";
import { chooseChunks, chunkHeapMb, runChunks } from "./lib/check-types-chunks.mjs";
import { needsHeavySlot, runInOwnSlot } from "./lib/check-types-slot.mjs";

const API_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG = path.join(API_DIR, "tsconfig.spec.json");
const WORKER = path.join(API_DIR, "scripts/lib/check-types-worker.mjs");
const BASELINE = path.join(API_DIR, "check-types.spec-baseline.json");
const mode = process.argv[2] ?? "check";
if (!["check", "--lower-baseline", "--init-baseline"].includes(mode)) {
  console.error(
    `check-types (api): unknown argument "${mode}" (expected --lower-baseline or --init-baseline).`,
  );
  process.exit(2);
}

// Queue behind the machine-wide heavy slot (a 12 GB heap peaks outside it otherwise). Not in CI, not with RF_HEAVY_SLOT=off, and not
// when a holder (the pre-push verify) already exports RF_HEAVY_SLOT_TOKEN: then this process just runs. Otherwise re-run this same
// script inside the slot; the child inherits the token, so it takes the plain path below.
// Another check's lock and the RAM floor are waited for BEFORE the slot is taken, holding nothing (Mac 12-02: a RAM wait inside
// the slot starved 7 jobs; W-2633: three of four slots held checks that only waited for the lock).
if (needsHeavySlot(process.env)) {
  const code = await runInOwnSlot({
    waitBeforeSlot,
    withSlot: withHeavySlot,
    runChild: async (childEnv) => {
      const r = await spawnAsync(
        process.execPath,
        [fileURLToPath(import.meta.url), ...process.argv.slice(2)],
        { env: { ...process.env, ...childEnv } },
      );
      return r.status ?? 1;
    },
  });
  process.exit(code);
}

// One API type check per machine and a free-RAM floor, inside a heavy slot or not (a verify holding a slot skips the
// slot above, so two verifies ran two ~12 GB workers at once on 2026-11-30). Waits; past its max wait it fails, never skips.
const gate = await enterApiTypecheckGate();
if (!gate.ok) {
  console.error(gate.reason);
  process.exit(gate.code);
}

const { chunks, parallel } = chooseChunks(process.env);
const heapMb = chunkHeapMb(HEAP_MB, chunks);
// runChunks rejects on the first failed chunk (exit, timeout, no or bad output) and has killed the others.
const run = await runChunks({ worker: WORKER, config: CONFIG, chunks, parallel, heapMb }).catch(
  (e) => e,
);
gate.release();
if (run instanceof Error) {
  const oom = run.exit && classifyWorkerExit(run.exit);
  console.error(`check-types (api): FAILED: ${oom ? oom.message : run.message}.`);
  const stderr = run.exit?.stderr?.trim();
  if (stderr)
    console.error(
      stderr
        .split("\n")
        .slice(oom ? -12 : -20)
        .join("\n"),
    );
  process.exit(1);
}
const { files, diagnostics, nocheck, wallMs, peakRssMb } = run;
const baseline = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, "utf8")) : null;

console.log(
  `check-types (api, src + specs): ${files} files, ${diagnostics.length} diagnostic(s) · ` +
    `${chunks} chunk(s), ${parallel} at a time · wall ${(wallMs / 1000).toFixed(1)}s · ` +
    `peak RSS ${peakRssMb} MB per chunk (heap cap ${heapMb} MB)`,
);

const writeBaseline = (obj) => writeFileSync(BASELINE, JSON.stringify(obj, null, 2) + "\n");

if (mode === "--init-baseline") {
  if (baseline) {
    console.error(
      "check-types (api): a baseline already exists; it can only be lowered (--lower-baseline).",
    );
    process.exit(1);
  }
  const counts = countByFile(diagnostics);
  const source = [...counts.keys()].filter((f) => !/\.spec\.ts$/.test(f));
  if (source.length) {
    console.error(`check-types (api): refusing to baseline SOURCE errors: ${source.join(", ")}`);
    process.exit(1);
  }
  writeBaseline(Object.fromEntries([...counts].sort(([a], [b]) => a.localeCompare(b))));
  console.log(
    `check-types (api): wrote the first baseline, ${diagnostics.length} error(s) in ${counts.size} spec file(s).`,
  );
  process.exit(0);
}

const result = evaluate(diagnostics, baseline ?? {}, nocheck);

if (mode === "--lower-baseline") {
  const blocking = result.failures.filter((f) => f.kind !== "stale-baseline");
  if (blocking.length) {
    console.error("check-types (api): not lowering: fix these first.");
    for (const f of blocking) console.error(`  - ${describeFailure(f)}`);
    process.exit(1);
  }
  writeBaseline(lowerBaseline(baseline ?? {}, result.counts));
  console.log("check-types (api): baseline lowered to what is left.");
  process.exit(0);
}

if (result.ok) {
  const allowed = Object.values(baseline ?? {}).reduce((a, b) => a + b, 0);
  console.log(
    `check-types (api): ok. 0 source errors; spec errors ${result.total} (baseline allows ${allowed}).`,
  );
  process.exit(0);
}

console.error(`check-types (api): FAILED, ${result.failures.length} problem(s):`);
for (const f of result.failures) console.error(`  - ${describeFailure(f)}`);
const flagged = new Set(
  result.failures
    .filter((f) => f.kind === "source-error" || f.kind === "spec-regression")
    .map((f) => f.file),
);
const shown = diagnostics.filter((d) => flagged.has(d.file ?? "<no file>")).slice(0, 60);
if (shown.length) {
  console.error("\nThe errors in those files:");
  for (const d of shown)
    console.error(
      `  ${d.file ?? "<no file>"}(${d.line}): TS${d.code}: ${d.message.split("\n")[0]}`,
    );
}
process.exit(1);
