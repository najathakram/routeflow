#!/usr/bin/env node
// Records who pushed a PR head, so builder ≠ reader is machine-checked (merge-desk.mjs, review-queue.mjs claim).
// usage: record-builder.mjs --session ID (--branch B --sha S | --pr N)
//        record-builder.mjs --pre-push <remote>        (git's pre-push hook; refs on stdin)
//        record-builder.mjs --wait --branch B --sha S --old O --remote R --session ID   (the detached waiter)
// Two callers:
//   - git's pre-push hook (.husky/pre-push) hands over its refs. It inherits CLAUDE_CODE_SESSION_ID from the
//     session that ran `git push`, whichever tool ran it (Bash, PowerShell, background), and spawns one DETACHED
//     waiter per pushed branch. The waiter polls the remote ref until it equals the pushed sha (verify may run
//     long first), then records; while the branch has no PR yet it keeps retrying a while (a PR opened from any
//     tool is then caught).
//   - the post-push Claude hook (.claude/hooks/ops-post-push.mjs) after a verified `git push` or `gh pr create`.
// It posts the `fleet/builder` status (description "sess=<id>") through mark.mjs --record-builder on the PR's
// CURRENT head, and only when:
//   - the branch has an open PR,
//   - the pushed sha is still the head (a newer push records itself),
//   - the head does not already carry this session (idempotent, so the two callers never conflict).
// A later push by another session (a fixer) records that session on its new head: the head's pusher is the
// builder the desk compares against. Exit 0 whenever there is nothing to record; it never blocks a push.
import { execFileSync, spawn as nodeSpawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { appendLog, builderFromStatuses, fleetDir, ghJson, ghRun, loadConfig } from "./lib.mjs";
import { mark } from "./mark.mjs";

const SESSION_RE = /^[\w-]{4,60}$/;
const SHA_RE = /^[0-9a-f]{40}$/;

/** { code, skipped }: skipped is why nothing was recorded, or null when the status was posted. */
function recordOnce(o, { gh, config, dir, log }) {
  const skip = (why) => (
    log.log(`record-builder: nothing recorded: ${why}`),
    { code: 0, skipped: why }
  );
  if (!SESSION_RE.test(o.session ?? "")) return skip("no usable --session (4-60 chars)");
  let pr = o.pr;
  let head;
  if (pr) {
    if (!/^\d+$/.test(pr)) return skip("--pr must be a number");
    const v = ghJson(gh, ["pr", "view", pr, "--repo", config.repo, "--json", "headRefOid,state"]);
    if (v.state !== "OPEN") return skip(`PR ${pr} is ${v.state}`);
    head = v.headRefOid;
  } else {
    if (!o.branch || !SHA_RE.test(o.sha ?? "")) return skip("needs --branch and --sha");
    const prs = ghJson(gh, [
      "pr",
      "list",
      "--repo",
      config.repo,
      "--head",
      o.branch,
      "--state",
      "open",
      "--json",
      "number,headRefOid",
    ]);
    if (!prs.length) return skip(`no open PR for ${o.branch} yet`);
    pr = String(prs[0].number);
    head = prs[0].headRefOid;
    if (head !== o.sha)
      return skip(`${o.sha.slice(0, 10)} is not the PR head ${head.slice(0, 10)}`);
  }
  const st = ghJson(gh, ["api", `repos/${config.repo}/commits/${head}/status?per_page=100`]);
  if (builderFromStatuses(st.statuses) === o.session)
    return skip(`#${pr} ${head.slice(0, 10)} already records this session`);
  const code = mark(
    { pr, sha: head, session: o.session, "record-builder": true },
    { gh, config, dir, log },
  );
  appendLog(path.join(dir, "builder-records.jsonl"), {
    pr: Number(pr),
    sha: head,
    session: o.session,
    code,
  });
  return { code, skipped: null };
}

export function recordBuilder(
  o,
  { gh = ghRun, config = loadConfig(), dir = fleetDir(), log = console } = {},
) {
  return recordOnce(o, { gh, config, dir, log }).code;
}

/** Git pre-push stdin ("<local ref> <local sha> <remote ref> <remote sha>" per line) to the branch heads pushed. */
export function prePushTargets(refs) {
  const out = [];
  for (const l of String(refs).split(/\r?\n/)) {
    const [, lsha, rref, rsha] = l.trim().split(/\s+/);
    if (!SHA_RE.test(lsha ?? "") || /^0+$/.test(lsha) || !rref?.startsWith("refs/heads/")) continue;
    out.push({ branch: rref.slice("refs/heads/".length), sha: lsha, old: rsha });
  }
  return out;
}

/**
 * From the pre-push hook: one detached waiter per pushed branch. Returns how many were started. hookMarker: the
 * file the hook's EXIT trap writes its exit status to; a stale one (an earlier push, same shell pid) is removed
 * first, so the waiters only ever read this push's status.
 */
export function fromPrePush({ refs, remote, session, hookMarker, spawn, log = console }) {
  if (hookMarker) fs.rmSync(hookMarker, { force: true });
  const targets = prePushTargets(refs);
  if (!targets.length) return 0;
  if (!SESSION_RE.test(session ?? "")) {
    log.error(
      "record-builder: CLAUDE_CODE_SESSION_ID is unset; builder not recorded for this push",
    );
    return 0;
  }
  for (const t of targets)
    spawn([
      "--wait",
      "--branch",
      t.branch,
      "--sha",
      t.sha,
      "--old",
      t.old,
      "--remote",
      remote,
      "--session",
      session,
      ...(hookMarker ? ["--hook-marker", hookMarker] : []),
    ]);
  return targets.length;
}

/** The pre-push hook's exit status from its marker: a number, or null while the hook still runs. */
export function readHookStatus(file) {
  if (!file) return null;
  try {
    const n = Number.parseInt(fs.readFileSync(file, "utf8").trim(), 10);
    return Number.isNaN(n) ? null : n;
  } catch {
    return null;
  }
}

/**
 * The detached waiter: poll the remote ref until it is the pushed sha, then record, retrying while the branch has
 * no open PR. Returns what happened (logged; the tests read it). lsRemote: the sha, null (no such ref), or
 * undefined (could not ask: keep waiting). While the hook runs (verify can be long) it waits up to waitMin;
 * once the hook has ended it stops at once on a refusal (non-zero), and gives a passed push landMin to land.
 */
export async function waitAndRecord(
  o,
  {
    gh,
    config,
    dir,
    log,
    lsRemote,
    sleep,
    now,
    hookStatus = () => readHookStatus(o.hookMarker),
    pollMs = 20_000,
    prPollMs = 60_000,
  },
) {
  const start = now();
  let passedAt = null;
  for (;;) {
    const at = lsRemote(o.remote, o.branch);
    if (at === o.sha) break;
    if (at && at !== o.old) return "ref moved to another sha";
    const hook = hookStatus();
    if (hook !== null && hook !== 0) return "pre-push refused the push";
    if (hook === 0) passedAt ??= now();
    if (passedAt !== null && now() - passedAt >= (o.landMin ?? 10) * 60_000)
      return "push never landed";
    if (now() - start >= o.waitMin * 60_000) return "push never landed";
    await sleep(pollMs);
  }
  const landed = now();
  for (;;) {
    const r = recordOnce(o, { gh, config, dir, log });
    if (!r.skipped) return r.code === 0 ? "recorded" : `mark exit ${r.code}`;
    if (!/no open PR/.test(r.skipped)) return r.skipped;
    if (now() - landed >= o.prWaitMin * 60_000) return "no open PR";
    await sleep(prPollMs);
  }
}

function lsRemoteGit(remote, branch) {
  try {
    const out = execFileSync("git", ["ls-remote", remote, `refs/heads/${branch}`], {
      encoding: "utf8",
      timeout: 60_000,
      windowsHide: true,
    });
    return out.split(/\s/)[0] || null;
  } catch {
    return undefined;
  }
}

function cliArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i].replace(/^--/, "");
    if (k === "wait") o.wait = true;
    else o[k] = argv[++i];
  }
  return o;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const o = cliArgs(process.argv.slice(2));
  const self = fileURLToPath(import.meta.url);
  try {
    if (o["pre-push"]) {
      fromPrePush({
        refs: fs.readFileSync(0, "utf8"),
        remote: o["pre-push"],
        session: process.env.CLAUDE_CODE_SESSION_ID,
        hookMarker: o["hook-marker"],
        spawn: (args) =>
          nodeSpawn(process.execPath, [self, ...args], {
            detached: true,
            stdio: "ignore",
            windowsHide: true,
          }).unref(),
      });
    } else if (o.wait) {
      const config = loadConfig();
      const dir = fleetDir();
      const why = await waitAndRecord(
        {
          ...o,
          hookMarker: o["hook-marker"],
          waitMin: config.builderRecordWaitMin ?? 120,
          landMin: config.builderRecordLandMin ?? 10,
          prWaitMin: config.builderRecordPrWaitMin ?? 30,
        },
        {
          gh: ghRun,
          config,
          dir,
          log: console,
          lsRemote: lsRemoteGit,
          sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
          now: () => Date.now(),
        },
      );
      appendLog(path.join(dir, "builder-records.jsonl"), {
        branch: o.branch,
        sha: o.sha,
        session: o.session,
        waiter: why,
      });
    } else {
      process.exitCode = recordBuilder(o);
    }
  } catch (e) {
    console.error(`record-builder: ${e.message}`);
    process.exitCode = o["pre-push"] ? 0 : 1;
  }
}
