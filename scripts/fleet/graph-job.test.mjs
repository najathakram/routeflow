// graph-job.test.mjs: the graph-refresh fleet job and the canary's code-only denominator (12-01).
// Plain node --test, no install. RF_GRAPH_LIVE=1 also runs the canary against the real graph host.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { alertFile, decide, runChild, slotState, stateFile } from "./graph-job.mjs";
import { alertLines, opsProbe } from "./probe.mjs";

const require = createRequire(import.meta.url);
const core = require("../lib/graph-core.cjs");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "graph-job-"));
const NOW = Date.parse("2026-12-01T08:00:00Z");
const idle = { queued: 0, held: 0, slots: 3 };
const base = {
  builtSha: "8fdcb57272",
  alert: null,
  running: null,
  lastStartMs: null,
  now: NOW,
  slot: idle,
};

// ---- decide -------------------------------------------------------------------------------------

test("decide: fresh under the threshold, due at it", () => {
  assert.equal(decide({ ...base, behind: 9 }).launch, false);
  assert.match(decide({ ...base, behind: 9 }).line, /fresh/);
  const d = decide({ ...base, behind: 10 });
  assert.equal(d.launch, true);
  assert.equal(d.ok, true);
});

test("decide: a missing graph is always due", () => {
  assert.equal(decide({ ...base, builtSha: null, behind: null }).launch, true);
});

test("decide: never more than once per gap, even after a failure", () => {
  const d = decide({ ...base, behind: 78, lastStartMs: NOW - 119 * 60_000 });
  assert.equal(d.launch, false);
  assert.match(d.line, /last start 119 min ago/);
  assert.equal(decide({ ...base, behind: 78, lastStartMs: NOW - 121 * 60_000 }).launch, true);
});

test("decide: waits while anything is queued or every slot is held (never delays a verify)", () => {
  assert.equal(
    decide({ ...base, behind: 78, slot: { queued: 1, held: 0, slots: 3 } }).launch,
    false,
  );
  assert.equal(
    decide({ ...base, behind: 78, slot: { queued: 0, held: 3, slots: 3 } }).launch,
    false,
  );
  assert.equal(
    decide({ ...base, behind: 78, slot: { queued: 0, held: 2, slots: 3 } }).launch,
    true,
  );
});

test("decide: never overlaps a running refresh", () => {
  const d = decide({ ...base, behind: 78, running: { pid: 7, startedAt: "x" } });
  assert.equal(d.launch, false);
  assert.match(d.line, /refresh running \(pid 7/);
});

test("decide: an alert on file is not ok and is shown, but a retry still starts when due", () => {
  const d = decide({ ...base, behind: 78, alert: "2026-12-01 update exited 1\nmore" });
  assert.equal(d.ok, false);
  assert.equal(d.launch, true);
  assert.match(d.line, /REFRESH-ALERT: 2026-12-01 update exited 1$/);
});

test("decide: an uncountable sha is not ok", () => {
  assert.equal(decide({ ...base, behind: null }).ok, false);
});

// ---- slot state, child ---------------------------------------------------------------------------

test("slotState reads queue tickets, held slot locks and the slots file", () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, "queue"));
  fs.writeFileSync(path.join(dir, "queue", "001796108181236-25828-bfba54.json"), "{}");
  fs.writeFileSync(path.join(dir, "slot-0.lock"), "{}");
  fs.writeFileSync(path.join(dir, "slots"), "3\n");
  assert.deepEqual(slotState(dir), { queued: 1, held: 1, slots: 3 });
  assert.deepEqual(slotState(path.join(dir, "missing")), { queued: 0, held: 0, slots: 1 });
});

test("runChild: a non-zero exit with no alert writes one; success records exit 0", () => {
  const dir = tmp();
  const host = tmp();
  fs.writeFileSync(stateFile(dir), JSON.stringify({ pid: 11, startedAt: "s" }));
  assert.equal(
    runChild({ host, minBehind: 10, dir, log: () => {}, run: () => ({ status: 2 }) }),
    2,
  );
  assert.match(fs.readFileSync(alertFile(host), "utf8"), /graph-refresh exited 2/);
  const st = JSON.parse(fs.readFileSync(stateFile(dir), "utf8"));
  assert.equal(st.exitCode, 2);
  assert.equal(st.pid, 11);
  assert.ok(st.finishedAt);
  fs.rmSync(alertFile(host));
  assert.equal(
    runChild({ host, minBehind: 10, dir, log: () => {}, run: () => ({ status: 0 }) }),
    0,
  );
  assert.equal(fs.existsSync(alertFile(host)), false);
});

test("runChild keeps graph-refresh's own, more specific alert", () => {
  const dir = tmp();
  const host = tmp();
  fs.mkdirSync(path.join(host, "graphify-out"));
  fs.writeFileSync(alertFile(host), "update timed out\n");
  runChild({ host, minBehind: 10, dir, log: () => {}, run: () => ({ status: 1 }) });
  assert.equal(fs.readFileSync(alertFile(host), "utf8"), "update timed out\n");
});

// ---- ops-health shows the alert -------------------------------------------------------------------

test("ops probe: an alert file turns ops-health red and is quoted; a missing one is ignored", async () => {
  const up = async () => ({ json: async () => ({ ok: true }) });
  const files = { "/h/graphify-out/REFRESH-ALERT.txt": "t update exited 1\n" };
  const read = (f) => {
    if (!(f in files)) throw new Error("ENOENT");
    return files[f];
  };
  const r = await opsProbe({
    url: "u",
    alerts: ["/h/graphify-out/REFRESH-ALERT.txt", "/nope"],
    fetchFn: up,
    read,
  });
  assert.equal(r.ok, false);
  assert.match(r.line, /ALERT REFRESH-ALERT.txt: t update exited 1/);
  assert.equal((await opsProbe({ url: "u", alerts: ["/nope"], fetchFn: up, read })).ok, true);
  assert.deepEqual(alertLines(["/nope"], read), []);
});

// ---- canary: code-only denominator ----------------------------------------------------------------

test("stripCommentsAndStrings drops comments and string text, keeps template expressions", () => {
  const src = [
    '// @RequireAddon("ocr") gate',
    "/* decrementStockForSale in a block */",
    "const a = 'getTierPrice'; const b = \"RequireAddon\";",
    "const t = `x ${getTierPrice(p, t)} RequireAddon`;",
    '@RequireAddon("crm") class C {}',
  ].join("\n");
  const out = core.stripCommentsAndStrings(src);
  assert.equal(out.includes("decrementStockForSale"), false);
  assert.equal(out.split("\n").length, 5, "line count kept");
  assert.equal(core.mentionsInCode(src, "getTierPrice"), true, "template ${} is code");
  assert.equal(
    core.mentionsInCode("// getTierPrice\nconst s = `getTierPrice`;", "getTierPrice"),
    false,
  );
  assert.equal(core.mentionsInCode("@RequireAddon('x')", "RequireAddon"), true);
  assert.equal(core.mentionsInCode("RequireAddonX()", "RequireAddon"), false, "whole word");
  assert.equal(core.mentionsInCode("const s = 'it\\'s RequireAddon';", "RequireAddon"), false);
});

test("canaryEligible: JS/TS source only, no specs, no test support", () => {
  assert.equal(core.canaryEligible("apps/api/src/crm/crm.controller.ts"), true);
  assert.equal(core.canaryEligible("apps/api/scripts/demo-seed.js"), true);
  assert.equal(core.canaryEligible("apps/api/prisma/schema/sales.prisma"), false);
  assert.equal(core.canaryEligible("apps/api/src/orders/testing/oversell-harness.ts"), false);
  assert.equal(core.canaryEligible("apps/web/x/__fixtures__/registry.fixtures.ts"), false);
  assert.equal(core.canaryEligible("apps/api/src/a.spec.ts"), false);
});

// The three canary symbols as they stood on 8fdcb5727 (BUILT_AT said recall 0.32 / 0.33 / 0.81, "blind").
const CASES = {
  RequireAddon: {
    both: {
      "apps/api/src/crm/crm.controller.ts": '@RequireAddon("crm")\nexport class CrmController {}',
    },
    grepOnly: {
      "apps/api/src/billing/addon.guard.ts":
        "/** Enforces @RequireAddon(key) */\nexport class AddonGuard {}",
      "apps/api/src/bookkeeping/bookkeeping.module.ts":
        '// the @RequireAddon("ocr") gate\nexport class M {}',
      "packages/types/index.ts": " * an any-of key on `@RequireAddon`\nexport type X = 1;",
    },
  },
  decrementStockForSale: {
    both: { "apps/api/src/orders/orders.service.ts": "await decrementStockForSale(tx, items);" },
    grepOnly: {
      "apps/api/prisma/schema/sales.prisma": "// locked stock section (decrementStockForSale)",
      "apps/api/src/orders/testing/oversell-harness.ts":
        "orderStock.decrementStockForSale as jest.Mock;",
      "packages/pricing/src/stock-pieces.ts":
        " * The order save (`decrementStockForSale`)\nexport const a = 1;",
    },
  },
  getTierPrice: {
    both: { "apps/web/lib/cart.ts": "const p = getTierPrice(product, tier);" },
    grepOnly: {
      "apps/mobile/lib/cart-line-state.ts": "// getTierPrice coerces + guards\nexport const z = 1;",
      "apps/api/scripts/demo-seed.js": "const tier = getTierPrice(p, customer.pricingTier);",
    },
  },
};

test("canary: comment, string and harness hits no longer count; a real code miss still does", () => {
  const views = Object.entries(CASES).map(([name, c]) => {
    const files = { ...c.both, ...c.grepOnly };
    const r = { symbol: name, both: Object.keys(c.both), grepOnly: Object.keys(c.grepOnly) };
    return core.canaryCodeView(r, name, (f) => files[f] ?? null);
  });
  const old = core.canaryVerdict(
    Object.entries(CASES).map(([name, c]) => ({
      symbol: name,
      both: Object.keys(c.both),
      grepOnly: Object.keys(c.grepOnly),
    })),
  );
  assert.equal(old.pass, false, "the old denominator reads blind");
  const v = core.canaryVerdict(views);
  const by = Object.fromEntries(v.per.map((p) => [p.symbol, p]));
  assert.equal(by.RequireAddon.recall, 1);
  assert.equal(by.decrementStockForSale.recall, 1);
  assert.equal(
    by.getTierPrice.recall,
    0.5,
    "a real code miss (demo-seed.js) still counts against it",
  );
  assert.equal(views[0].mentionOnly.length, 3, "dropped hits are reported, not hidden");
});

test("canary: a graph that misses real code call sites still reads blind", () => {
  const files = {
    "apps/api/src/a.controller.ts": '@RequireAddon("a") export class A {}',
    "apps/api/src/b.controller.ts": '@RequireAddon("b") export class B {}',
    "apps/api/src/c.controller.ts": '@RequireAddon("c") export class C {}',
  };
  const view = core.canaryCodeView(
    {
      symbol: "RequireAddon",
      both: ["apps/api/src/a.controller.ts"],
      grepOnly: Object.keys(files).slice(1),
    },
    "RequireAddon",
    (f) => files[f],
  );
  assert.equal(core.canaryVerdict([view]).pass, false);
});

test("canary: an unreadable file is kept (a read error never flatters recall)", () => {
  const view = core.canaryCodeView(
    { symbol: "X", both: [], grepOnly: ["apps/api/src/gone.ts"] },
    "X",
    () => null,
  );
  assert.deepEqual(view.grepOnly, ["apps/api/src/gone.ts"]);
});

// ---- live: the real graph host (opt-in; CI has no graph) -------------------------------------------

test(
  "live canary on the graph host passes for all three symbols",
  { skip: process.env.RF_GRAPH_LIVE !== "1" },
  () => {
    const host = process.env.GRAPHIFY_HOST || "C:/ClaudeCode/rf-mobile-release";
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
    const j = JSON.parse(r.stdout);
    for (const p of j.per) assert.ok(p.recall >= 0.8, `${p.symbol} recall ${p.recall}`);
    assert.equal(j.label, "pass");
  },
);
