// run-self-tests.mjs: run every *.self-test.mjs under the given directories, one node process each
// (infra-l2, 2026-11-29). Used by the `tool-tests` job. No npm install: a tool self-test that needs a
// package is a defect in that tool, and failing here is how it gets found.
//   node scripts/ci/run-self-tests.mjs tools scripts/fleet

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SKIP = new Set(["node_modules", ".git", "dist"]);

export function findSelfTests(dirs, fsImpl = fs) {
  const out = [];
  const visit = (d) => {
    let entries;
    try {
      entries = fsImpl.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (!SKIP.has(e.name)) visit(path.join(d, e.name));
      } else if (e.name.endsWith(".self-test.mjs")) out.push(path.join(d, e.name));
    }
  };
  dirs.forEach(visit);
  return out.sort();
}

export function runSelfTests(
  dirs,
  { fsImpl = fs, spawn = spawnSync, log = console, timeoutMs = 120000 } = {},
) {
  const files = findSelfTests(dirs, fsImpl);
  const failed = [];
  for (const f of files) {
    const r = spawn(process.execPath, [f], { encoding: "utf8", timeout: timeoutMs });
    if (r.status !== 0) {
      failed.push(f);
      log.error(
        `::error title=tool-tests::${f} exited ${r.status}\n${(r.stdout || "").slice(-1500)}${(r.stderr || "").slice(-1500)}`,
      );
    }
  }
  log.log(`run-self-tests: ${files.length} file(s), ${failed.length} failed`);
  return failed.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.exit(runSelfTests(process.argv.slice(2)));
}
