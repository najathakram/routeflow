// Planted-PR tests for merge-desk.mjs and mark.mjs. gh, clock and the fleet dir are fakes; no network.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ignoredByCi, marksNeeded, run } from "./merge-desk.mjs";
import { mark } from "./mark.mjs";
import { loadConfig, recordBuilder } from "./lib.mjs";

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const config = { ...loadConfig(), productPaused: false };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "desk-"));
const desc = (r, s) => `${r} | opus | sess=${s}`;
const green = (id, name) => ({ id, name, status: "completed", conclusion: "success" });

/** A fake gh over one planted PR. The first `pr view` sees `head`; later ones see `headAfter`. */
function world(o = {}) {
  const w = {
    n: 9000,
    head: SHA,
    headAfter: undefined,
    files: ["scripts/x.mjs"],
    draft: false,
    runs: [green(1, "Verify"), green(2, "Parity")],
    statuses: [
      { context: "review/pass-1", state: "success", description: desc("R-1", "rev-aaa1") },
      { context: "review/pass-2", state: "success", description: desc("R-2", "rev-bbb2") },
    ],
    message: "chore: x\n\nBookkeeping-Follow-Up: pending",
    ...o,
  };
  w.calls = [];
  let views = 0;
  w.gh = (args) => {
    const a = args.join(" ");
    w.calls.push(a);
    if (args[0] === "pr" && args[1] === "list") return JSON.stringify([{ number: w.n }]);
    if (args[0] === "pr" && args[1] === "view") {
      views++;
      return JSON.stringify({
        headRefOid: views > 1 && w.headAfter ? w.headAfter : w.head,
        isDraft: w.draft,
        body: "",
        files: w.files.map((p) => ({ path: p })),
        changedFiles: w.changedFiles ?? w.files.length,
        mergeable: "MERGEABLE",
        state: "OPEN",
        baseRefName: "master",
      });
    }
    if (/check-runs/.test(a))
      return JSON.stringify({ total_count: w.runs.length, check_runs: w.runs });
    if (/\/status$/.test(a)) return JSON.stringify({ statuses: w.statuses });
    if (/repos\/[^/]+\/[^/]+\/commits\/[0-9a-f]+$/.test(a))
      return JSON.stringify({ commit: { message: w.message } });
    if (args[0] === "pr" && args[1] === "merge") return "";
    throw new Error(`unexpected gh ${a}`);
  };
  return w;
}
async function desk(w, extra = {}, tier = 1, argv = ["--apply"]) {
  const dir = tmp();
  recordBuilder(dir, w.n, "builder-sess-1");
  const lines = [];
  const code = await run(argv, {
    gh: w.gh,
    config: { ...config, ...extra },
    dir,
    tierOf: async () => ({ tier, reason: "test" }),
    log: { log: (s) => lines.push(s) },
    now: () => new Date("2026-11-30T00:00:00Z"),
  });
  assert.equal(code, 0);
  const log = fs.existsSync(path.join(dir, "desk.log"))
    ? fs.readFileSync(path.join(dir, "desk.log"), "utf8")
    : "";
  return { lines: lines.join("\n"), merged: w.calls.some((c) => c.startsWith("pr merge")), log };
}

test("PLANTED all green: merged with --squash --match-head-commit and logged", async () => {
  const w = world();
  const r = await desk(w);
  assert.ok(r.merged, r.lines);
  assert.ok(
    w.calls.includes(`pr merge 9000 --repo ${config.repo} --squash --match-head-commit ${SHA}`),
  );
  assert.match(r.log, /"decision":"merged"/);
});
test("PLANTED pending check: refused", async () => {
  const w = world();
  w.runs[0] = { id: 1, name: "Verify", status: "in_progress", conclusion: null };
  const r = await desk(w);
  assert.ok(!r.merged);
  assert.match(r.lines, /REFUSED checks-complete: pending: Verify/);
  assert.match(r.log, /"decision":"refused"/);
});
test("PLANTED pending commit status (non-review): refused", async () => {
  const w = world();
  w.statuses.push({ context: "ci/other", state: "pending" });
  assert.ok(!(await desk(w)).merged);
});
test("PLANTED failed check: refused", async () => {
  const w = world();
  w.runs[1].conclusion = "failure";
  const r = await desk(w);
  assert.ok(!r.merged);
  assert.match(r.lines, /REFUSED checks-green: failed: Parity=failure/);
});
test("PLANTED a rerun that went green supersedes the old failure", async () => {
  const w = world();
  w.runs.unshift({ id: 0, name: "Verify", status: "completed", conclusion: "failure" });
  assert.ok((await desk(w)).merged);
});
test("PLANTED missing required check on a code PR: refused", async () => {
  const w = world({ runs: [green(1, "Verify")] });
  assert.match((await desk(w)).lines, /REFUSED required-checks-present: missing: Parity/);
});
test("PLANTED zero check runs on a just-pushed code PR: refused", async () => {
  assert.ok(!(await desk(world({ runs: [] }))).merged);
});
test("PLANTED docs-only PR needs no CI check but still one mark", async () => {
  const w = world({ files: [".claude/lessons/LESSONS.md"], runs: [], message: "docs: x" });
  w.statuses.pop();
  assert.ok((await desk(w, {}, 2)).merged);
  const none = world({ files: ["docs/x.md"], runs: [], statuses: [] });
  assert.ok(!(await desk(none, {}, 2)).merged);
});
test("PLANTED requiredAlways applies to docs-only PRs too", async () => {
  const w = world({ files: ["docs/x.md"], runs: [] });
  assert.match(
    (await desk(w, { requiredAlways: ["light-check"] }, 2)).lines,
    /missing: light-check/,
  );
});
test("PLANTED requiredWhenPresent check absent (PR opened before lane 2 merged): merged", async () => {
  const w = world();
  assert.deepEqual(config.requiredWhenPresent, [
    "pr-form",
    "secrets-scan",
    "light-check",
    "tool-tests",
  ]);
  assert.ok((await desk(w)).merged);
});
test("PLANTED requiredWhenPresent checks present and green: merged", async () => {
  const w = world();
  w.runs.push(
    green(3, "pr-form"),
    green(4, "secrets-scan"),
    green(5, "light-check"),
    green(6, "tool-tests"),
  );
  assert.ok((await desk(w)).merged);
});
for (const name of ["pr-form", "secrets-scan", "light-check", "tool-tests"]) {
  test(`PLANTED ${name} present and not green (pending, failed, skipped): refused`, async () => {
    for (const [status, conclusion] of [
      ["in_progress", null],
      ["completed", "failure"],
      ["completed", "skipped"],
    ]) {
      const w = world();
      w.runs.push({ id: 9, name, status, conclusion });
      const r = await desk(w, { skipOkChecks: [...config.skipOkChecks, name] });
      assert.ok(!r.merged, `${name} ${status} ${conclusion}`);
    }
  });
}
test("PLANTED check runs beyond the first page: refused", async () => {
  const w = world();
  const gh = w.gh;
  w.gh = (args) => {
    const out = gh(args);
    return /check-runs/.test(args.join(" "))
      ? JSON.stringify({ ...JSON.parse(out), total_count: 140 })
      : out;
  };
  assert.ok(!(await desk(w)).merged);
});
test("PLANTED one mark on a risk path (tier 1): refused", async () => {
  const w = world();
  w.statuses.pop();
  const r = await desk(w);
  assert.ok(!r.merged);
  assert.match(r.lines, /REFUSED marks-on-this-sha: need 2 \(tier 1/);
});
test("PLANTED one mark on a tier-2 code PR while the classifier is untrusted: refused", async () => {
  const w = world();
  w.statuses.pop();
  assert.ok(!(await desk(w, {}, 2)).merged);
  const w2 = world();
  w2.statuses.pop();
  assert.ok((await desk(w2, { trustedClassifier: true }, 2)).merged);
});
test("PLANTED a failure mark does not count", async () => {
  const w = world();
  w.statuses[1].state = "failure";
  assert.ok(!(await desk(w)).merged);
});
test("PLANTED two passes by one reviewer, or one session: refused", async () => {
  const w = world();
  w.statuses[1].description = desc("R-1", "rev-ccc3");
  assert.ok(!(await desk(w)).merged);
  const w2 = world();
  w2.statuses[1].description = desc("R-2", "rev-aaa1");
  assert.match((await desk(w2)).lines, /same session/);
});
test("PLANTED a mark from the builder session: refused", async () => {
  const w = world();
  w.statuses[0].description = desc("R-1", "builder-sess-1");
  assert.match((await desk(w)).lines, /builder session/);
});
test("PLANTED prisma path with every gate green: refused, no check calls made", async () => {
  const w = world({ files: ["apps/api/prisma/migrations/x/migration.sql"] });
  const r = await desk(w);
  assert.ok(!r.merged);
  assert.match(r.lines, /REFUSED no-database-paths/);
  assert.ok(!w.calls.some((c) => c.includes("check-runs")));
});
test("PLANTED head moved between evaluation and merge: refused", async () => {
  const w = world({ headAfter: OTHER });
  const r = await desk(w);
  assert.ok(!r.merged);
  assert.match(r.lines, /head moved/);
});
test("PLANTED never-merge PR (#4467, #4408, #4307) all green: refused", async () => {
  for (const n of [4467, 4408, 4307]) {
    const r = await desk(world({ n }));
    assert.ok(!r.merged);
    assert.match(r.lines, /REFUSED not-never-merge/);
  }
});
test("PLANTED product PR while productPaused: refused; infra PR still merges", async () => {
  const r = await desk(world({ files: ["apps/web/x.ts"] }), { productPaused: true });
  assert.ok(!r.merged);
  assert.match(r.lines, /REFUSED product-not-paused/);
  assert.ok(
    !(await desk(world({ files: ["packages/pricing/x.ts"] }), { productPaused: true })).merged,
  );
  assert.ok((await desk(world(), { productPaused: true })).merged);
});
test("PLANTED draft: refused", async () => {
  assert.match((await desk(world({ draft: true }))).lines, /REFUSED not-draft/);
});
test("PLANTED truncated file list (over 100 files): refused", async () => {
  assert.match((await desk(world({ changedFiles: 140 }))).lines, /REFUSED file-list-complete/);
});
test("PLANTED code PR without the trailer: refused", async () => {
  assert.match((await desk(world({ message: "chore: x" }))).lines, /REFUSED bookkeeping-trailer/);
});
test("PLANTED classifier throws: treated as tier 1 (two marks needed)", async () => {
  const w = world();
  w.statuses.pop();
  const dir = tmp();
  recordBuilder(dir, w.n, "builder-sess-1");
  const lines = [];
  await run(["--apply"], {
    gh: w.gh,
    config,
    dir,
    tierOf: async () => {
      throw new Error("boom");
    },
    log: { log: (s) => lines.push(s) },
  });
  assert.ok(!w.calls.some((c) => c.startsWith("pr merge")));
});
test("PLANTED gh error on one PR: refused and logged, desk does not crash", async () => {
  const w = world();
  const gh = w.gh;
  w.gh = (args) => {
    if (/check-runs/.test(args.join(" "))) throw new Error("HTTP 502");
    return gh(args);
  };
  const r = await desk(w);
  assert.ok(!r.merged);
  assert.match(r.log, /HTTP 502/);
});
test("dry run never merges and logs would-merge", async () => {
  const w = world();
  const r = await desk(w, {}, 1, []);
  assert.ok(!r.merged);
  assert.match(r.lines, /would merge/);
});
test("a second desk is refused by the lock", async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "desk.lock"), JSON.stringify({ pid: 1, at: Date.now() }));
  const w = world();
  const lines = [];
  await run(["--apply"], {
    gh: w.gh,
    config,
    dir,
    tierOf: async () => ({ tier: 1 }),
    log: { log: (s) => lines.push(s) },
  });
  assert.match(lines[0], /another desk/);
  assert.equal(w.calls.length, 0);
});
test("ci ignore globs mirror ci.yml paths-ignore; marksNeeded", () => {
  assert.ok(ignoredByCi("apps/web/README.md", config.ciIgnore));
  assert.ok(ignoredByCi(".claude/hooks/stop.mjs", config.ciIgnore));
  assert.ok(!ignoredByCi("scripts/fleet/x.mjs", config.ciIgnore));
  const c = { ...config, trustedClassifier: true };
  assert.equal(marksNeeded({ tier: 2, isCode: true, files: ["apps/mobile/a.ts"], config: c }), 2);
  assert.equal(marksNeeded({ tier: 2, isCode: true, files: ["scripts/a.mjs"], config: c }), 1);
  assert.equal(marksNeeded({ tier: 1, isCode: false, files: ["docs/a.md"], config: c }), 2);
});

// mark.mjs
function markWorld(body = "") {
  const calls = [];
  const gh = (args) => {
    calls.push(args.join(" "));
    if (args[0] === "pr") return JSON.stringify({ headRefOid: SHA, body, state: "OPEN" });
    return "";
  };
  return { calls, gh };
}
const base = {
  pr: "9000",
  sha: SHA,
  pass: "1",
  state: "success",
  reviewer: "R-5",
  model: "opus",
  session: "rev-sess-9",
};
function tryMark(o, w, dir) {
  const errs = [];
  const code = mark(o, { gh: w.gh, config, dir, log: { log() {}, error: (s) => errs.push(s) } });
  return { code, errs: errs.join("\n") };
}
test("mark posts review/pass-N on the reviewed head sha with reviewer, model, session", () => {
  const dir = tmp();
  recordBuilder(dir, 9000, "builder-sess-1");
  const w = markWorld();
  assert.equal(tryMark(base, w, dir).code, 0);
  const post = w.calls.find((c) => c.includes("statuses"));
  assert.ok(post.includes(`statuses/${SHA}`) && post.includes("context=review/pass-1"));
  assert.ok(post.includes("description=R-5 | opus | sess=rev-sess-9"));
});
test("mark refuses: reviewer == builder (registry or PR body)", () => {
  const dir = tmp();
  recordBuilder(dir, 9000, "rev-sess-9");
  assert.match(tryMark(base, markWorld(), dir).errs, /equals the builder/);
  assert.equal(tryMark(base, markWorld("Builder-Session: rev-sess-9"), tmp()).code, 2);
});
test("mark refuses: a sha that is not the PR's current head, or no sha", () => {
  const dir = tmp();
  recordBuilder(dir, 9000, "builder-sess-1");
  const w = markWorld();
  assert.match(tryMark({ ...base, sha: OTHER }, w, dir).errs, /not the current head/);
  assert.equal(tryMark({ ...base, sha: undefined }, w, dir).code, 2);
  assert.ok(!w.calls.some((c) => c.includes("statuses")));
});
test("mark refuses: no builder session recorded anywhere", () => {
  assert.match(tryMark(base, markWorld(), tmp()).errs, /no builder session/);
});
test("mark --dry-run posts nothing", () => {
  const dir = tmp();
  recordBuilder(dir, 9000, "builder-sess-1");
  const w = markWorld();
  assert.equal(tryMark({ ...base, "dry-run": true }, w, dir).code, 0);
  assert.ok(!w.calls.some((c) => c.includes("statuses")));
});
