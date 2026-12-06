#!/usr/bin/env node
// One read-only report for the cheap dispatcher, so the lead stops taking a turn per CI or hand-back ping.
//
//   node scripts/fleet/lead-digest.mjs [--train <train.list>] [--since <iso>]
//
// Per train PR: head, state, CI rollup, mergeStateStatus, verdicts at head vs need, carry-eligible (carry.mjs's check,
// no post). Ends with ESCALATE: only what needs the lead. Exit 0 unless gh is unreachable (exit 1).
// Need: tier 2 (tooling, trusted classifier) one read, any other tier two (read-rule.mjs marksNeeded upper bound).
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { checkCarry, newerFail } from "./carry.mjs";
import { ghRun, loadConfig } from "./lib.mjs";
import { multiVerdictComments, readsAt, readVerdictComments } from "./verdicts.mjs";

export { multiVerdictComments };

export function parseTrainList(text) {
  return String(text)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => {
      const [pr, tier, beta, ...rest] = l.split(/\s+/);
      const after = rest.map((t) => /^after=(\d+)$/.exec(t)).find(Boolean);
      return {
        pr: Number(pr),
        tier: Number(tier),
        beta: Number(beta),
        after: after ? Number(after[1]) : null,
      };
    });
}

/** Distinct reader names among the PASSes: the count gate-delta.jq calls v (not capped at two). */
export const readCount = (passes) => new Set(passes.map((p) => p.seat)).size;

export const needFor = (tier) => (Number(tier) === 2 ? 1 : 2);

/** Counts check runs (conclusion/status) and status contexts (state). Skipped and neutral count as pass. */
export function rollup(items = []) {
  const r = { pass: 0, fail: 0, pending: 0 };
  for (const c of items) {
    const s = String(c.conclusion || c.state || "").toUpperCase();
    if (["SUCCESS", "SKIPPED", "NEUTRAL"].includes(s)) r.pass++;
    else if (
      ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "STARTUP_FAILURE", "ACTION_REQUIRED"].includes(
        s,
      )
    )
      r.fail++;
    else r.pending++;
  }
  return r;
}

/** merged: [{ mergedAt }]. since: iso. today: since 00:00 UTC of `now`. */
export function landedCounts(merged, sinceIso, now = Date.now()) {
  const d = new Date(now);
  const midnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const since = Date.parse(sinceIso);
  const at = (m) => Date.parse(m.mergedAt);
  return {
    since: merged.filter((m) => at(m) >= since).length,
    today: merged.filter((m) => at(m) >= midnight).length,
  };
}

/** One PR's row. carryCheck({ pr, from }) -> { ok, why }; never posts. */
export function rowFor({ gh, repo, entry, carryCheck }) {
  const base = {
    pr: entry.pr,
    need: needFor(entry.tier),
    fails: 0,
    verdictsAtHead: 0,
    multi: [],
    from: null,
    carry: { ok: false, why: "" },
  };
  try {
    const v = JSON.parse(
      gh([
        "pr",
        "view",
        String(entry.pr),
        "--repo",
        repo,
        "--json",
        "state,headRefOid,mergeStateStatus,statusCheckRollup",
      ]),
    );
    const { verdicts, multi } = readVerdictComments(gh, repo, entry.pr);
    const head = v.headRefOid;
    const at = readsAt(verdicts, head);
    const row = {
      ...base,
      state: v.state,
      head,
      ci: rollup(v.statusCheckRollup),
      mergeState: v.mergeStateStatus,
      fails: at.fails.length,
      verdictsAtHead: readCount(at.passes),
      multi,
    };
    if (v.state === "OPEN" && row.verdictsAtHead < row.need && !row.fails) {
      const old = [...verdicts]
        .reverse()
        .find(
          (x) =>
            x.sha !== head &&
            readsAt(verdicts, x.sha).passes.length &&
            !readsAt(verdicts, x.sha).fails.length,
        );
      row.from = old ? old.sha : null;
      const nf = row.from ? newerFail(verdicts, row.from) : null;
      row.carry = nf
        ? {
            ok: false,
            why: `FAIL at ${nf.sha.slice(0, 10)} is newer than the PASS at ${row.from.slice(0, 10)}`,
          }
        : row.from
          ? carryCheck({ pr: entry.pr, from: row.from })
          : { ok: false, why: "no earlier PASS" };
    }
    return row;
  } catch (e) {
    return { ...base, state: "UNKNOWN", error: String(e.message).split("\n")[0] };
  }
}

/** Lines for the ESCALATE block: only what needs the lead. */
export function escalations(rows) {
  const out = [];
  for (const r of rows) {
    if (r.error) {
      out.push(`#${r.pr}: cannot decide (${r.error})`);
      continue;
    }
    if (r.state !== "OPEN") continue;
    if (r.multi?.length)
      out.push(
        `#${r.pr}: comment(s) ${r.multi.join(", ")} hold more than one VERDICT line (the gate reads only the first)`,
      );
    if (r.fails) out.push(`#${r.pr}: FAIL verdict at the head`);
    if (r.ci?.fail) out.push(`#${r.pr}: red CI (${r.ci.fail} failing)`);
    if (r.mergeState === "DIRTY") out.push(`#${r.pr}: merge conflict`);
    if (r.verdictsAtHead === 0 && r.from && !r.carry.ok && !r.fails)
      out.push(`#${r.pr}: needs a fresh read, no carry (${r.carry.why})`);
  }
  return out;
}

function main(argv) {
  const arg = (k) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : null);
  const trainFile = arg("--train");
  const now = Date.now();
  const d = new Date(now);
  const since =
    arg("--since") ??
    new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())).toISOString();
  const repo = loadConfig().repo;
  let merged;
  try {
    merged = JSON.parse(
      ghRun([
        "pr",
        "list",
        "--repo",
        repo,
        "--state",
        "merged",
        "--limit",
        "200",
        "--json",
        "number,mergedAt",
      ]),
    );
  } catch (e) {
    console.error(`lead-digest: gh unreachable: ${String(e.message).split("\n")[0]}`);
    return 1;
  }
  const entries = trainFile ? parseTrainList(fs.readFileSync(trainFile, "utf8")) : [];
  const carryCheck = ({ pr, from }) => checkCarry({ gh: ghRun, repo, pr, from });
  const rows = entries.map((entry) => rowFor({ gh: ghRun, repo, entry, carryCheck }));
  console.log(`lead-digest ${new Date(now).toISOString()}`);
  for (const r of rows) {
    if (r.error) {
      console.log(`#${r.pr} ERROR ${r.error}`);
      continue;
    }
    console.log(
      `#${r.pr} ${String(r.head).slice(0, 10)} ${r.state} ci ${r.ci.pass}p/${r.ci.fail}f/${r.ci.pending}w ${r.mergeState} reads ${r.verdictsAtHead}/${r.need} carry ${r.carry.ok ? "yes" : "no"}`,
    );
  }
  const l = landedCounts(merged, since, now);
  console.log(`landed since ${since}: ${l.since}; landed today (UTC): ${l.today}`);
  const esc = escalations(rows);
  console.log("ESCALATE");
  console.log(esc.length ? esc.map((e) => `- ${e}`).join("\n") : "- none");
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])
  process.exit(main(process.argv.slice(2)));
