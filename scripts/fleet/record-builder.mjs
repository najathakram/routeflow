#!/usr/bin/env node
// Records who pushed a PR head, so builder ≠ reader is machine-checked (merge-desk.mjs, review-queue.mjs claim).
// usage: record-builder.mjs --session ID (--branch B --sha S | --pr N)
// The post-push hook (.claude/hooks/ops-post-push.mjs) runs it DETACHED after every verified `git push` and every
// `gh pr create`, with the Claude session id of the session that ran the command. It posts the `fleet/builder`
// status (description "sess=<id>") through mark.mjs --record-builder on the PR's CURRENT head, and only when:
//   - the branch has an open PR (a first push before `gh pr create` records nothing; the create records it),
//   - the pushed sha is still the head (a newer push records itself),
//   - the head does not already carry this session (idempotent).
// A later push by another session (a fixer) records that session on its new head: the head's pusher is the
// builder the desk compares against. Exit 0 whenever there is nothing to record; it never blocks a push.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { appendLog, builderFromStatuses, fleetDir, ghJson, ghRun, loadConfig } from "./lib.mjs";
import { mark } from "./mark.mjs";

export function recordBuilder(
  o,
  { gh = ghRun, config = loadConfig(), dir = fleetDir(), log = console } = {},
) {
  const skip = (why) => (log.log(`record-builder: nothing recorded: ${why}`), 0);
  if (!/^[\w-]{4,60}$/.test(o.session ?? "")) return skip("no usable --session (4-60 chars)");
  let pr = o.pr;
  let head;
  if (pr) {
    if (!/^\d+$/.test(pr)) return skip("--pr must be a number");
    const v = ghJson(gh, ["pr", "view", pr, "--repo", config.repo, "--json", "headRefOid,state"]);
    if (v.state !== "OPEN") return skip(`PR ${pr} is ${v.state}`);
    head = v.headRefOid;
  } else {
    if (!o.branch || !/^[0-9a-f]{40}$/.test(o.sha ?? "")) return skip("needs --branch and --sha");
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
  return code;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const o = {};
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 2) o[argv[i].replace(/^--/, "")] = argv[i + 1];
  try {
    process.exitCode = recordBuilder(o);
  } catch (e) {
    console.error(`record-builder: ${e.message}`);
    process.exitCode = 1;
  }
}
