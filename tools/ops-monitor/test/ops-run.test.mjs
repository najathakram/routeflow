// ops-run.mjs: every Ops hook runs from the always-current ops tree (the scheduler checkout the
// fleet's runner-refresh job fast-forwards to origin/master), never from a stale session tree.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..", "..", "..");
const RUN = join(REPO, ".claude", "hooks", "ops-run.mjs");
const { resolveHook, opsTree } = await import(pathToFileURL(RUN).href);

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

test("opsTree: RF_OPS_TREE path wins, else the scheduler heartbeat's checkout, else null", () => {
  const read = (hb) => () => JSON.stringify(hb);
  assert.equal(opsTree({ env: { RF_OPS_TREE: "/x" }, home: "/h", read: read({}) }), resolve("/x"));
  assert.equal(
    opsTree({ env: {}, home: "/h", read: read({ checkout: "C:\\ClaudeCode\\wt\\fleet-master" }) }),
    resolve("C:\\ClaudeCode\\wt\\fleet-master"),
  );
  assert.equal(opsTree({ env: {}, home: "/h", read: read({ checkout: null }) }), null);
  assert.equal(
    opsTree({
      env: {},
      home: "/h",
      read: () => {
        throw new Error("ENOENT");
      },
    }),
    null,
  );
  assert.equal(opsTree({ env: {}, home: "/h", read: () => "not json" }), null);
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
  return { dir, own, ops };
}
const run = (own, env, input = '{"session_id":"s1"}') =>
  spawnSync(
    process.execPath,
    [join(own, ".claude", "hooks", "ops-run.mjs"), ".claude/hooks/ops-fake.mjs"],
    {
      input,
      encoding: "utf8",
      env: { ...process.env, ...env },
      timeout: 15_000,
    },
  );

test("ops-run: runs the ops tree's hook with the same stdin, stdout, stderr and exit code", () => {
  const { dir, own, ops } = makeTrees();
  try {
    writeFileSync(join(ops, ".claude", "hooks", "ops-fake.mjs"), FAKE("ops", 2));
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
