// T1 (LT-3): the reader of <repo>/.claude/pipeline/agent-log.jsonl. A resumed agent writes one row per stop, each
// with its running total, so a sum of rows overstates; the reader takes each agent's highest row. Untyped stops with
// no transcript are internal calls and leave the agent count. Run: `node --test <this file>`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAgentLog, summarizeAgentCosts } from "./agent-cost.mjs";

const NOW = Date.parse("2026-11-30T06:00:00Z");
const HOUR = 3_600_000;
const at = (h) => new Date(NOW - h * HOUR).toISOString();
const row = (o) => ({
  v: 2,
  ts: at(1),
  sessionId: "s1",
  agentId: "a1",
  agentType: "general-purpose",
  costUsd: 1,
  tokens: 100,
  nullReason: null,
  ...o,
});

test("a resumed agent's running totals count once, at the highest row", () => {
  const s = summarizeAgentCosts(
    [row({ costUsd: 2.17 }), row({ costUsd: 6.3 }), row({ costUsd: 7.58 })],
    { nowMs: NOW },
  );
  assert.equal(s.agents, 1);
  assert.equal(s.costed, 1);
  assert.equal(s.totalUsd, 7.58);
  assert.equal(s.rawSumUsd, 16.05);
  assert.equal(s.overstatement, 2.12);
});

test("the same agent id in two sessions is two agents", () => {
  const s = summarizeAgentCosts([row({ sessionId: "s1" }), row({ sessionId: "s2", costUsd: 3 })], {
    nowMs: NOW,
  });
  assert.equal(s.agents, 2);
  assert.equal(s.totalUsd, 4);
});

test("internal calls leave the agent count: marked rows and the older unmarked shape", () => {
  const s = summarizeAgentCosts(
    [
      row({ agentId: "a1", costUsd: 1 }),
      row({ agentId: "i1", kind: "internal", agentType: "", costUsd: null, nullReason: "x" }),
      // rows written before the kind field: agent type "" and no transcript
      row({ agentId: "i2", agentType: "", costUsd: null, nullReason: "no transcript" }),
      // no type at all is not proof of an internal call: it stays an agent with no cost
      row({ agentId: "a3", agentType: null, costUsd: null, nullReason: "no transcript" }),
    ],
    { nowMs: NOW },
  );
  assert.equal(s.internal, 2);
  assert.equal(s.agents, 2);
  assert.equal(s.share, 0.5);
});

test("a typed agent with no cost stays in the count, so the share is honest", () => {
  const s = summarizeAgentCosts(
    [
      row({ agentId: "a1", costUsd: 1 }),
      row({ agentId: "a2", costUsd: null, nullReason: "no transcript" }),
      row({ agentId: "a2", costUsd: null, nullReason: "no transcript" }),
    ],
    { nowMs: NOW },
  );
  assert.equal(s.agents, 2);
  assert.equal(s.costed, 1);
  assert.equal(s.share, 0.5);
  assert.equal(s.totalUsd, 1);
});

test("rows of the old global hook (no v) are counted as legacy and never priced", () => {
  const s = summarizeAgentCosts(
    [{ ts: at(1), sessionId: "s1", agentType: "", tokens: null }, row({})],
    { nowMs: NOW },
  );
  assert.equal(s.legacy, 1);
  assert.equal(s.agents, 1);
});

test("--days keeps only rows inside the window", () => {
  const s = summarizeAgentCosts(
    [row({ agentId: "old", ts: at(24 * 8), costUsd: 50 }), row({ agentId: "new", costUsd: 2 })],
    { nowMs: NOW, days: 7 },
  );
  assert.equal(s.agents, 1);
  assert.equal(s.totalUsd, 2);
});

test("an empty log is zero agents and a null share, never 100%", () => {
  const s = summarizeAgentCosts([], { nowMs: NOW });
  assert.equal(s.agents, 0);
  assert.equal(s.share, null);
  assert.equal(s.totalUsd, 0);
});

test("readAgentLog skips lines that do not parse and a missing file is empty", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-cost-"));
  const f = join(dir, "agent-log.jsonl");
  writeFileSync(
    f,
    `${JSON.stringify(row({}))}\n{broken\n\n${JSON.stringify(row({ agentId: "a2" }))}\n`,
  );
  const rows = readAgentLog(f);
  assert.equal(rows.length, 2);
  assert.deepEqual(readAgentLog(join(dir, "missing.jsonl")), []);
});
