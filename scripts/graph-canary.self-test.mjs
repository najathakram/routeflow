#!/usr/bin/env node
// graph-canary.self-test.mjs: proves the LIVE graph still finds the canary symbols' code call sites.
//
//   node scripts/graph-canary.self-test.mjs [--host <graph host dir>]
//
// Runs `scripts/graph.mjs canary --json` inside the graph host (GRAPHIFY_HOST, else C:/ClaudeCode/rf-mobile-release,
// else ~/code/rf-mobile-release) and asserts recall >= 80% for getTierPrice, RequireAddon and
// decrementStockForSale over grep's non-test CODE files (comment / string / harness hits are not counted;
// see canaryCodeView in scripts/lib/graph-core.cjs). Exit 0 pass, 1 blind, 0 with a SKIP line when this
// machine has no graph host (CI). The pure logic is pinned by scripts/fleet/graph-job.test.mjs.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const at = process.argv.indexOf("--host");
const host = [
  at >= 0 ? process.argv[at + 1] : null,
  process.env.GRAPHIFY_HOST,
  "C:/ClaudeCode/rf-mobile-release",
  path.join(os.homedir(), "code", "rf-mobile-release"),
].find((h) => h && fs.existsSync(path.join(h, "graphify-out", "graph.json")));
if (!host) {
  console.log("SKIP graph-canary: no graph host on this machine");
  process.exit(0);
}
const r = spawnSync(
  process.execPath,
  [path.join(ROOT, "scripts", "graph.mjs"), "canary", "--json"],
  {
    cwd: host,
    encoding: "utf8",
    env: {
      ...process.env,
      GRAPHIFY_GRAPH: path.join(host, "graphify-out", "graph.json"),
      GRAPHIFY_OFF: "",
    },
    timeout: 600_000,
    maxBuffer: 16 * 1024 * 1024,
  },
);
let j;
try {
  j = JSON.parse(r.stdout);
} catch {
  console.log(
    `FAIL graph-canary: no verdict (${(r.stderr || "no output").trim().split("\n").pop()})`,
  );
  process.exit(1);
}
const want = ["getTierPrice", "RequireAddon", "decrementStockForSale"];
let ok = j.label === "pass";
for (const name of want) {
  const p = j.per.find((x) => x.symbol === name);
  const pass = !!p && p.recall !== null && p.recall >= 0.8;
  ok &&= pass;
  console.log(
    `${pass ? "ok  " : "FAIL"} ${name}: ${p ? `${p.found}/${p.total} code files (${((p.recall ?? 0) * 100).toFixed(0)}%), ${p.mentionOnly} mention-only not counted${p.missed?.length ? `; missed ${p.missed.join(", ")}` : ""}` : "absent"}`,
  );
}
console.log(`${ok ? "PASS" : "FAIL"} graph-canary on ${host} (${j.note || "graph loaded"})`);
process.exit(ok ? 0 : 1);
