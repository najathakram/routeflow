// node --test scripts/verify-affected-replay.test.mjs — the affected-scope replay (infra-l1 item 8), git and turbo faked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { replay, scopeMisses, summarize, turboTestPackages } from "./verify-affected-replay.mjs";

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
    if (args.includes("--filter=...[aaa^...aaa]"))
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
