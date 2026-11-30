#!/usr/bin/env node
/**
 * T1 (LT-3): the one reader of <repo>/.claude/pipeline/agent-log.jsonl (written by .claude/hooks/agent-log.mjs).
 *
 *   node .claude/skills/model-routing/scripts/agent-cost.mjs [--file <agent-log.jsonl>] [--days <n>]
 *
 * Prints one JSON summary: { agents, costed, share, totalUsd, rawSumUsd, overstatement, internal, legacy, days }.
 *
 * Rules, each pinned by agent-cost.test.mjs:
 *   - One agent is one (sessionId, agentId). A resumed agent writes one row per stop carrying its RUNNING total, so
 *     its cost is its highest row, never the sum of its rows. rawSumUsd is the naive sum, shown so the gap is visible.
 *   - A row with kind "internal", or an older row with agentType "" and nullReason "no transcript", is a harness call,
 *     not an agent: it is counted under `internal` and leaves the agent count.
 *   - A row with no `v` is the old global hook's (cost never known): counted under `legacy`, never priced.
 *   - share = agents with a cost / agents; null when there are no agents (never a vacuous 100%).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DAY_MS = 86_400_000;
const round2 = (n) => Math.round(n * 100) / 100;

/** Rows of a JSONL file; a line that does not parse is skipped, a missing file is []. */
export function readAgentLog(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const rows = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (r && typeof r === "object") rows.push(r);
    } catch {
      /* a torn line from a concurrent append */
    }
  }
  return rows;
}

export function isInternal(r) {
  if (r.kind === "internal") return true;
  return r.kind == null && r.agentType === "" && r.nullReason === "no transcript";
}

/** Pure. `days` keeps rows whose ts is within that many days of nowMs. */
export function summarizeAgentCosts(rows, { nowMs = Date.now(), days = null } = {}) {
  const since = days == null ? -Infinity : nowMs - days * DAY_MS;
  let legacy = 0;
  let internal = 0;
  let rawSum = 0;
  const best = new Map(); // key -> highest costUsd, or null when no row of it has a cost
  for (const r of Array.isArray(rows) ? rows : []) {
    const ts = Date.parse(r.ts ?? "");
    if (days != null && !(ts >= since)) continue;
    if (r.v == null) {
      legacy++;
      continue;
    }
    if (isInternal(r)) {
      internal++;
      continue;
    }
    const key = `${r.sessionId ?? "?"}\u0000${r.agentId ?? "?"}`;
    const cost = typeof r.costUsd === "number" && Number.isFinite(r.costUsd) ? r.costUsd : null;
    if (cost != null) rawSum += cost;
    const prev = best.has(key) ? best.get(key) : undefined;
    if (prev === undefined) best.set(key, cost);
    else if (cost != null && (prev == null || cost > prev)) best.set(key, cost);
  }
  const costs = [...best.values()];
  const costed = costs.filter((c) => c != null);
  const totalUsd = round2(costed.reduce((a, b) => a + b, 0));
  const rawSumUsd = round2(rawSum);
  return {
    agents: best.size,
    costed: costed.length,
    share: best.size ? round2(costed.length / best.size) : null,
    totalUsd,
    rawSumUsd,
    overstatement: totalUsd > 0 ? round2(rawSumUsd / totalUsd) : null,
    internal,
    legacy,
    days,
  };
}

function main(argv) {
  const arg = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const here = path.dirname(fileURLToPath(import.meta.url));
  const file = arg("--file") ?? path.resolve(here, "..", "..", "..", "pipeline", "agent-log.jsonl");
  const daysArg = arg("--days");
  const days = daysArg == null ? null : Number(daysArg);
  if (days != null && !(days > 0)) {
    console.error("usage: agent-cost.mjs [--file <agent-log.jsonl>] [--days <n>]");
    process.exit(2);
  }
  const summary = summarizeAgentCosts(readAgentLog(file), { days });
  console.log(JSON.stringify({ file, ...summary }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
