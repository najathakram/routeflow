// node --test scripts/lib/verify-chain.test.mjs — the verify chain file, its runner and its selection (infra-l1).
// Fake steps and a fake clock only; the one real-process case spawns `node -e` children for a few hundred ms.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  chainAsText,
  classifyChange,
  effectiveVerify,
  formatTable,
  parseChain,
  readEffectiveVerify,
  runChain,
  selectSteps,
} from "./verify-chain.mjs";
import { diffFiles, linkRefusal, linkedNodeModules } from "../verify-chain.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const realChain = () => parseChain(readFileSync(join(ROOT, "scripts", "verify-chain.txt"), "utf8"));
const ids = (sel) => sel.filter((s) => s.run).map((s) => s.step.id);

const FAKE = `# comment
lint | static |  | node lint.mjs
tool-a | selftest | scripts/tool-a.mjs;scripts/tool-a/ | node scripts/tool-a.self-test.mjs
always | selftest |  | node always.mjs
early | static,local-only,env:RF_VERIFY_MODE=fast |  | node early.mjs
`;

test("parseChain reads id, tags, env, paths and a command that itself contains the separator", () => {
  const [a, b, , d] = parseChain(FAKE + "pipe | static |  | echo a | sort\n");
  assert.equal(a.id, "lint");
  assert.deepEqual([...b.tags], ["selftest"]);
  assert.deepEqual(b.paths, ["scripts/tool-a.mjs", "scripts/tool-a/"]);
  assert.deepEqual(d.env, { RF_VERIFY_MODE: "fast" });
  assert.equal(parseChain(FAKE + "pipe | static |  | echo a | sort\n").at(-1).cmd, "echo a | sort");
});

test("parseChain refuses a duplicate id, a short line and a bad id (a typo never drops a step silently)", () => {
  assert.throws(() => parseChain(FAKE + "lint | static |  | node x.mjs\n"), /duplicate id lint/);
  assert.throws(() => parseChain("oops | static | node x.mjs\n"), /want "id \| tags/);
  assert.throws(() => parseChain("Bad_Id | static |  | node x\n"), /bad id/);
});

test("required steps are pinned by name, not by a count (item 3)", () => {
  const chain = realChain();
  const have = new Set(chain.map((s) => s.id));
  for (const id of [
    "check-git-hooks",
    "campaign-ledger-early",
    "verify-turbo-self-test",
    "bugs-self-test",
    "plane-doctor-offline",
    "check-git-hooks-self-test",
    "verify-gate-self-test",
    "verify-chain-test",
  ])
    assert.ok(have.has(id), `required step ${id} is missing from scripts/verify-chain.txt`);
  for (const s of chain.filter((x) => x.tags.has("required"))) assert.ok(have.has(s.id));
});

test("package.json keeps the bookends app specs pin; the expanded chain has every old step in a valid order", () => {
  const v = readEffectiveVerify(ROOT);
  assert.ok(
    v.startsWith(
      "node scripts/campaign-check.mjs --freshness-only && node scripts/check-git-hooks.mjs && ",
    ),
  );
  assert.ok(v.endsWith("node scripts/campaign-check.mjs && node scripts/verify-gate.mjs commit"));
  const steps = v.split(" && ");
  const at = (c) => steps.indexOf(c);
  // cheap checks and every tool self-test run before the long suites (item 4)
  const turbo = at("node scripts/verify-turbo.mjs");
  assert.ok(turbo > 0);
  for (const s of realChain()) assert.ok(at(s.cmd) < turbo, `${s.id} must run before verify-turbo`);
  assert.ok(
    at("node scripts/campaign/bugs.mjs self-test") <
      at("node scripts/campaign/plane-sync.self-test.mjs"),
  );
  assert.ok(
    at("node scripts/campaign/plane-apply.self-test.mjs") < at("npm run plane:doctor -- --offline"),
  );
});

test("effectiveVerify leaves a fixture root (no chain file, plain && script) unchanged", () => {
  assert.equal(effectiveVerify(join(ROOT, "no-such-dir"), "node a && node b"), "node a && node b");
  assert.equal(chainAsText(parseChain(FAKE)).split(" && ").length, 4);
});

test("classifyChange: docs, ledger, both, code, unknown", () => {
  assert.equal(classifyChange(["docs/a.md", "README.md"]), "docs");
  assert.equal(classifyChange([".claude/campaign/status/F1.jsonl"]), "ledger");
  assert.equal(classifyChange(["docs/x.md", ".claude/campaign/status/F1.jsonl"]), "docs+ledger");
  assert.equal(classifyChange(["docs/x.md", "apps/web/a.tsx"]), "code");
  assert.equal(classifyChange(null), "unknown");
  assert.equal(classifyChange([]), "code");
});

test("an app-only diff skips path-scoped tool self-tests; a diff touching the tool runs it (item 5)", () => {
  const steps = parseChain(FAKE);
  assert.deepEqual(ids(selectSteps(steps, { files: ["apps/web/page.tsx"], env: {} })), [
    "lint",
    "always",
    "early",
  ]);
  assert.deepEqual(ids(selectSteps(steps, { files: ["scripts/tool-a/x.mjs"], env: {} })), [
    "lint",
    "tool-a",
    "always",
    "early",
  ]);
});

test("CI / FULL_VERIFY / RF_VERIFY_ALL / unknown diff run every self-test; local-only steps skip under CI and FULL_VERIFY", () => {
  const steps = parseChain(FAKE);
  const app = ["apps/web/page.tsx"];
  assert.deepEqual(ids(selectSteps(steps, { files: app, env: { CI: "true" } })), [
    "lint",
    "tool-a",
    "always",
  ]);
  assert.deepEqual(ids(selectSteps(steps, { files: app, env: { FULL_VERIFY: "1" } })), [
    "lint",
    "tool-a",
    "always",
  ]);
  assert.deepEqual(ids(selectSteps(steps, { files: app, env: { RF_VERIFY_ALL: "1" } })), [
    "lint",
    "tool-a",
    "always",
    "early",
  ]);
  assert.deepEqual(ids(selectSteps(steps, { files: null, env: {} })), [
    "lint",
    "tool-a",
    "always",
    "early",
  ]);
});

test("a docs-only or ledger-only change runs no tool self-test, only the static checks (item 6)", () => {
  const steps = parseChain(FAKE);
  assert.deepEqual(ids(selectSteps(steps, { files: ["docs/a.md"], env: {} })), ["lint", "early"]);
  assert.deepEqual(ids(selectSteps(steps, { files: [".claude/campaign/x.jsonl"], env: {} })), [
    "lint",
    "early",
  ]);
});

test("on the real chain: an app-only diff runs fewer steps than the full chain", () => {
  const chain = realChain();
  const app = ids(selectSteps(chain, { files: ["apps/web/src/app/page.tsx"], env: {} }));
  const all = ids(selectSteps(chain, { files: null, env: {} }));
  assert.equal(all.length, chain.length);
  assert.ok(app.length < all.length);
  assert.ok(app.includes("check-git-hooks") && !app.includes("plane-sync-self-test"));
  const docs = ids(selectSteps(chain, { files: ["docs/runbooks/x.md"], env: {} }));
  assert.ok(docs.every((id) => chain.find((s) => s.id === id).tags.has("static")));
});

test("diffFiles: master, main and a detached HEAD mean 'run everything'", () => {
  for (const branch of ["master", "main", "HEAD", ""])
    assert.equal(diffFiles(ROOT, { branch, files: ["a"] }), null);
  assert.deepEqual(diffFiles(ROOT, { branch: "ci/x", files: ["a"] }), ["a"]);
});

test("runChain stops at the first failure with its exit code and prints the timing table (items 1-2)", () => {
  const steps = parseChain(FAKE);
  const sel = selectSteps(steps, { files: null, env: {} });
  let t = 0;
  const logs = [];
  const ran = [];
  const { code, results } = runChain(sel, {
    spawn: (s) => {
      ran.push(s.id);
      t += 1500;
      return s.id === "tool-a" ? 3 : 0;
    },
    now: () => t,
    log: (m) => logs.push(m),
  });
  assert.equal(code, 3);
  assert.deepEqual(ran, ["lint", "tool-a"]);
  assert.equal(results.at(-1).code, 3);
  const table = logs.at(-1);
  assert.match(table, /verify chain timing \(2 run, 0 skipped\)/);
  assert.match(table, /tool-a\s+1\.5s\s+FAILED exit 3/);
  assert.match(table, /TOTAL\s+3\.0s/);
});

test("runChain treats a killed step (null status) as a failure", () => {
  const sel = selectSteps(parseChain(FAKE), { files: null, env: {} });
  const { code } = runChain(sel, { spawn: () => null, log: () => {} });
  assert.equal(code, 1);
});

test("formatTable names skipped steps with their reason and the slowest steps", () => {
  const out = formatTable([
    { id: "a", skipped: false, ms: 125_000, code: 0 },
    { id: "b", skipped: true, why: "diff touches none of its paths", ms: 0 },
  ]);
  assert.match(out, /a\s+2m05s/);
  assert.match(out, /b\s+-\s+skipped: diff touches none of its paths/);
  assert.match(out, /slowest: a 2m05s/);
});

test("a planted static failure stops a real run in seconds, before any self-test (item 4 proof)", () => {
  const chain = `bad | static |  | node -e "process.exit(7)"
slow | selftest |  | node -e "setTimeout(()=>{},60000)"
`;
  const t0 = Date.now();
  const { code, results } = runChain(
    selectSteps(parseChain(chain), { files: ["apps/x.ts"], env: {} }),
    {
      spawn: (s) => spawnSync(s.cmd, { shell: true, stdio: "ignore" }).status,
      log: () => {},
    },
  );
  const ms = Date.now() - t0;
  assert.equal(code, 7);
  assert.equal(results.length, 1);
  assert.ok(ms < 180_000, `stopped after ${ms} ms`);
  console.log(`# planted static failure stopped the run after ${ms} ms`);
});

test("a linked node_modules is refused with a clear message (item 6)", () => {
  const fs = {
    list: (d) => (d.endsWith("apps") ? ["web"] : []),
    exists: () => true,
    lstat: (p) => ({ isSymbolicLink: () => p.includes("web") }),
  };
  const links = linkedNodeModules("/r", fs);
  assert.equal(links.length, 1);
  assert.match(linkRefusal(links), /refused\. node_modules is a link/);
  assert.equal(linkRefusal([]), null);
});
