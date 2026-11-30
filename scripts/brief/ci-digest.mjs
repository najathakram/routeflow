#!/usr/bin/env node
// T8: a failed CI run cut to 2 KB, so no model reads a raw log.
//   node scripts/brief/ci-digest.mjs --run <run id> [--out <file>]   (reads `gh run view <id> --log-failed`)
//   node scripts/brief/ci-digest.mjs --file <log> [--out <file>]
// Prints the digest: the failing test names and first error lines, deduplicated, without timestamps or colour.
// Exit 0 with a digest, 2 on a usage error, 3 when the log cannot be read.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { digestFailedLog } from "./lib.mjs";

export function main(argv, { run = defaultRun, log = console.log, err = console.error } = {}) {
  const arg = (n) => {
    const i = argv.indexOf(n);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const runId = arg("--run");
  const file = arg("--file");
  if (!!runId === !!file || (runId && !/^\d+$/.test(runId))) {
    err("usage: ci-digest.mjs --run <numeric run id> | --file <log> [--out <file>]");
    return 2;
  }
  let text;
  try {
    text = runId ? run(runId) : readFileSync(file, "utf8");
  } catch (e) {
    err(`ci-digest: cannot read the log (${String(e.message ?? e).split("\n")[0]})`);
    return 3;
  }
  const d = digestFailedLog(text);
  const header = runId ? `run ${runId}\n` : "";
  const out = arg("--out");
  if (out) writeFileSync(out, header + d.text);
  else log((header + d.text).trimEnd());
  return 0;
}

function defaultRun(id) {
  return execFileSync("gh", ["run", "view", id, "--log-failed"], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
