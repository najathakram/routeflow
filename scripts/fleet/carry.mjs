#!/usr/bin/env node
// Scripted carry (lead, method 3): a PR head moved with the reviewed code untouched (master merged in, a bookkeeping
// trailer commit), so each PASS at the old head is repeated at the new head. Dry run by default; --post posts.
//
//   node scripts/fleet/carry.mjs <PR> --from <full sha that was passed> [--post]
//
// Eligible only when ALL hold (else the failing check is printed and the exit is 1):
//   - the PR head differs from --from, and `git diff <from> <head> -- <the PR's own files>` is empty;
//   - the head commit message has the trailer "Bookkeeping-Follow-Up: pending";
//   - there are PASS verdicts at --from, no FAIL at --from, and no verdict already at the head.
// The gate reads only the FIRST line of a comment, so ONE comment is posted per carried verdict, never two in one.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ghRun, loadConfig } from "./lib.mjs";
import { listFiles, prPaths } from "./read-rule.mjs";
import { readsAt, readVerdictComments } from "./verdicts.mjs";

export const TRAILER = /^Bookkeeping-Follow-Up:\s*pending\s*$/im;

/**
 * The FAIL verdicts that are still standing: for every seat that ever posted on the PR, its LATEST verdict by
 * comment time (any sha; list order breaks ties and stands in when there is no time). A seat that FAILed and later
 * PASSed is fine; any seat whose latest is a FAIL refuses a carry.
 */
export function standingFails(verdicts) {
  const t = (v) => Date.parse(v.at) || 0;
  const latest = new Map();
  verdicts.forEach((v, i) => {
    const cur = latest.get(v.seat);
    if (!cur || t(v) > t(cur.v) || (t(v) === t(cur.v) && i > cur.i)) latest.set(v.seat, { v, i });
  });
  return [...latest.values()].map((x) => x.v).filter((v) => v.verdict === "FAIL");
}

/** Pure rules. Returns { ok, why, passes }. verdicts: parsed comments for the PR, oldest first. */
export function evaluateCarry({ from, head, verdicts, diffEmpty, message }) {
  const no = (why) => ({ ok: false, why, passes: [] });
  if (!from || !head) return no("head or --from sha missing");
  if (head === from) return no("head equals --from: nothing moved, nothing to carry");
  if (verdicts.some((v) => v.sha === head)) return no("a verdict already at the head");
  const at = readsAt(verdicts, from);
  if (at.fails.length)
    return no(`FAIL at ${from.slice(0, 10)} by ${at.fails.map((v) => v.seat).join(", ")}`);
  if (!at.passes.length) return no(`no PASS verdict at ${from.slice(0, 10)}`);
  const nf = standingFails(verdicts)[0];
  if (nf) return no(`seat ${nf.seat} has a standing FAIL at ${nf.sha.slice(0, 10)}`);
  if (!diffEmpty) return no("diff of the PR's own files between --from and head is not empty");
  if (!TRAILER.test(String(message ?? "")))
    return no("head commit has no Bookkeeping-Follow-Up: pending trailer");
  return { ok: true, why: "", passes: at.passes };
}

/** One comment body per carried verdict (the gate parses the first line only). */
export const carryBodies = ({ pr, passes, head, from }) =>
  passes.map((p) =>
    [
      `VERDICT ${p.reviewer} · ${p.seat} · #${pr} at ${head} · PASS`,
      "CI pending at this head",
      `Carry (lead, method 3) from ${from.slice(0, 10)}: ${head.slice(0, 10)} moved but \`git diff ${from.slice(0, 10)} ${head.slice(0, 10)}\` over the PR's own files is empty, so the reviewed code is unchanged. HEAD carries Bookkeeping-Follow-Up: pending.`,
    ].join("\n"),
  );

export const realGit = (args) =>
  execFileSync("git", args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });

/** `git diff --quiet`: exit 0 clean, exit 1 differs (runner throws with status 1), anything else is an error. */
export function quietDiffClean(git, from, head, files) {
  try {
    git(["diff", "--quiet", "--no-ext-diff", "--no-textconv", from, head, "--", ...files]);
    return true;
  } catch (e) {
    if (e && e.status === 1) return false;
    throw e;
  }
}

/** Gathers the facts through gh and git (both injectable) and applies evaluateCarry. Never posts. */
export function checkCarry({ gh, git = realGit, repo, pr, from }) {
  let head;
  try {
    head = String(gh(["api", `repos/${repo}/pulls/${pr}`, "--jq", ".head.sha"])).trim();
  } catch (e) {
    return { ok: false, why: `cannot read the PR head: ${e.message}`, passes: [] };
  }
  const { verdicts } = readVerdictComments(gh, repo, pr);
  // Cheap rules first, so no git runs for a PR the verdicts already rule out.
  const early = evaluateCarry({
    from,
    head,
    verdicts,
    diffEmpty: true,
    message: "Bookkeeping-Follow-Up: pending",
  });
  if (!early.ok) return { ...early, head };
  let diffEmpty = false;
  let message = "";
  try {
    for (const ref of [`pull/${pr}/head`, from, "master"]) {
      try {
        git(["fetch", "-q", "origin", ref]);
      } catch {
        /* from may already be local; the diff below fails closed if not */
      }
    }
    // Own files: the PR files at the head AND the files changed up to `from` (so a partial revert of reviewed code is
    // caught). Either list empty fails closed.
    const mb = String(git(["merge-base", "origin/master", from])).trim();
    const atFrom = String(git(["diff", "--name-only", mb, from]))
      .split(/\r?\n/)
      .filter(Boolean);
    const files = [...new Set([...prPaths(listFiles(gh, repo, pr)), ...atFrom])];
    diffEmpty = atFrom.length > 0 && files.length > 0 && quietDiffClean(git, from, head, files);
    message = String(git(["log", "-1", "--format=%B", head]));
  } catch (e) {
    return {
      ok: false,
      why: `git could not compare ${from.slice(0, 10)} and ${head.slice(0, 10)}: ${e.message}`,
      passes: [],
      head,
    };
  }
  return { ...evaluateCarry({ from, head, verdicts, diffEmpty, message }), head };
}

/** checkCarry, then (with post) one gh comment per verdict. Returns { ok, why, bodies, posted }. */
export function runCarry({ gh, git, repo, pr, from, post = false }) {
  const r = checkCarry({ gh, git, repo, pr, from });
  if (!r.ok) return { ...r, bodies: [], posted: 0 };
  const bodies = carryBodies({ pr, passes: r.passes, head: r.head, from });
  let posted = 0;
  if (post) {
    for (const body of bodies) {
      gh(["api", "-X", "POST", `repos/${repo}/issues/${pr}/comments`, "-f", `body=${body}`]);
      posted++;
    }
  }
  return { ...r, bodies, posted };
}

function main(argv) {
  const pr = Number(argv[0]);
  const from = argv[argv.indexOf("--from") + 1];
  if (!pr || argv.indexOf("--from") < 0 || !/^[0-9a-f]{40}$/.test(from ?? "")) {
    console.error("usage: carry.mjs <PR> --from <full 40-char sha> [--post]");
    return 2;
  }
  const post = argv.includes("--post");
  const r = runCarry({ gh: ghRun, repo: loadConfig().repo, pr, from, post });
  if (!r.ok) {
    console.error(`carry #${pr}: not eligible: ${r.why}`);
    return 1;
  }
  console.log(r.bodies.join("\n\n---\n\n"));
  console.error(
    post
      ? `carry #${pr}: posted ${r.posted} comment(s)`
      : `carry #${pr}: dry run, nothing posted (use --post)`,
  );
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])
  process.exit(main(process.argv.slice(2)));
