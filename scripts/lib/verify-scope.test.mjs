// node --test scripts/lib/verify-scope.test.mjs  (R2-B row 6: the affected-only push check takes Turbo's filter)
import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  OLD_SCOPE_ENV,
  computeScope,
  decideScope,
  parseTurboLs,
  scopeFromAffected,
  turboAffected,
  turboLsArgs,
} from "./verify-scope.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

// A fake workspace graph: types <- pricing <- (api, web, mobile); ui <- web; control stands alone.
const WS = [
  { name: "@routeflow/types", dir: "packages/types", deps: [] },
  { name: "@routeflow/pricing", dir: "packages/pricing", deps: ["@routeflow/types"] },
  { name: "@routeflow/ui", dir: "packages/ui", deps: [] },
  { name: "@routeflow/api", dir: "apps/api", deps: ["@routeflow/types", "@routeflow/pricing"] },
  { name: "@routeflow/web", dir: "apps/web", deps: ["@routeflow/pricing", "@routeflow/ui"] },
  { name: "@routeflow/mobile", dir: "apps/mobile", deps: ["@routeflow/pricing"] },
  { name: "@routeflow/control", dir: "apps/control", deps: [] },
];
const ALL = WS.map((w) => w.name);

const LS_DOC = `• turbo 2.11.11
{
  "packageManager": "npm",
  "packages": { "count": 2, "items": [
    { "name": "@routeflow/web", "path": "apps/web" },
    { "name": "@routeflow/pricing", "path": "packages/pricing" }
  ] }
}`;

test("parseTurboLs reads the `turbo ls --output=json` document (banner line first) and refuses anything else", () => {
  assert.deepEqual(parseTurboLs(LS_DOC), ["@routeflow/pricing", "@routeflow/web"]);
  assert.deepEqual(parseTurboLs('{"packages":{"count":0,"items":[]}}'), []);
  for (const bad of [null, "", "no json", "{", '{"packages":{}}', '{"tasks":[]}'])
    assert.equal(parseTurboLs(bad), null, String(bad));
});

test("app-only change: the scope is that app (plus the pricing tripwire), from Turbo", () => {
  const s = scopeFromAffected(["apps/web/src/page.tsx"], WS, ["@routeflow/web"]);
  assert.equal(s.mode, "scoped");
  assert.equal(s.source, "turbo --affected");
  assert.deepEqual(s.changed, ["@routeflow/web"]);
  assert.deepEqual(s.workspaces, ["@routeflow/pricing", "@routeflow/web"]);
});

test("a packages/* change runs every dependent Turbo lists", () => {
  const turbo = [
    "@routeflow/types",
    "@routeflow/pricing",
    "@routeflow/api",
    "@routeflow/web",
    "@routeflow/mobile",
  ];
  const s = scopeFromAffected(["packages/types/api/x.ts"], WS, turbo);
  assert.equal(s.source, "turbo --affected");
  assert.deepEqual(s.workspaces, [...turbo].sort());
});

test("root config, manifests and the lockfile run everything, whatever Turbo says", () => {
  for (const f of [
    "package.json",
    "package-lock.json",
    "turbo.json",
    "tsconfig.base.json",
    "eslint.config.mjs",
    ".prettierrc",
    ".husky/pre-push",
    ".github/workflows/ci.yml",
    "apps/web/package.json",
  ]) {
    const s = scopeFromAffected([f, "apps/web/src/a.ts"], WS, ["@routeflow/web"]);
    assert.equal(s.mode, "full", f);
    assert.match(s.reason, /feeds every workspace/);
  }
});

test("Turbo is the graph: where it lists fewer dependents than the hand-kept walk, the scope follows Turbo", () => {
  // The hand walk adds web for a ui change; a Turbo answer of [ui] alone is what the switch trusts.
  const old = computeScope(["packages/ui/button.tsx"], WS);
  assert.ok(old.workspaces.includes("@routeflow/web"));
  const s = scopeFromAffected(["packages/ui/button.tsx"], WS, ["@routeflow/ui"]);
  assert.deepEqual(s.workspaces, ["@routeflow/pricing", "@routeflow/ui"]);
});

test("fails wide: no Turbo answer, or one that misses a workspace the diff changes, keeps the old graph", () => {
  const files = ["packages/types/a.ts"];
  const old = computeScope(files, WS);
  const none = scopeFromAffected(files, WS, null);
  assert.deepEqual(none.workspaces, old.workspaces);
  assert.match(none.source, /old graph \(turbo gave no answer\)/);
  const blind = scopeFromAffected(files, WS, ["@routeflow/web"]);
  assert.deepEqual(blind.workspaces, old.workspaces);
  assert.match(blind.source, /turbo did not list @routeflow\/types/);
});

test("a root script or hook change still pulls in api (Turbo cannot map it), with api's own dependents", () => {
  const s = scopeFromAffected(["scripts/verify-chain.mjs"], WS, []);
  assert.equal(s.source, "turbo --affected");
  assert.deepEqual(s.workspaces, ["@routeflow/api", "@routeflow/pricing"]);
  const h = scopeFromAffected([".claude/hooks/stop.mjs", "apps/web/x.ts"], WS, ["@routeflow/web"]);
  assert.deepEqual(h.workspaces, ["@routeflow/api", "@routeflow/pricing", "@routeflow/web"]);
});

test("unknown package names from Turbo (the root `//`, a stray name) are dropped", () => {
  const s = scopeFromAffected(["apps/web/a.ts"], WS, ["@routeflow/web", "//", "@acme/other"]);
  assert.deepEqual(s.workspaces, ["@routeflow/pricing", "@routeflow/web"]);
});

test("decideScope: Turbo's answer by default, RF_OLD_SCOPE=1 the hand-kept graph, CI and FULL_VERIFY=1 full", () => {
  const probe = {
    branch: "chore/x",
    files: ["packages/ui/a.tsx"],
    affected: ["@routeflow/ui"],
    stale: [],
  };
  const on = decideScope(ROOT, {}, probe);
  assert.equal(on.source, "turbo --affected");
  assert.ok(!on.workspaces.includes("@routeflow/web"), on.workspaces.join(","));
  const off = decideScope(ROOT, { [OLD_SCOPE_ENV]: "1" }, probe);
  assert.equal(off.source, "old graph (RF_OLD_SCOPE=1)");
  assert.ok(off.workspaces.includes("@routeflow/web"));
  assert.equal(decideScope(ROOT, { CI: "true" }, probe).mode, "full");
  assert.equal(decideScope(ROOT, { FULL_VERIFY: "1" }, probe).mode, "full");
  assert.equal(decideScope(ROOT, {}, { ...probe, branch: "master" }).mode, "full");
});

test("decideScope with a probed file list and no Turbo answer is the unchanged old decision (self-test seam)", () => {
  const files = ["apps/web/src/a.tsx"];
  const d = decideScope(ROOT, {}, { branch: "chore/x", files, stale: [] });
  assert.equal(d.source, undefined);
  assert.equal(d.mode, "scoped");
  assert.ok(d.workspaces.includes("@routeflow/web"));
});

test("turboAffected: no shell, TURBO_SCM_BASE set, every GIT_* dropped, null on failure or with no base", () => {
  const calls = [];
  const run = (cmd, args, env) => (calls.push({ cmd, args, env }), LS_DOC);
  const prev = process.env.GIT_DIR;
  process.env.GIT_DIR = "/elsewhere/.git";
  try {
    assert.deepEqual(turboAffected(ROOT, { base: "abc123", run }), [
      "@routeflow/pricing",
      "@routeflow/web",
    ]);
  } finally {
    if (prev === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = prev;
  }
  const [c] = calls;
  assert.equal(c.cmd, process.execPath);
  assert.match(c.args[0], /node_modules[\\/]turbo[\\/]bin[\\/]turbo$/);
  assert.deepEqual(c.args.slice(1), turboLsArgs());
  assert.deepEqual(turboLsArgs(), ["ls", "--affected", "--output=json"]);
  assert.equal(c.env.TURBO_SCM_BASE, "abc123");
  assert.equal(c.env.TURBO_SCM_HEAD, undefined);
  assert.ok(!Object.keys(c.env).some((k) => k.startsWith("GIT_")), "GIT_* must be scrubbed (B420)");
  turboAffected(ROOT, { base: "a", head: "b", run });
  assert.equal(calls[1].env.TURBO_SCM_HEAD, "b");
  assert.equal(turboAffected(ROOT, { base: "a", run: () => null }), null);
  assert.equal(turboAffected(ROOT, { base: "a", run: () => "garbage" }), null);
  assert.equal(turboAffected(ROOT, { base: null, run: () => assert.fail("must not run") }), null);
});

test("ALL fake names are covered (guard against a fixture typo)", () => {
  assert.equal(new Set(ALL).size, WS.length);
});
