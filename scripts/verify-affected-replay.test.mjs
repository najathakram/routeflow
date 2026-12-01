// node --test scripts/verify-affected-replay.test.mjs — the affected-scope replay (infra-l1 item 8), git and turbo faked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  changeKind,
  replay,
  replayExitCode,
  scopeMisses,
  summarize,
  switchedReplay,
  touchesWorkspace,
  turboArgs,
  turboCommand,
  turboTestPackages,
} from "./verify-affected-replay.mjs";

test("scopeMisses: a scoped decision that leaves out a package Turbo tests is a miss; full mode never misses", () => {
  assert.deepEqual(
    scopeMisses({ mode: "scoped", workspaces: ["@routeflow/api"] }, [
      "@routeflow/api",
      "@routeflow/web",
    ]),
    ["@routeflow/web"],
  );
  assert.deepEqual(scopeMisses({ mode: "full" }, ["@routeflow/web"]), []);
});

test("turboTestPackages keeps real test tasks only (no build tasks, no root, no missing script)", () => {
  const dry = {
    tasks: [
      { task: "test", package: "@routeflow/api", command: "jest" },
      { task: "build", package: "@routeflow/pricing", command: "tsc" },
      { task: "test", package: "@routeflow/types", command: "<NONEXISTENT>" },
      { task: "test", package: "//", command: "x" },
    ],
  };
  assert.deepEqual(turboTestPackages(dry), ["@routeflow/api"]);
  assert.deepEqual(turboTestPackages(null), []);
});

test("replay walks the commits, counts misses and keeps uncomputable commits apart", () => {
  const run = (cmd, args) => {
    if (args[0] === "log") return "aaa\nbbb\nccc\n";
    if (args[0] === "diff") return args.at(-1) === "ccc" ? null : "apps/api/src/x.ts\n";
    if (args.includes("--filter=...[aaa~1...aaa]"))
      return JSON.stringify({
        tasks: [{ task: "test", package: "@routeflow/web", command: "jest" }],
      });
    return (
      "turbo noise\n" +
      JSON.stringify({ tasks: [{ task: "test", package: "@routeflow/api", command: "jest" }] })
    );
  };
  const logs = [];
  const { summary } = replay({ n: 3, run, log: (m) => logs.push(m) });
  assert.equal(summary.checked, 2);
  assert.equal(summary.errors, 1);
  assert.equal(summary.misses, 1);
  assert.match(logs.join("\n"), /MISS aaa .*missed=@routeflow\/web/);
});

test("summarize counts full and scoped decisions", () => {
  assert.deepEqual(
    summarize([
      { sha: "a", mode: "full", misses: [] },
      { sha: "b", mode: "scoped", misses: ["x"] },
      { sha: "c", error: "e" },
    ]),
    { checked: 2, errors: 1, full: 1, scoped: 1, misses: 1 },
  );
});

test("replayExitCode: a miss is 2; errors or an empty scoped sample is 1; only a clean scoped sample is 0", async () => {
  const { replayExitCode } = await import("./verify-affected-replay.mjs");
  assert.equal(replayExitCode({ misses: 1, errors: 0, scoped: 5 }), 2);
  assert.equal(replayExitCode({ misses: 0, errors: 1, scoped: 5 }), 1);
  assert.equal(replayExitCode({ misses: 0, errors: 0, scoped: 0 }), 1);
  assert.equal(replayExitCode({ misses: 0, errors: 0, scoped: 5 }), 0);
});

// R-422: under cmd.exe the old `--filter=...[C^...C]` lost its `^`, Turbo selected nothing, and an empty
// selection counted as a clean scoped row. These cases are red on that behaviour.
test("R-422: turbo argv carries no ^ and names the parent as ~1", () => {
  assert.deepEqual(turboArgs("abc"), ["run", "test", "--dry=json", "--filter=...[abc~1...abc]"]);
  const seen = [];
  const run = (cmd, args) => {
    seen.push([cmd, ...args]);
    if (args[0] === "log") return "abc\n";
    if (args[0] === "diff") return "apps/api/src/x.ts\n";
    return JSON.stringify({
      tasks: [{ task: "test", package: "@routeflow/api", command: "jest" }],
    });
  };
  replay({ n: 1, run, log: () => {}, turbo: { cmd: "node", args: ["turbo-entry"] } });
  assert.ok(seen.length >= 3);
  for (const argv of seen)
    assert.ok(!argv.join(" ").includes("^"), `argv has a ^: ${argv.join(" ")}`);
  assert.deepEqual(seen.at(-1).slice(0, 2), ["node", "turbo-entry"]);
});

test("R-422: Turbo selecting no test package for a workspace diff is an ERROR row and a non-zero exit", () => {
  const run = (cmd, args) => {
    if (args[0] === "log") return "aaa\nbbb\n";
    if (args[0] === "diff")
      return args.at(-1) === "aaa" ? "apps/api/src/x.ts\n" : "docs/readme.md\n";
    return JSON.stringify({ tasks: [] }); // what the stripped-^ filter produced
  };
  const logs = [];
  const { rows, summary } = replay({ n: 2, run, log: (m) => logs.push(m) });
  const aaa = rows.find((r) => r.sha === "aaa");
  assert.match(aaa.error, /no test package for a workspace diff/);
  assert.equal(summary.errors, 1);
  assert.equal(
    summary.checked,
    1,
    "a non-workspace diff with nothing to test is still a checked row",
  );
  assert.notEqual(replayExitCode(summary), 0);
  assert.match(logs.join("\n"), /ERROR aaa .*no test package/);
});

test("R-422: touchesWorkspace sees apps/* and packages/* only", () => {
  assert.equal(touchesWorkspace(["apps/api/src/a.ts"]), true);
  assert.equal(touchesWorkspace(["packages/pricing/src/a.ts"]), true);
  assert.equal(touchesWorkspace(["scripts/x.mjs", "docs/a.md", "apps"]), false);
});

test("R-422: turbo runs with no shell: node + node_modules/turbo/bin/turbo, a .exe directly", () => {
  const c = turboCommand("/r", "", "/bin/node");
  assert.equal(c.cmd, "/bin/node");
  assert.deepEqual(c.args, [join("/r", "node_modules", "turbo", "bin", "turbo")]);
  assert.deepEqual(turboCommand("/r", "C:/t/turbo.exe", "/bin/node"), {
    cmd: "C:/t/turbo.exe",
    args: [],
  });
  const src = readFileSync(new URL("./verify-affected-replay.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(src, /shell\s*:\s*true/, "the replay must never spawn through a shell");
});

// ---- R2-B: the switched-on scope, replayed ---------------------------------------------------------------------

const SW_WS = [
  { name: "@routeflow/types", dir: "packages/types", deps: [] },
  { name: "@routeflow/pricing", dir: "packages/pricing", deps: ["@routeflow/types"] },
  { name: "@routeflow/api", dir: "apps/api", deps: ["@routeflow/types", "@routeflow/pricing"] },
  { name: "@routeflow/web", dir: "apps/web", deps: ["@routeflow/pricing"] },
];

test("changeKind names root-config, packages, a single app, several apps, other", () => {
  assert.equal(changeKind(["package.json"], true), "root-config");
  assert.equal(changeKind(["packages/types/a.ts", "apps/web/b.ts"], false), "packages");
  assert.equal(changeKind(["apps/web/a.ts", "docs/x.md"], false), "app:apps/web");
  assert.equal(changeKind(["apps/web/a.ts", "apps/api/b.ts"], false), "apps");
  assert.equal(changeKind(["tools/x.mjs"], false), "other");
});

test("switchedReplay: app-only runs that app, packages/* runs its dependents, root config runs everything", () => {
  const diffs = {
    web1: ["apps/web/src/a.tsx"],
    types1: ["packages/types/x.ts"],
    root1: ["turbo.json", "apps/web/a.ts"],
    gone: null,
  };
  const turbo = {
    web1: ["@routeflow/web"],
    types1: ["@routeflow/types", "@routeflow/pricing", "@routeflow/api", "@routeflow/web"],
    root1: ["@routeflow/web"],
  };
  const logs = [];
  const { rows, summary } = switchedReplay({
    shas: ["web1", "types1", "root1", "gone"],
    workspaces: SW_WS,
    diff: (s) => diffs[s],
    affected: (s) => turbo[s] ?? null,
    log: (m) => logs.push(m),
  });
  const by = Object.fromEntries(rows.filter((r) => !r.error).map((r) => [r.sha, r]));
  assert.deepEqual(by.web1.now, ["@routeflow/pricing", "@routeflow/web"]);
  assert.equal(by.web1.source, "turbo --affected + package.json walk");
  assert.deepEqual(by.types1.now, [
    "@routeflow/api",
    "@routeflow/pricing",
    "@routeflow/types",
    "@routeflow/web",
  ]);
  assert.equal(by.root1.mode, "full");
  assert.deepEqual(by.root1.now, ["ALL"]);
  assert.deepEqual(summary, {
    checked: 3,
    errors: 1,
    full: 1,
    turbo: 2,
    fellBack: 0,
    turboAdded: 0,
  });
  assert.match(logs.at(-1), /switched replay: 3 commits \(1 full, 2 scoped by turbo, 0 fell back/);
});
