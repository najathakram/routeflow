#!/usr/bin/env node
// L5a proof: the monitor's GitHub reader against GitHub's own answers, read-only.
//   node tools/ops-monitor/bin/prove-github-truth.mjs [--open 10] [--merged 10] [--json]
// 1. Runs the collector's GRAPHQL_QUERY through `gh api graphql` and parses it with parsePrTruth.
// 2. Asks `gh pr list --json number,state,headRefOid,mergeable,statusCheckRollup,mergeCommit` for the
//    newest open and merged PRs and compares field by field (compareTruth).
// 3. For each merged PR, checks "live" against `gh api repos/<repo>/commits/<merge sha>/status`.
// Exit 0 only when every compared PR matches.
import { execFileSync } from "node:child_process";
import { GRAPHQL_QUERY } from "../lib/collector.mjs";
import { GITHUB_REPO } from "../lib/config.mjs";
import { compareTruth, liveOf, parsePrTruth } from "../lib/github-truth.mjs";

const arg = (name, dflt) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? Number(process.argv[i + 1]) : dflt;
};
const gh = (args) =>
  JSON.parse(execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }));
const FIELDS = "number,state,headRefOid,mergeable,statusCheckRollup,mergeCommit";

const ours = parsePrTruth(gh(["api", "graphql", "-f", `query=${GRAPHQL_QUERY}`]));
const list = (state, n) =>
  gh([
    "pr",
    "list",
    "--repo",
    GITHUB_REPO,
    "--state",
    state,
    "--limit",
    String(n),
    "--json",
    FIELDS,
  ]);
const ghRows = [...list("open", arg("--open", 10)), ...list("merged", arg("--merged", 10))];
const r = compareTruth(ours, ghRows);

for (const g of ghRows.filter((x) => x.state === "MERGED" && x.mergeCommit?.oid)) {
  const st = gh(["api", `repos/${GITHUB_REPO}/commits/${g.mergeCommit.oid}/status`]);
  const theirs = liveOf(st.statuses ?? []).live;
  const o = ours.get(g.number);
  if (o && o.live !== theirs) {
    r.mismatches.push({ number: g.number, field: "live", ours: o.live, github: theirs });
    // compareTruth counted it as matched on the other fields; take it back.
    if (!r.mismatches.some((m) => m.number === g.number && m.field !== "live")) r.matched -= 1;
  }
}

if (process.argv.includes("--json")) {
  process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
} else {
  for (const g of ghRows) {
    const o = ours.get(g.number);
    const bad = r.mismatches.filter((m) => m.number === g.number);
    const facts = o
      ? `${o.state} head ${String(o.headSha).slice(0, 9)}${o.mergeSha ? ` merge ${o.mergeSha.slice(0, 9)} live ${o.live}` : ` mergeable ${o.mergeable} checks ${o.checks}`}`
      : "missing";
    process.stdout.write(
      `${bad.length ? "MISMATCH" : "match   "} #${g.number} ${facts}${bad.length ? `  ${JSON.stringify(bad)}` : ""}\n`,
    );
  }
  process.stdout.write(`\n${r.matched} of ${r.compared} match\n`);
}
process.exit(r.matched === r.compared ? 0 : 1);
