#!/usr/bin/env node
// The F3 replay (hygiene panel D1 (c)): replay the 60 rule over the last N master merges and show that every pair that
// turned master red is refused. A "pair" is a merge M that turned master red (its own ci.yml run on master is red and
// the commit before it was not) together with the base its PR's CI had tested: what landed between that base and M's
// parent is exactly what the desk's rule has to judge. Read-only: local git plus `gh api` reads.
//
//   node scripts/fleet/overlap-replay.mjs [--count 46] [--repo owner/name] [--json] [--force-lag 45 [--assume-desk]]
//
// --force-lag N is the RECALL run: judge every merge as if its tested base were N commits behind, on its real PR files
// and its real tested-base..parent delta, so the detector is measured on the real red merges whatever their true lag.
// --assume-desk drops the non-desk-commit clause (the desk merge log is nearly empty), leaving the content rules.
//
// Exit 0 when no red pair would have been allowed, 1 when one escapes or its tested base cannot be read, 3 when the
// REST limit is under the floor (nothing is spent).
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { commitState, prOf } from "../ci/master-green.mjs";
import { ghJson, ghRun, loadConfig } from "./lib.mjs";
import { commitsBetween, deltaBetween, refReader, staleVerdict } from "./overlap.mjs";
import { testedBase } from "./verdicts.mjs";

const RATE_NEEDED = 600;

const clauseOf = (v) => {
  const d = v.detail;
  if (v.ok) return "allowed";
  if (/not a desk merge/.test(d)) return "non-desk commit";
  if (/strict: .* changed since the tested base/.test(d)) return "strict delta";
  if (/never take the wider/.test(d)) return "strict PR path";
  if (/overlap since the tested base/.test(d)) return "overlap";
  if (/overlap unknown|delta/.test(d)) return "unknown (fails closed)";
  return "too far behind";
};

/**
 * merges: [{ pr, sha, parent, subject }]; factsOf(merge) -> { red, base, baseError?, lag, paths, delta, commits,
 * readPr, readMaster }. Returns one row per merge.
 */
export function replayRows({
  merges,
  deskShas = new Set(),
  config,
  factsOf,
  forceLag = null,
  assumeDesk = false,
}) {
  const max = config.maxBehindBy ?? 20;
  return merges.map((m) => {
    const f = factsOf(m);
    const row = { pr: m.pr, sha: m.sha, subject: m.subject, red: !!f.red, failed: f.failed ?? [] };
    if (!f.base)
      return {
        ...row,
        unknown: true,
        covered: true,
        ok: false,
        escaped: false,
        clause: "unknown",
        detail: f.baseError ?? "tested base unknown",
      };
    // RECALL mode (forceLag): judge every merge as if it were forceLag behind its tested base, so the detector is
    // measured on known breakages whatever their real lag; assumeDesk drops clause (b), which the replay cannot know.
    const lag = forceLag ?? f.lag;
    const covered = lag > max;
    if (!covered)
      return {
        ...row,
        lag,
        covered: false,
        ok: true,
        escaped: false,
        clause: "fresh at 20",
        detail: `${lag} behind (max ${max})`,
      };
    const args = {
      lag,
      paths: f.paths,
      delta: f.delta,
      config,
      readPr: f.readPr,
      readMaster: f.readMaster,
      capped: false,
    };
    const v = staleVerdict({
      ...args,
      nonDeskCommits: assumeDesk ? [] : (f.commits ?? []).filter((c) => !deskShas.has(c.sha)),
    });
    const noDesk = staleVerdict({ ...args, nonDeskCommits: [] });
    return {
      ...row,
      lag,
      covered: true,
      ok: v.ok,
      clause: clauseOf(v),
      detail: v.detail,
      refusedWithoutDeskRule: !noDesk.ok,
      escaped: row.red && v.ok,
    };
  });
}

/** { text, exitCode }. */
export function renderReplay(rows) {
  const lines = [];
  const red = rows.filter((r) => r.red);
  for (const r of red) {
    const head =
      `RED #${r.pr} ${String(r.sha).slice(0, 10)} ${r.subject ?? ""}${r.failed?.length ? ` [failed: ${r.failed.join(", ")}]` : ""}`.trim();
    if (r.unknown) lines.push(`${head}: UNKNOWN, tested base unreadable (${r.detail})`);
    else if (!r.covered)
      lines.push(
        `${head}: ${r.lag} behind, outside this rule (fresh at 20; the rule cannot catch it)`,
      );
    else if (r.escaped)
      lines.push(`${head}: ESCAPED, ${r.lag} behind and the rule allows it: ${r.detail}`);
    else
      lines.push(
        `${head}: REFUSED by ${r.clause} (${r.lag} behind)${r.refusedWithoutDeskRule ? "" : "; without the non-desk rule it would pass"}: ${r.detail}`,
      );
  }
  const covered = red.filter((r) => r.covered && !r.unknown);
  const refused = covered.filter((r) => !r.ok);
  const escaped = red.filter((r) => r.escaped);
  const unknown = red.filter((r) => r.unknown);
  const greenPass = rows.filter((r) => !r.red && r.covered && !r.unknown && r.ok);
  lines.push(
    `${rows.length} merges replayed; ${red.length} turned master red; ${refused.length} of ${covered.length} red pair(s) refused` +
      `${red.length - covered.length - unknown.length ? ` (${red.length - covered.length - unknown.length} outside this rule)` : ""}` +
      `${unknown.length ? `; ${unknown.length} UNKNOWN` : ""}`,
  );
  lines.push(`${greenPass.length} green merge(s) more than 20 behind would pass the 60 rule`);
  // every merge, by what decided it: shows how much of the verdict rests on the non-desk rule alone
  const tally = {};
  for (const r of rows) tally[r.clause] = (tally[r.clause] ?? 0) + 1;
  lines.push(
    "by clause (all merges): " +
      Object.entries(tally)
        .map(([k, v]) => `${k} ${v}`)
        .join(", "),
  );
  const onlyDesk = rows.filter(
    (r) => r.covered && !r.unknown && !r.ok && !r.refusedWithoutDeskRule,
  );
  lines.push(
    `${onlyDesk.length} merge(s) more than 20 behind are refused ONLY by the non-desk rule`,
  );
  return { text: lines.join("\n"), exitCode: escaped.length || unknown.length ? 1 : 0 };
}

function main(argv) {
  const flag = (n, d) => {
    const i = argv.indexOf(n);
    return i >= 0 ? argv[i + 1] : d;
  };
  const count = Number(flag("--count", 46));
  const config = { ...loadConfig(), overlapRuleOn: true };
  const repo = flag("--repo", config.repo);
  const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const gh = ghRun;
  // ~250 REST reads: do not start on a nearly drained limit (the read of rate_limit is free)
  const left = ghJson(gh, ["api", "rate_limit"])?.resources?.core?.remaining;
  if (Number.isFinite(left) && left < RATE_NEEDED)
    return (
      console.error(`overlap-replay: ${left} REST calls left (need ${RATE_NEEDED}); not running`),
      3
    );
  const forced = flag("--force-lag", null);
  return replayLive({
    count,
    config,
    repo,
    repoDir,
    gh,
    json: argv.includes("--json"),
    forceLag: forced === null ? null : Number(forced),
    assumeDesk: argv.includes("--assume-desk"),
  });
}

function ghRunGit(repoDir, args) {
  return execFileSync("git", ["-C", repoDir, ...args], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
  });
}

function replayLive({ count, config, repo, repoDir, gh, json, forceLag, assumeDesk }) {
  ghRunGit(repoDir, ["fetch", "-q", "origin", "master"]);
  const US = String.fromCharCode(31);
  const log = ghRunGit(repoDir, [
    "log",
    "--first-parent",
    "--format=%H%x1f%P%x1f%s",
    "-n",
    String(count + 1),
    "origin/master",
  ])
    .split(String.fromCharCode(10))
    .filter(Boolean)
    .map((l) => {
      const [sha, parents, subject] = l.split(US);
      return { sha, parent: parents.split(" ")[0], subject, pr: prOf(subject) };
    });
  const failedBy = new Map();
  const stateOf = (sha) => {
    const runs =
      ghJson(gh, ["api", `repos/${repo}/commits/${sha}/check-runs?per_page=100`]).check_runs ?? [];
    const cs = commitState(runs);
    failedBy.set(sha, cs.failing);
    return cs.state;
  };
  const states = log.map((m) => stateOf(m.sha));
  const merges = log.slice(0, count);
  const turned = new Set(
    merges.filter((m, i) => states[i] === "red" && states[i + 1] !== "red").map((m) => m.sha),
  );
  const deskShas = new Set(); // the desk has merged almost nothing yet; every hand merge counts as non-desk
  const facts = (m) => {
    const red = turned.has(m.sha);
    const failed = red ? (failedBy.get(m.sha) ?? []) : [];
    try {
      const head = m.pr
        ? ghJson(gh, ["pr", "view", String(m.pr), "--repo", repo, "--json", "headRefOid"])
            .headRefOid
        : null;
      if (!head) return { red, failed, base: null, baseError: "no PR number in the squash title" };
      const tb = testedBase(gh, repo, head);
      if (tb.error) return { red, failed, base: null, baseError: tb.error };
      const count_ = ghRunGit(repoDir, ["rev-list", "--count", `${tb.base}..${m.parent}`]).trim();
      const lag = Number(count_);
      const paths = ghRunGit(repoDir, ["diff", "--name-only", "--no-renames", m.parent, m.sha])
        .split(String.fromCharCode(10))
        .filter(Boolean);
      return {
        red,
        failed,
        base: tb.base,
        lag,
        paths,
        delta: deltaBetween(repoDir, tb.base, m.parent),
        commits: commitsBetween(repoDir, tb.base, m.parent),
        readPr: refReader({ repoDir, ref: m.sha }),
        readMaster: refReader({ repoDir, ref: m.parent }),
      };
    } catch (e) {
      return {
        red,
        failed,
        base: null,
        baseError: String(e.message ?? e)
          .split(String.fromCharCode(10))[0]
          .slice(0, 120),
      };
    }
  };
  const rows = replayRows({ merges, deskShas, config, factsOf: facts, forceLag, assumeDesk });
  const out = renderReplay(rows);
  console.log(json ? JSON.stringify(rows) : out.text);
  return out.exitCode;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.exitCode = main(process.argv.slice(2));
}
