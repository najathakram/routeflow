#!/usr/bin/env node
/**
 * Open-PR overlap: which open PRs touch any of the given files (fleet tooling; owner rule 8 before moving code).
 *
 *   node scripts/fleet/open-pr-overlap.mjs <file...>
 *
 * Prints `#<n>\t<title>\tdraft|ready\t<shared files>` per overlapping PR. Exit 0 none, 1 overlap, 2 usage, 3 gh failure.
 * Reuses read-rule.mjs listFiles + prPaths (paginated REST, so past 100 files, and the old path of a rename too),
 * lib.mjs ghRun, and new-clones.mjs norm. A path outside the repo (absolute, drive letter or MSYS form) is made
 * repo-relative first, and one that is not inside the repo exits 2 rather than reading as "no overlap".
 * gh and the repo roots are injectable (main's second argument) so tests never touch the network or git.
 */
import { execFileSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { norm } from "../ci/new-clones.mjs";
import { normPath } from "../lib/wt-root.mjs";
import { ghRun, loadConfig } from "./lib.mjs";
import { listFiles, prPaths } from "./read-rule.mjs";

/** The checkout roots a caller may name a file under: this tree and the main checkout. */
export function defaultRoots() {
  const git = (a) => execFileSync("git", a, { encoding: "utf8" }).trim();
  const top = git(["rev-parse", "--show-toplevel"]);
  const roots = [top];
  try {
    roots.push(path.dirname(path.resolve(top, git(["rev-parse", "--git-common-dir"]))));
  } catch {
    /* the tree root is enough */
  }
  return roots;
}

/** Repo-relative form of one argument, or null when it is absolute and under none of the roots. */
export function relativize(arg, roots) {
  const n = norm(arg);
  if (!/^(?:[A-Za-z]:)?\//.test(n)) return n;
  const abs = normPath(n);
  for (const r of roots) {
    const root = normPath(r);
    if (abs.toLowerCase().startsWith(`${root.toLowerCase()}/`)) return abs.slice(root.length + 1);
  }
  return null;
}

/** prs: [{ number, title, isDraft, paths }]. */
export function findOverlap(prs, files) {
  const want = new Set(files.map(norm));
  const hits = [];
  for (const pr of prs) {
    const shared = pr.paths.map(norm).filter((f) => want.has(f));
    if (shared.length)
      hits.push({
        number: pr.number,
        title: pr.title,
        isDraft: !!pr.isDraft,
        shared: [...new Set(shared)],
      });
  }
  return hits;
}

export function main(argv, deps = {}) {
  if (!argv.length)
    return { code: 2, stdout: [], stderr: ["usage: open-pr-overlap.mjs <file...>"] };
  const gh = deps.gh ?? ghRun;
  let files;
  try {
    const roots = deps.roots ?? defaultRoots();
    files = argv.map((a) => ({ a, rel: relativize(a, roots) }));
  } catch (e) {
    return { code: 3, stdout: [], stderr: [`error: ${e.message}`] };
  }
  const outside = files.filter((f) => f.rel === null);
  if (outside.length) {
    return {
      code: 2,
      stdout: [],
      stderr: [
        `not inside this repo, so no overlap can be read: ${outside.map((f) => f.a).join(", ")}`,
      ],
    };
  }
  let prs;
  try {
    const repo = deps.repo ?? loadConfig().repo;
    const list = JSON.parse(
      gh(["pr", "list", "--state", "open", "--limit", "500", "--json", "number,title,isDraft"]),
    );
    prs = list.map((p) => ({ ...p, paths: prPaths(listFiles(gh, repo, p.number)) }));
  } catch (e) {
    return { code: 3, stdout: [], stderr: [`error: ${e.message}`] };
  }
  const hits = findOverlap(
    prs,
    files.map((f) => f.rel),
  );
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
