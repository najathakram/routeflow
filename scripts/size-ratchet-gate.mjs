#!/usr/bin/env node
// Pre-push size-ratchet gate (#2865). Runs ONLY apps/api/src/common/size-ratchet.spec.ts — the same
// spec, through the same jest.repo-truth.config.js, that CI's Verify runs inside `test:repo-truth` —
// in a few seconds instead of the whole repo-truth lane.
//
// .husky/pre-push runs it BEFORE the SKIP_VERIFY hatch and the verified-tree fast path, so a push
// that skips `npm run verify` still cannot carry a file over its ratchet into a public CI window
// (#2865 spent one on exactly that: NewOrderScreen.tsx at 2637 lines against a cap of 2585).
//
// No arguments and no environment switch, by design: there is no way to skip or narrow it. A red
// here means "extract the slice you added into its own module", never "raise the baseline".
// One exemption, decided from git itself (lead 2026-12-01): .husky/pre-push pipes git's pre-push stdin here, and a
// push whose EVERY ref changes only docs paths (scripts/lib/docs-only.mjs, the SKIP_VERIFY audit's own test) changes
// nothing the ratchet measures, so it passes without jest and a fresh tree with no install can push bookkeeping.
// Empty stdin, a deletion-only push or an uncomputable diff is never docs-only: jest runs as before.
// It always checks the tree it lives in (this file's ../); scripts/size-ratchet-gate.self-test.mjs
// relies on that to run a verbatim copy against a planted tree.
//
// Exit: jest's status (0 = every tracked file within baseline + headroom); 1 if the spec is missing
// or jest cannot start. jest is spawned with node directly (no npx, no shell), so it behaves the
// same from Git Bash on Windows as on the Mac.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDocsOnlyPush } from "./lib/docs-only.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const API = path.join(ROOT, "apps", "api");
const isDirectory = (p) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};
const SPEC = path.join(API, "src", "common", "size-ratchet.spec.ts");

if (!existsSync(SPEC)) {
  console.error(`size-ratchet gate: ${path.relative(ROOT, SPEC)} is missing — refusing the push.`);
  process.exit(1);
}

let refs = "";
try {
  refs = process.stdin.isTTY ? "" : readFileSync(0, "utf8");
} catch {
  refs = ""; // no readable stdin (EBADF/EAGAIN): unknown, so jest runs
}
if (isDocsOnlyPush(refs, ROOT)) {
  console.log(
    "size-ratchet gate: docs-only push (every pushed ref changes only docs paths), nothing to measure.",
  );
  process.exit(0);
}

// W-1959: a tree with no node_modules directory at its root is refused with ONE line naming the fix; never a stack,
// never a silent pass. This tests only that ROOT/node_modules EXISTS: an empty one passes, and jest then resolves by
// walking up as before (deliberate: the planted self-test fixtures rely on it). After the docs-only exemption.
if (!isDirectory(path.join(ROOT, "node_modules"))) {
  console.error(
    `size-ratchet gate: this tree has no install (node_modules missing); run \`node scripts/tree-install.mjs --tree ${ROOT}\` and push again.`,
  );
  process.exit(1);
}

let jestBin;
try {
  jestBin = createRequire(path.join(API, "package.json")).resolve("jest/bin/jest");
} catch (e) {
  console.error(
    `size-ratchet gate: cannot resolve jest from apps/api (${e instanceof Error ? e.message : e}). ` +
      `Run \`node scripts/tree-install.mjs --tree ${ROOT}\` and push again.`,
  );
  process.exit(1);
}

console.log("size-ratchet gate: apps/api size-ratchet.spec.ts (repo-truth lane)");
const r = spawnSync(
  process.execPath,
  [jestBin, "-c", "jest.repo-truth.config.js", "--ci", "size-ratchet\\.spec\\.ts$"],
  { cwd: API, stdio: "inherit" },
);
if (r.error) console.error(`size-ratchet gate: could not start jest: ${r.error.message}`);
process.exit(r.status ?? 1);
