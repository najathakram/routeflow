#!/usr/bin/env node
/**
 * Open-PR overlap: which open PRs touch any of the given files (fleet tooling; owner rule 8 before moving code).
 *
 *   node scripts/fleet/open-pr-overlap.mjs <file...>
 *
 * Prints `#<n>\t<title>\t<draft|ready>\t<shared files>` per overlapping PR. Exit 0 none, 1 overlap, 2 usage, 3 gh failure.
 * No existing helper lists open PRs by file (scripts/fleet/overlap.mjs compares a PR against the master delta, not
 * against other PRs), so this is the one place. gh is injectable (main's second argument) for tests.
 */
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const norm = (p) => p.split("\\").join("/").replace(/^\.\//, "");

export function findOverlap(prs, files) {
  const want = new Set(files.map(norm));
  const hits = [];
  for (const pr of prs) {
    const shared = (pr.files ?? []).map((f) => norm(f.path)).filter((f) => want.has(f));
    if (shared.length)
      hits.push({ number: pr.number, title: pr.title, isDraft: !!pr.isDraft, shared });
  }
  return hits;
}

export function main(argv, deps = {}) {
  if (!argv.length)
    return { code: 2, stdout: [], stderr: ["usage: open-pr-overlap.mjs <file...>"] };
  const gh = deps.gh ?? ((a) => execFileSync("gh", a, { encoding: "utf8", maxBuffer: 128 << 20 }));
  let prs;
  try {
    prs = JSON.parse(
      gh([
        "pr",
        "list",
        "--state",
        "open",
        "--limit",
        "500",
        "--json",
        "number,title,isDraft,files",
      ]),
    );
  } catch (e) {
    return { code: 3, stdout: [], stderr: [`error: ${e.message}`] };
  }
  const hits = findOverlap(prs, argv);
  const stdout = hits.map(
    (h) => `#${h.number}\t${h.title}\t${h.isDraft ? "draft" : "ready"}\t${h.shared.join(",")}`,
  );
  return { code: hits.length ? 1 : 0, stdout, stderr: [] };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const r = main(process.argv.slice(2));
  for (const l of r.stdout) console.log(l);
  for (const l of r.stderr) console.error(l);
  process.exitCode = r.code;
}
