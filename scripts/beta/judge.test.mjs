import { test } from "node:test";
import assert from "node:assert/strict";
import { assertJudgeModel, mechanicalFailures, judge } from "./judge.mjs";
import { BETA_JUDGE_MODEL } from "./config.mjs";

test("11 model guard: Sonnet and Haiku only", () => {
  assert.throws(() => assertJudgeModel("claude-opus-5-5"), /Haiku or Sonnet/);
  assert.throws(() => assertJudgeModel("claude-fable-5-2"), /Haiku or Sonnet/);
  assert.doesNotThrow(() => assertJudgeModel("claude-sonnet-5-5"));
  assert.doesNotThrow(() => assertJudgeModel("claude-haiku-5-5"));
  assert.doesNotThrow(() => assertJudgeModel("haiku"));
  assert.throws(() => assertJudgeModel("opus"), /Haiku or Sonnet/);
  // the judge runs through Claude Code, so it is named by the alias: always the newest (W-2933).
  assert.equal(BETA_JUDGE_MODEL, "sonnet");
  assert.doesNotThrow(() => assertJudgeModel(BETA_JUDGE_MODEL));
});
test("12 a mechanical failure is a FAIL with no model call", () => {
  let called = 0;
  const flow = [
    {
      row: "r",
      width: 390,
      step: "goto",
      ok: true,
      consoleErrors: [],
      failedRequests: [{ status: 500, url: "/api/x" }],
    },
  ];
  assert.equal(mechanicalFailures(flow).length, 1);
  const r = judge({
    flow,
    manifest: { rows: ["r"] },
    dir: "d",
    spawn: () => {
      called++;
    },
  });
  assert.equal(r.verdict, "FAIL");
  assert.equal(called, 0);
});
test("a missing row in the flow log is a FAIL, never a skip", () => {
  const flow = [
    { row: "a", width: 1440, step: "goto", ok: true, consoleErrors: [], failedRequests: [] },
  ];
  assert.equal(
    judge({
      flow,
      manifest: { rows: ["a", "b"] },
      dir: "d",
      spawn: () => {
        throw new Error("no");
      },
    }).verdict,
    "FAIL",
  );
});
test("bad JSON gets one retry, then FAIL; good JSON passes through", () => {
  const ok = [
    { row: "a", width: 1440, step: "goto", ok: true, consoleErrors: [], failedRequests: [] },
  ];
  const m = { rows: ["a"] };
  let n = 0;
  assert.equal(
    judge({
      flow: ok,
      manifest: m,
      dir: "d",
      spawn: () => {
        n++;
        return "not json";
      },
    }).verdict,
    "FAIL",
  );
  assert.equal(n, 2);
  const good = judge({
    flow: ok,
    manifest: m,
    dir: "d",
    spawn: () => JSON.stringify({ verdict: "PASS", findings: [] }),
  });
  assert.equal(good.verdict, "PASS");
});
test("a manifest with no rows is a FAIL with no model call", () => {
  let called = 0;
  const r = judge({
    flow: [],
    manifest: { rows: [] },
    dir: "d",
    spawn: () => {
      called++;
      return JSON.stringify({ verdict: "PASS", findings: [] });
    },
  });
  assert.equal(r.verdict, "FAIL");
  assert.equal(r.findings[0].text, "no rows to judge: nothing was captured");
  assert.equal(called, 0);
});
