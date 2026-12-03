// ops-run.mjs: every Ops hook runs from the always-current ops tree (the scheduler checkout the
// fleet's runner-refresh job fast-forwards to origin/master), never from a stale session tree.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..", "..", "..");
const RUN = join(REPO, ".claude", "hooks", "ops-run.mjs");
const { resolveHook, chooseTree, treeProblem, GIT_TIMEOUT_MS, SCHEDULER_GIT_TIMEOUT_MS, UNKNOWN } =
  await import(pathToFileURL(RUN).href);

const has = (paths) => (p) => paths.some((x) => resolve(x) === resolve(p));
const OWN = resolve("/own");
const OPS = resolve("/ops");
const REL = ".claude/hooks/ops-status.mjs";

test("resolveHook: only .claude/hooks/ops-*.mjs is ever run", () => {
  const deps = { env: {}, ownRoot: OWN, tree: OPS, exists: () => true };
  for (const bad of [
    "",
    undefined,
    ".claude/hooks/stop.mjs",
    ".claude/hooks/ops-run.mjs",
    "../x/.claude/hooks/ops-status.mjs",
    ".claude/hooks/ops-status.mjs/../../../evil.mjs",
    "/abs/.claude/hooks/ops-status.mjs",
    ".claude\\hooks\\ops-status.mjs",
  ])
    assert.equal(resolveHook(bad, deps), null, `refused: ${bad}`);
});

test("resolveHook: the ops tree's copy wins when it has the hook", () => {
  const got = resolveHook(REL, {
    env: {},
    ownRoot: OWN,
    tree: OPS,
    exists: has([join(OPS, REL), join(OWN, REL)]),
  });
  assert.deepEqual(got, { target: join(OPS, REL), fallback: join(OWN, REL), from: "ops-tree" });
});

test("resolveHook: own tree when there is no ops tree, it lacks the hook, it IS this tree, or RF_OPS_TREE=local", () => {
  const exists = has([join(OPS, REL), join(OWN, REL)]);
  const own = { target: join(OWN, REL), fallback: null, from: "own" };
  assert.deepEqual(resolveHook(REL, { env: {}, ownRoot: OWN, tree: null, exists }), own);
  assert.deepEqual(
    resolveHook(REL, { env: {}, ownRoot: OWN, tree: OPS, exists: has([join(OWN, REL)]) }),
    own,
  );
  assert.deepEqual(resolveHook(REL, { env: {}, ownRoot: OWN, tree: OWN, exists }), own);
  assert.deepEqual(
    resolveHook(REL, { env: { RF_OPS_TREE: "local" }, ownRoot: OWN, tree: OPS, exists }),
    own,
  );
});

test("resolveHook: same tree spelled with other case or slashes on win32 is still this tree", () => {
  const got = resolveHook(REL, {
    env: {},
    ownRoot: "C:\\ClaudeCode\\wt\\fleet-master",
    tree: "c:/claudecode/wt/fleet-master/",
    exists: () => true,
    platform: "win32",
  });
  assert.equal(got.from, "own");
});

test("chooseTree: RF_OPS_TREE path wins, else the scheduler heartbeat's checkout, else null", () => {
  const fresh = new Date().toISOString();
  const read = (hb) => () => JSON.stringify({ at: fresh, ...hb });
  const tree = (o) => chooseTree({ check: () => null, ...o }).tree;
  assert.equal(tree({ env: { RF_OPS_TREE: "/x" }, home: "/h", read: read({}) }), resolve("/x"));
  assert.equal(
    tree({ env: {}, home: "/h", read: read({ checkout: "C:\\ClaudeCode\\wt\\fleet-master" }) }),
    resolve("C:\\ClaudeCode\\wt\\fleet-master"),
  );
  assert.equal(tree({ env: {}, home: "/h", read: read({ checkout: null }) }), null);
  assert.equal(
    tree({
      env: {},
      home: "/h",
      read: () => {
        throw new Error("ENOENT");
      },
    }),
    null,
  );
  assert.equal(tree({ env: {}, home: "/h", read: () => "not json" }), null);
});

// ── process level: stdin in, stdout/stderr/exit code out, fallback on a broken ops-tree copy ──
const FAKE = (tag, code) => `
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const input = readFileSync(0, "utf8");
  process.stdout.write("${tag}:" + input);
  process.stderr.write("err-${tag}");
  process.exit(${code});
}
`;

function makeTrees() {
  const dir = mkdtempSync(join(tmpdir(), "ops-run-"));
  const own = join(dir, "own");
  const ops = join(dir, "ops");
  for (const t of [own, ops]) mkdirSync(join(t, ".claude", "hooks"), { recursive: true });
  copyFileSync(RUN, join(own, ".claude", "hooks", "ops-run.mjs"));
  writeFileSync(join(own, ".claude", "hooks", "ops-fake.mjs"), FAKE("own", 0));
  mkdirSync(join(dir, "home"));
  return { dir, own, ops };
}
/** Makes `ops` a clean checkout whose HEAD is origin/master, so it passes the ops-tree check. */
function commitOps(ops) {
  const g = (...a) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], {
      cwd: ops,
      stdio: "ignore",
    });
  g("init", "-q");
  g("add", "-A");
  g("commit", "-q", "-m", "ops");
  g("update-ref", "refs/remotes/origin/master", "HEAD");
}
const run = (own, env, input = '{"session_id":"s1"}') =>
  spawnSync(
    process.execPath,
    [join(own, ".claude", "hooks", "ops-run.mjs"), ".claude/hooks/ops-fake.mjs"],
    {
      input,
      encoding: "utf8",
      // a temp home: the check cache and alert file never touch the real ~/.routeflow
      env: {
        ...process.env,
        HOME: join(dirname(own), "home"),
        USERPROFILE: join(dirname(own), "home"),
        ...env,
      },
      timeout: 15_000,
    },
  );

test("ops-run: runs the ops tree's hook with the same stdin, stdout, stderr and exit code", () => {
  const { dir, own, ops } = makeTrees();
  try {
    writeFileSync(join(ops, ".claude", "hooks", "ops-fake.mjs"), FAKE("ops", 2));
    commitOps(ops);
    const r = run(own, { RF_OPS_TREE: ops });
    assert.equal(r.stdout, 'ops:{"session_id":"s1"}');
    assert.equal(r.stderr, "err-ops");
    assert.equal(r.status, 2, "a Stop-gate block (exit 2) passes through");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ops-run: a broken ops-tree copy falls back to this tree's hook", () => {
  const { dir, own, ops } = makeTrees();
  try {
    writeFileSync(join(ops, ".claude", "hooks", "ops-fake.mjs"), "this is not javascript (");
    commitOps(ops);
    const r = run(own, { RF_OPS_TREE: ops });
    assert.equal(r.stdout, 'own:{"session_id":"s1"}');
    assert.equal(r.status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ops-run: RF_OPS_TREE=local and a refused path both behave (own hook / silent exit 0)", () => {
  const { dir, own, ops } = makeTrees();
  try {
    writeFileSync(join(ops, ".claude", "hooks", "ops-fake.mjs"), FAKE("ops", 2));
    const r = run(own, { RF_OPS_TREE: "local" });
    assert.equal(r.stdout, 'own:{"session_id":"s1"}');
    const bad = spawnSync(
      process.execPath,
      [join(own, ".claude", "hooks", "ops-run.mjs"), "../../etc/ops-x.mjs"],
      { input: "{}", encoding: "utf8", timeout: 15_000 },
    );
    assert.equal(bad.status, 0);
    assert.equal(bad.stdout, "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── R-708: a stale heartbeat or an unclean ops tree is refused, loudly ──
const MIN = 60_000;
const T = Date.parse("2026-12-01T21:00:00Z");
const hbRead = (hb) => () => JSON.stringify(hb);

test("chooseTree: a fresh heartbeat's clean checkout is used", () => {
  const got = chooseTree({
    env: {},
    home: "/h",
    now: () => T,
    read: hbRead({ at: new Date(T - 5 * MIN).toISOString(), checkout: "/ops" }),
    check: () => null,
  });
  assert.deepEqual(got, { tree: resolve("/ops"), problem: null });
});

test("chooseTree: a heartbeat older than 30 min is refused (a dead scheduler leaves an old tree)", () => {
  const got = chooseTree({
    env: {},
    home: "/h",
    now: () => T,
    read: hbRead({ at: new Date(T - 45 * MIN).toISOString(), checkout: "/ops" }),
    check: () => null,
  });
  assert.equal(got.tree, null);
  assert.match(got.problem, /scheduler heartbeat 45 min old/);
  const noAt = chooseTree({
    env: {},
    home: "/h",
    now: () => T,
    read: hbRead({ checkout: "/ops" }),
    check: () => null,
  });
  assert.equal(noAt.tree, null);
  assert.match(noAt.problem, /no time/);
});

test("chooseTree: a tree that fails the clean-master check is refused, named with the reason", () => {
  const got = chooseTree({
    env: {},
    home: "/h",
    now: () => T,
    read: hbRead({ at: new Date(T - MIN).toISOString(), checkout: "/ops" }),
    check: () => "has uncommitted changes",
  });
  assert.equal(got.tree, null);
  assert.match(got.problem, /ops tree .*ops.*: has uncommitted changes/);
  const forced = chooseTree({
    env: { RF_OPS_TREE: "/x" },
    home: "/h",
    now: () => T,
    read: hbRead({}),
    check: () => "HEAD is not on origin/master",
  });
  assert.equal(forced.tree, null, "an RF_OPS_TREE path gets the same check");
});

test("chooseTree: the scheduler's own refusal is passed on; RF_OPS_TREE=local and no heartbeat are quiet", () => {
  const refused = chooseTree({
    env: {},
    home: "/h",
    now: () => T,
    read: hbRead({
      at: new Date(T - MIN).toISOString(),
      checkout: null,
      checkoutRefused: "/ops: has uncommitted changes",
    }),
    check: () => null,
  });
  assert.equal(refused.tree, null);
  assert.match(refused.problem, /scheduler refused the ops tree \/ops: has uncommitted changes/);
  assert.deepEqual(
    chooseTree({
      env: { RF_OPS_TREE: "local" },
      home: "/h",
      now: () => T,
      read: hbRead({}),
      check: () => "x",
    }),
    { tree: null, problem: null },
  );
  const none = () => {
    throw new Error("ENOENT");
  };
  assert.deepEqual(
    chooseTree({ env: {}, home: "/h", now: () => T, read: none, check: () => null }),
    {
      tree: null,
      problem: null,
    },
  );
});

function gitRepo() {
  const d = mkdtempSync(join(tmpdir(), "ops-tree-"));
  const g = (...a) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], {
      cwd: d,
      stdio: "ignore",
    });
  g("init", "-q", "-b", "fleet/runner");
  writeFileSync(join(d, "a.txt"), "a\n");
  g("add", "a.txt");
  g("commit", "-q", "-m", "one");
  g("update-ref", "refs/remotes/origin/master", "HEAD");
  return { d, g };
}

test("treeProblem: clean and on origin/master passes; dirty, untracked or off master fails", () => {
  const { d, g } = gitRepo();
  try {
    assert.equal(treeProblem(d), null);
    writeFileSync(join(d, "a.txt"), "edited\n");
    assert.match(treeProblem(d), /uncommitted changes/);
    g("checkout", "-q", "--", "a.txt");
    writeFileSync(join(d, "new.mjs"), "x\n");
    assert.match(treeProblem(d), /uncommitted changes/);
    rmSync(join(d, "new.mjs"));
    g("commit", "-q", "--allow-empty", "-m", "local only");
    assert.match(treeProblem(d), /not on origin\/master/);
    assert.match(treeProblem(join(d, "nope")), /not a git checkout/);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("ops-run: a stale heartbeat runs this tree's copy, says so once on stderr and leaves an alert file", () => {
  const { dir, own, ops } = makeTrees();
  try {
    writeFileSync(join(ops, ".claude", "hooks", "ops-fake.mjs"), FAKE("ops", 0));
    const home = join(dir, "home");
    mkdirSync(join(home, ".routeflow", "fleet"), { recursive: true });
    writeFileSync(
      join(home, ".routeflow", "fleet", "scheduler-heartbeat.json"),
      JSON.stringify({ at: new Date(Date.now() - 60 * MIN).toISOString(), checkout: ops }),
    );
    const r = run(own, { HOME: home, USERPROFILE: home, RF_OPS_TREE: "" });
    assert.equal(r.stdout, 'own:{"session_id":"s1"}');
    assert.match(
      r.stderr,
      /^ops-run: scheduler heartbeat 60 min old; ran this tree's ops-fake\.mjs\n/,
    );
    assert.equal(r.stderr.split("ops-run:").length, 2, "one line");
    const alert = join(home, ".routeflow", "fleet", "ops-run-alert.txt");
    assert.match(readFileSync(alert, "utf8"), /^\d{4}-\d\d-\d\dT.*scheduler heartbeat 60 min old/);
    // a fresh heartbeat on a clean master tree clears the alert
    commitOps(ops);
    writeFileSync(
      join(home, ".routeflow", "fleet", "scheduler-heartbeat.json"),
      JSON.stringify({ at: new Date().toISOString(), checkout: ops }),
    );
    rmSync(join(home, ".routeflow", "fleet", "ops-tree-check.json"), { force: true });
    const ok = run(own, { HOME: home, USERPROFILE: home, RF_OPS_TREE: "" });
    assert.equal(ok.stdout, 'ops:{"session_id":"s1"}');
    assert.equal(existsSync(alert), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("treeProblem: both git calls fit inside the 5 s hook budget; a timeout is unknown, never a red", () => {
  assert.ok(2 * GIT_TIMEOUT_MS < 5000, `2 x ${GIT_TIMEOUT_MS} ms must fit the 5 s hook timeout`);
  const timedOut = () => ({
    status: null,
    error: Object.assign(new Error("t"), { code: "ETIMEDOUT" }),
  });
  assert.equal(treeProblem("/ops", { run: timedOut }), UNKNOWN);
  const slowSecond = (args) => (args.includes("status") ? { status: 0, stdout: "" } : timedOut());
  assert.equal(treeProblem("/ops", { run: slowSecond }), UNKNOWN);
  // unknown: this tree's copy, quietly (no problem line, so no stderr; an alert already on file stays)
  const got = chooseTree({
    env: {},
    home: "/h",
    now: () => T,
    read: hbRead({ at: new Date(T - MIN).toISOString(), checkout: "/ops" }),
    check: () => UNKNOWN,
  });
  assert.deepEqual(got, { tree: null, problem: null, unknown: true });
  // the scheduler side has no 5 s budget: it waits longer, and still refuses a tree it cannot vet
  assert.ok(SCHEDULER_GIT_TIMEOUT_MS >= 10_000);
  assert.ok(UNKNOWN, "a truthy reason, so writeHeartbeat refuses the tree");
});
