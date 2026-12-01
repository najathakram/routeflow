// record-builder.mjs: the post-push hook's builder record. Fake gh, no network.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fromPrePush, prePushTargets, recordBuilder, waitAndRecord } from "./record-builder.mjs";
import { loadConfig } from "./lib.mjs";

const SHA = "c".repeat(40);
const NEW = "d".repeat(40);
const config = loadConfig();

function fakeGh({ prs = [{ number: 77, headRefOid: SHA }], builder = null, state = "OPEN" } = {}) {
  const calls = [];
  const gh = (args) => {
    const a = args.join(" ");
    calls.push(a);
    if (args[0] === "pr" && args[1] === "list") return JSON.stringify(prs);
    if (args[0] === "pr" && args[1] === "view")
      return JSON.stringify({ headRefOid: prs[0]?.headRefOid ?? SHA, state });
    if (/commits\/[0-9a-f]{40}\/status/.test(a))
      return JSON.stringify({
        statuses: builder ? [{ context: "fleet/builder", description: `sess=${builder}` }] : [],
      });
    if (/statuses\/[0-9a-f]{40}$/.test(args[1] ?? "")) return "{}";
    throw new Error(`unexpected gh ${a}`);
  };
  return { gh, calls, posted: () => calls.filter((c) => c.includes("context=fleet/builder")) };
}
const rec = (o, f) => {
  const out = [];
  const code = recordBuilder(o, {
    gh: f.gh,
    config,
    dir: fs.mkdtempSync(path.join(os.tmpdir(), "rb-")),
    log: { log: (s) => out.push(s), error: (s) => out.push(s) },
  });
  return { code, out: out.join("\n") };
};

test("a push to a branch with an open PR records the pushing session on the pushed head", () => {
  const f = fakeGh();
  const r = rec({ branch: "infra/x", sha: SHA, session: "sess-builder-1" }, f);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(f.posted().length, 1);
  assert.match(f.posted()[0], new RegExp(`statuses/${SHA} .*description=sess=sess-builder-1`));
});

test("gh pr create (--pr N) records on the PR's current head", () => {
  const f = fakeGh();
  assert.equal(rec({ pr: "77", session: "sess-builder-1" }, f).code, 0);
  assert.equal(f.posted().length, 1);
});

test("nothing to record: no open PR yet, an older sha, the same session already recorded, a bad session", () => {
  for (const [o, f, why] of [
    [{ branch: "infra/x", sha: SHA, session: "sess-1234" }, fakeGh({ prs: [] }), /no open PR/],
    [{ branch: "infra/x", sha: NEW, session: "sess-1234" }, fakeGh(), /not the PR head/],
    [
      { branch: "infra/x", sha: SHA, session: "sess-1234" },
      fakeGh({ builder: "sess-1234" }),
      /already/,
    ],
    [{ branch: "infra/x", sha: SHA, session: "x" }, fakeGh(), /session/],
  ]) {
    const r = rec(o, f);
    assert.equal(f.posted().length, 0, r.out);
    assert.match(r.out, why);
  }
});

test("a later push by another session (a fixer) records that session on the new head", () => {
  const f = fakeGh({ builder: "sess-builder-1" });
  assert.equal(rec({ branch: "infra/x", sha: SHA, session: "sess-fixer-22" }, f).code, 0);
  assert.match(f.posted()[0], /sess=sess-fixer-22/);
});

// ── Gap 1 (plan-w1504 on #4754): record from git's pre-push hook, so background and PowerShell pushes count ──
const OLD = "e".repeat(40);
const ZERO = "0".repeat(40);

test("PLANTED prePushTargets: one target per pushed branch head; deletes and tags are skipped", () => {
  const refs = [
    `refs/heads/infra/x ${SHA} refs/heads/infra/x ${OLD}`,
    `refs/heads/gone ${ZERO} refs/heads/gone ${OLD}`,
    `refs/tags/v1 ${NEW} refs/tags/v1 ${ZERO}`,
    `HEAD ${NEW} refs/heads/infra/y ${ZERO}`,
    ``,
  ].join("\n");
  assert.deepEqual(prePushTargets(refs), [
    { branch: "infra/x", sha: SHA, old: OLD },
    { branch: "infra/y", sha: NEW, old: ZERO },
  ]);
});

test("PLANTED fromPrePush spawns one detached waiter per branch with the session; no session spawns none and says so", () => {
  const spawned = [];
  const out = [];
  const log = { log: (s) => out.push(s), error: (s) => out.push(s) };
  const refs = `refs/heads/infra/x ${SHA} refs/heads/infra/x ${OLD}\n`;
  const n = fromPrePush({
    refs,
    remote: "origin",
    session: "sess-builder-1",
    spawn: (args) => spawned.push(args),
    log,
  });
  assert.equal(n, 1);
  const a = spawned[0].join(" ");
  for (const want of ["--wait", "--branch infra/x", `--sha ${SHA}`, `--old ${OLD}`])
    assert.ok(a.includes(want), a);
  assert.ok(a.includes("--remote origin") && a.includes("--session sess-builder-1"), a);
  assert.equal(
    fromPrePush({ refs, remote: "origin", session: "", spawn: (x) => spawned.push(x), log }),
    0,
  );
  assert.equal(spawned.length, 1);
  assert.match(out.join("\n"), /CLAUDE_CODE_SESSION_ID is unset; builder not recorded/);
});

/** A waiter world: the remote ref answers in order (last one repeats); the clock moves 1 min per sleep. */
function waiter({ remote, prsAfter = 0, builder = null, hook = () => null }) {
  let t = 0;
  let polls = 0;
  let prPolls = 0;
  const f = fakeGh({ builder });
  const gh = (args) => {
    if (args[0] === "pr" && args[1] === "list" && prPolls++ < prsAfter) return "[]";
    return f.gh(args);
  };
  const deps = {
    gh,
    config,
    dir: fs.mkdtempSync(path.join(os.tmpdir(), "rbw-")),
    log: { log: () => {}, error: () => {} },
    lsRemote: () => remote[Math.min(polls++, remote.length - 1)],
    sleep: async () => {
      t += 60_000;
    },
    now: () => t,
    hookStatus: () => hook(t),
  };
  const o = {
    branch: "infra/x",
    sha: SHA,
    old: OLD,
    session: "sess-builder-1",
    waitMin: 10,
    prWaitMin: 5,
    landMin: 3,
  };
  return { f, deps, o, polls: () => polls };
}

test("PLANTED waitAndRecord records once the remote ref reaches the pushed sha (verify may run long first)", async () => {
  const w = waiter({ remote: [OLD, OLD, OLD, SHA] });
  const r = await waitAndRecord(w.o, w.deps);
  assert.equal(r, "recorded");
  assert.equal(w.f.posted().length, 1);
  assert.equal(w.polls(), 4);
});

test("PLANTED waitAndRecord gives up when the push never lands or another push moves the ref", async () => {
  const never = waiter({ remote: [OLD] });
  assert.equal(await waitAndRecord(never.o, never.deps), "push never landed");
  const moved = waiter({ remote: [OLD, NEW] });
  assert.equal(await waitAndRecord(moved.o, moved.deps), "ref moved to another sha");
  assert.equal(never.f.posted().length + moved.f.posted().length, 0);
});

test("PLANTED waitAndRecord retries while the branch has no PR yet (a PowerShell gh pr create is not hooked)", async () => {
  const w = waiter({ remote: [SHA], prsAfter: 2 });
  assert.equal(await waitAndRecord(w.o, w.deps), "recorded");
  assert.equal(w.f.posted().length, 1);
  const none = waiter({ remote: [SHA], prsAfter: 99 });
  assert.equal(await waitAndRecord(none.o, none.deps), "no open PR");
});

test("PLANTED .husky/pre-push hands its refs to record-builder before the SKIP_VERIFY hatch, never failing the push", () => {
  const hook = fs.readFileSync(new URL("../../.husky/pre-push", import.meta.url), "utf8");
  const call = hook.indexOf("scripts/fleet/record-builder.mjs --pre-push");
  assert.ok(call > 0, "pre-push does not call record-builder");
  assert.ok(
    call < hook.indexOf('if [ "$SKIP_VERIFY" = "1" ]'),
    "record-builder must run before SKIP_VERIFY exits",
  );
  assert.ok(call > hook.indexOf('refs="$(cat)"'));
  assert.match(hook.slice(call, hook.indexOf("\n", call)), /\|\| true$/);
});

// ── R-723 (plan-w1504 on #4764): B892 fixture, refused pushes ────────────────────────────────────────────
test("PLANTED the pre-push call is guarded by the file's existence and passes the hook-exit marker", () => {
  const hook = fs.readFileSync(new URL("../../.husky/pre-push", import.meta.url), "utf8");
  const call = hook.indexOf("scripts/fleet/record-builder.mjs --pre-push");
  const block = hook.slice(hook.lastIndexOf("\nif ", call), hook.indexOf("\nfi", call));
  // A planted tree without record-builder.mjs (the B892 spec's fixture) must not run node on a missing file.
  assert.match(block, /^\nif \[ -f scripts\/fleet\/record-builder\.mjs \]; then/);
  // The hook's own exit status reaches the waiter through an EXIT trap, so a refused push stops it early.
  assert.match(block, /trap '[^']*\$\?[^']*"\$rf_builder_marker"[^']*' EXIT/);
  assert.match(block, /--hook-marker "\$rf_builder_marker"/);
});

test("PLANTED a waiter stops at once when the pre-push hook ended non-zero (refused push)", async () => {
  // The hook is refused at minute 2 (ratchet, verify): the remote never moves.
  const w = waiter({ remote: [OLD], hook: (t) => (t >= 120_000 ? 1 : null) });
  assert.equal(await waitAndRecord(w.o, w.deps), "pre-push refused the push");
  assert.ok(w.polls() <= 4, `polled ${w.polls()} times`);
  assert.equal(w.f.posted().length, 0);
});

test("PLANTED once the hook passed, a waiter gives the ref landMin to move, not the full waitMin", async () => {
  const w = waiter({ remote: [OLD], hook: () => 0 });
  assert.equal(await waitAndRecord(w.o, w.deps), "push never landed");
  assert.ok(w.polls() <= 5, `polled ${w.polls()} times (landMin 3, waitMin 10)`);
  // While the hook still runs (long verify), the full waitMin applies and a late landing still records.
  const slow = waiter({ remote: [OLD, OLD, OLD, OLD, OLD, OLD, SHA], hook: () => null });
  assert.equal(await waitAndRecord(slow.o, slow.deps), "recorded");
});

test("PLANTED fromPrePush passes the marker to each waiter and clears a stale marker first", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rbm-"));
  const marker = path.join(dir, "rf-builder-hook-123");
  fs.writeFileSync(marker, "1\n"); // a stale one from an earlier push with the same pid
  const spawned = [];
  fromPrePush({
    refs: `refs/heads/infra/x ${SHA} refs/heads/infra/x ${OLD}\n`,
    remote: "origin",
    session: "sess-builder-1",
    hookMarker: marker,
    spawn: (a) => spawned.push(a.join(" ")),
    log: { log: () => {}, error: () => {} },
  });
  assert.ok(spawned[0].includes(`--hook-marker ${marker}`), spawned[0]);
  assert.equal(fs.existsSync(marker), false);
});
