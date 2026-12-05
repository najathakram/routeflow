// graph-job.test.mjs: the graph-refresh fleet job and the canary's code-only denominator (12-01).
// Plain node --test, no install. The live check against the real graph is scripts/graph-canary.self-test.mjs.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";
import {
  STALE_RUN_MIN,
  alertFile,
  decide,
  machineOver,
  recordLostRun,
  runChild,
  slotState,
  staleReason,
  stateFile,
} from "./graph-job.mjs";
import { alertLines, opsProbe } from "./probe.mjs";
import { readGraphStamp, stampGraph } from "../lib/graph-stamp.mjs";

const require = createRequire(import.meta.url);
const core = require("../lib/graph-core.cjs");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "graph-job-"));
const NOW = Date.parse("2026-12-01T08:00:00Z");
const H = 3_600_000;
const idle = { queued: 0, held: 0, slots: 3 };
const busy = { queued: 4, held: 3, slots: 3 };
// a healthy graph: last full 2 h ago, last run ok
const base = {
  builtSha: "8fdcb57272",
  builtMode: "full",
  builtCanary: "pass",
  lastFullAtMs: NOW - 2 * H,
  lastExitCode: 0,
  lastFullStartMs: NOW - 2 * H,
  alert: null,
  running: null,
  now: NOW,
  slot: idle,
};

// ---- decide -------------------------------------------------------------------------------------

test("decide: any master move starts an INCREMENTAL refresh, even with the heavy slot busy", () => {
  assert.equal(decide({ ...base, behind: 0 }).launch, false);
  assert.match(decide({ ...base, behind: 0 }).line, /fresh/);
  for (const slot of [idle, busy]) {
    const d = decide({ ...base, behind: 1, slot });
    assert.equal(d.launch, true);
    assert.equal(d.mode, "incremental");
    assert.equal(d.ok, true);
  }
});

test("decide: an incremental obeys the heavy slot's machine caps and waits a tick when over", () => {
  const d = decide({ ...base, behind: 2, loadOver: "memory 81% > 75%" });
  assert.equal(d.launch, false);
  assert.equal(d.ok, true);
  assert.match(d.line, /master moved; incremental waits: machine memory 81% > 75%/);
  // the same holds for the incremental that runs while a full rebuild waits
  const old = { ...base, lastFullAtMs: NOW - 25 * H, lastFullStartMs: NOW - 25 * H };
  assert.equal(decide({ ...old, behind: 2, slot: busy, loadOver: "cpu 95% > 90%" }).launch, false);
  // a full rebuild is not sampled here: the heavy slot's own admission checks the load
  assert.equal(decide({ ...old, behind: 2, loadOver: "cpu 95% > 90%" }).mode, "full");
});

test("machineOver reads the heavy slot's max-cpu / max-mem files; a failed sample never blocks", async () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "max-cpu"), "90\n");
  fs.writeFileSync(path.join(dir, "max-mem"), "75\n");
  const at = (cpuPct, memPct) => async () => ({ cpuPct, memPct });
  assert.equal(await machineOver(dir, at(50, 60)), null);
  assert.equal(await machineOver(dir, at(50, 80)), "memory 80% > 75%");
  assert.equal(await machineOver(dir, at(95, 10)), "cpu 95% > 90%");
  assert.equal(
    await machineOver(dir, async () => {
      throw new Error("no sample");
    }),
    null,
  );
});

test("decide: a missing graph needs a FULL build", () => {
  const d = decide({ ...base, builtSha: null, behind: null, lastFullStartMs: null });
  assert.equal(d.launch, true);
  assert.equal(d.mode, "full");
});

test("decide: the nightly full rebuild runs once a day, only on an idle heavy slot", () => {
  const old = { ...base, lastFullAtMs: NOW - 25 * H, lastFullStartMs: NOW - 25 * H };
  const d = decide({ ...old, behind: 0 });
  assert.equal(d.mode, "full");
  assert.match(d.line, /last full rebuild 25 h ago/);
  // busy slot: no full; master did not move, so nothing at all
  assert.equal(decide({ ...old, behind: 0, slot: busy }).launch, false);
  // busy slot and master moved: incremental meanwhile
  const m = decide({ ...old, behind: 3, slot: busy });
  assert.equal(m.mode, "incremental");
  assert.match(m.line, /waiting for an idle heavy slot \(4 queued, 3\/3 held\), incremental now/);
  assert.equal(decide({ ...old, behind: 3, slot: { queued: 0, held: 2, slots: 3 } }).mode, "full");
});

test("decide: a failed incremental canary triggers a full rebuild", () => {
  const d = decide({ ...base, builtMode: "incremental", builtCanary: "blind", behind: 0 });
  assert.equal(d.mode, "full");
  assert.match(d.line, /incremental canary blind/);
  // a full build's own blind canary does not loop full rebuilds
  assert.equal(decide({ ...base, builtCanary: "blind", behind: 0 }).launch, false);
});

test("decide: after a failed run only a full rebuild retries, at most once per gap", () => {
  const failed = { ...base, lastExitCode: 1, behind: 5 };
  const d = decide({ ...failed, lastFullStartMs: NOW - 119 * 60_000 });
  assert.equal(d.launch, false);
  assert.match(d.line, /last full start 119 min ago \(gap 120\)/);
  assert.equal(decide({ ...failed, lastFullStartMs: NOW - 121 * 60_000 }).mode, "full");
  // no incremental retry loop every 5 min while the full one waits for the slot
  assert.equal(decide({ ...failed, lastFullStartMs: null, slot: busy }).launch, false);
});

test("decide: never overlaps a running refresh", () => {
  const d = decide({
    ...base,
    behind: 78,
    running: { pid: 7, startedAt: "x", mode: "incremental" },
  });
  assert.equal(d.launch, false);
  assert.match(d.line, /incremental running \(pid 7/);
});

test("staleReason: a dead pid with no result, or a live one past the age limit, is a lost run", () => {
  const st = (mode, minAgo) => ({
    pid: 41,
    mode,
    startedAt: new Date(NOW - minAgo * 60_000).toISOString(),
  });
  // a live, young run is really running
  assert.equal(staleReason(st("incremental", 5), NOW, true), null);
  // finished, or never started: nothing lost
  assert.equal(staleReason({ ...st("full", 900), finishedAt: "x" }, NOW, false), null);
  assert.equal(staleReason({}, NOW, false), null);
  // killed without a result (reboot): the pid is gone and no finishedAt was written
  assert.match(
    staleReason(st("incremental", 5), NOW, false),
    /pid 41 .*ended without recording a result/,
  );
  // a recycled Windows pid keeps "alive" true forever: the age limit per mode turns it stale
  const inc = STALE_RUN_MIN.incremental;
  assert.equal(staleReason(st("incremental", inc - 1), NOW, true), null);
  assert.match(
    staleReason(st("incremental", inc + 1), NOW, true),
    /still marked running after \d+ min .*recycled pid/,
  );
  const full = STALE_RUN_MIN.full;
  assert.equal(staleReason(st("full", full - 1), NOW, true), null);
  assert.match(staleReason(st("full", full + 1), NOW, true), /stale/);
  // an unreadable start time cannot prove a run young
  assert.match(
    staleReason({ pid: 41, mode: "incremental", startedAt: "junk" }, NOW, true),
    /stale/,
  );
});

test("recordLostRun: a lost run turns red (alert) and counts as a failed run, so a full rebuild follows", () => {
  const dir = tmp();
  const host = tmp();
  fs.writeFileSync(
    stateFile(dir),
    JSON.stringify({ pid: 41, mode: "incremental", startedAt: "s" }),
  );
  recordLostRun({ host, dir, reason: "run pid 41 ended without recording a result", now: NOW });
  assert.match(
    fs.readFileSync(alertFile(host), "utf8"),
    /graph-job: run pid 41 ended without recording a result/,
  );
  const st = JSON.parse(fs.readFileSync(stateFile(dir), "utf8"));
  assert.equal(st.exitCode, -1);
  assert.ok(st.finishedAt);
  assert.equal(st.pid, 41);
  // the next decide sees a failed run with an alert: red, and a full rebuild is due
  const d = decide({
    ...base,
    behind: 3,
    lastExitCode: st.exitCode,
    alert: fs.readFileSync(alertFile(host), "utf8"),
  });
  assert.equal(d.ok, false);
  assert.equal(d.mode, "full");
  // graph-refresh's own, more specific alert is kept
  fs.writeFileSync(alertFile(host), "update timed out\n");
  recordLostRun({ host, dir, reason: "r", now: NOW });
  assert.equal(fs.readFileSync(alertFile(host), "utf8"), "update timed out\n");
});

test("decide: a lost run seen on a dry run is red and named", () => {
  const d = decide({ ...base, behind: 0, lost: "run pid 41 ended without recording a result" });
  assert.equal(d.ok, false);
  assert.match(d.line, /LOST RUN: run pid 41 ended/);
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

test("runChild: incremental passes --incremental, full passes --min-behind 0", () => {
  const dir = tmp();
  const host = tmp();
  const seen = [];
  const run = (_node, args) => (seen.push(args.slice(1).join(" ")), { status: 0 });
  runChild({ host, mode: "incremental", dir, log: () => {}, run });
  runChild({ host, mode: "full", dir, log: () => {}, run });
  assert.match(seen[0], /--host .* --incremental --min-behind 1$/);
  assert.match(seen[1], /--host .* --min-behind 0$/);
  assert.equal(JSON.parse(fs.readFileSync(stateFile(dir), "utf8")).mode, "full");
});

test("runChild: a non-zero exit with no alert writes one; success records exit 0", () => {
  const dir = tmp();
  const host = tmp();
  fs.writeFileSync(stateFile(dir), JSON.stringify({ pid: 11, startedAt: "s" }));
  assert.equal(runChild({ host, dir, log: () => {}, run: () => ({ status: 2 }) }), 2);
  assert.match(fs.readFileSync(alertFile(host), "utf8"), /graph-refresh exited 2/);
  const st = JSON.parse(fs.readFileSync(stateFile(dir), "utf8"));
  assert.equal(st.exitCode, 2);
  assert.equal(st.pid, 11);
  assert.ok(st.finishedAt);
  assert.ok(Number.isInteger(st.durationMs));
  fs.rmSync(alertFile(host));
  assert.equal(runChild({ host, dir, log: () => {}, run: () => ({ status: 0 }) }), 0);
  assert.equal(fs.existsSync(alertFile(host)), false);
});

test("runChild keeps graph-refresh's own, more specific alert", () => {
  const dir = tmp();
  const host = tmp();
  fs.mkdirSync(path.join(host, "graphify-out"));
  fs.writeFileSync(alertFile(host), "update timed out\n");
  runChild({ host, dir, log: () => {}, run: () => ({ status: 1 }) });
  assert.equal(fs.readFileSync(alertFile(host), "utf8"), "update timed out\n");
});

test("graph-refresh: changedFiles lists the diff (deletions included); a git failure is null", () => {
  const ok = (_h, ...args) => {
    assert.deepEqual(args, ["diff", "--name-only", "--no-renames", "a1", "b2"]);
    return { ok: true, stdout: "apps/api/src/x.ts\nold/gone.ts\n\n" };
  };
  assert.deepEqual(core.changedFiles("h", "a1", "b2", ok), ["apps/api/src/x.ts", "old/gone.ts"]);
  assert.equal(
    core.changedFiles("h", "a1", "b2", () => ({ ok: false })),
    null,
  );
  assert.match(core.INCREMENTAL_PY, /_rebuild_code\(host, changed_paths=/);
});

// ---- ops-health shows the alert -------------------------------------------------------------------

test("ops probe: an alert file turns ops-health red and is quoted; a missing one is ignored", async () => {
  // a fresh snapshot, so only the alert file decides (ops-health also reds a stale board)
  const up = async () => ({
    json: async () => ({ ok: true, generatedAt: new Date().toISOString(), sources: {} }),
  });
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

test("stripCommentsAndStrings: regex literals are neither comments nor strings, and their text is not code", () => {
  const code = "getTierPrice(p)";
  // master read each of these as an open template, string or comment and hid the code after it
  for (const re of ["/[`]/", '/"/', "/'/", "/https?:\\/\\//", "/\\/*x/"]) {
    const src = `const re = ${re}; const v = ${code};\nconst w = ${code};`;
    const out = core.stripCommentsAndStrings(src);
    assert.equal(out.split("\n").length, 2, `line count kept for ${re}`);
    assert.equal(out.length, src.length, `length kept for ${re}`);
    assert.equal((out.match(/getTierPrice/g) || []).length, 2, `code after ${re} stays code`);
  }
  // regex text is not a call site; flags and the call after it are code
  assert.equal(core.mentionsInCode("if (/RequireAddon/i.test(s)) x();", "RequireAddon"), false);
  assert.equal(core.mentionsInCode("return /RequireAddon/.test(s);", "RequireAddon"), false);
  assert.equal(
    core.mentionsInCode("xs.filter((l) => /[/]RequireAddon/.test(l));", "RequireAddon"),
    false,
  );
  // division is not a regex
  assert.equal(
    core.mentionsInCode("const r = a / b; const s = c / getTierPrice(x);", "getTierPrice"),
    true,
  );
  assert.equal(core.mentionsInCode("const r = (a) / 2 / getTierPrice(y);", "getTierPrice"), true);
  assert.equal(core.mentionsInCode("const r = xs[0] / getTierPrice(y);", "getTierPrice"), true);
  // JSX self-closing and closing tags are not regex literals
  assert.equal(core.mentionsInCode("<br/> {getTierPrice(p)}", "getTierPrice"), true);
  assert.equal(core.mentionsInCode("<b>x</b>{getTierPrice(p)}", "getTierPrice"), true);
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

// ---- findPython survives a transient spawn failure (12-02) -------------------------------------------------
// 03:19Z: the 20-way graph build and four verifies had the box at its limit, the one `python -I -c import`
// probe failed to spawn (0xC0000142 class), findPython returned null, and the job wrote "graphify python not
// found" and a REFRESH-ALERT that kept ops-health RED for the next hour, with the python sitting where it
// always sits. The probe now retries, and a candidate that exists but never answered is named in the alert.
import { findPython, pythonProbe, PATIENT } from "../lib/graph-python.mjs";
import {
  aroundBuildMs,
  buildTimeoutMs,
  MCP_CALL_MS,
  patientProbeMs,
  STEP_TIMEOUT_MS,
  refreshRunMs,
  slotEnv,
  slotHoldMin,
  slotRun,
  staleRunMin,
} from "../lib/graph-limits.mjs";
import { DEFAULT_MAX_HOLD_MIN, parseMaxHoldMs } from "../lib/heavy-slot.mjs";

const PY = "C:/Users/admin/pipx/venvs/graphifyy/Scripts/python.exe";
const probeEnv = { GRAPHIFY_PY: PY };
const flaky = (failures) => {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    probe: () => ++calls > failures,
  };
};

test("findPython: a probe that fails once then answers still finds the python", () => {
  const p = flaky(1);
  const found = findPython(probeEnv, { exists: () => true, probe: p.probe, sleep: () => {} });
  assert.equal(found, PY);
  assert.equal(p.calls, 2);
});

test("findPython: two transient failures are still survived (three tries)", () => {
  const p = flaky(2);
  assert.equal(findPython(probeEnv, { exists: () => true, probe: p.probe, sleep: () => {} }), PY);
});

test("findPython: a probe that never answers gives up after the tries, null, no endless loop", () => {
  // only GRAPHIFY_PY exists: on Linux and macOS findPython also lists the pipx and uv venvs under $HOME,
  // and with exists() always true each of those would be probed three times as well (15 calls in CI)
  const p = flaky(99);
  const only = (x) => x === PY;
  assert.equal(findPython(probeEnv, { exists: only, probe: p.probe, sleep: () => {} }), null);
  assert.equal(p.calls, 3);
});

test("findPython: a missing file is never probed", () => {
  const p = flaky(0);
  assert.equal(
    findPython(probeEnv, { exists: () => false, probe: p.probe, sleep: () => {} }),
    null,
  );
  assert.equal(p.calls, 0);
});

test("findPython: waits between tries (a spawn that failed under load needs the box to breathe)", () => {
  const p = flaky(2);
  const naps = [];
  findPython(probeEnv, { exists: () => true, probe: p.probe, sleep: (ms) => naps.push(ms) });
  assert.equal(naps.length, 2);
  assert.ok(naps.every((n) => n >= 1000));
});

// ---- 12-02 12:11Z: the refresh waited for the box to cool, the box stayed at 98% CPU, three 30 s probes all
// timed out, "graphify python not found" went on the alert file, and the next try was two hours away. The
// unattended refresh job probes patiently (more tries, a longer probe, a longer nap); the interactive graph.mjs
// keeps the quick default.
test("findPython: the patient refresh settings survive four slow probes in a row", () => {
  const p = flaky(4);
  assert.equal(
    findPython(probeEnv, { exists: () => true, probe: p.probe, sleep: () => {}, ...PATIENT }),
    PY,
  );
  assert.equal(p.calls, 5);
});

test("findPython: the default stays three quick tries (interactive graph.mjs must not hang)", () => {
  const p = flaky(4);
  const only = (x) => x === PY; // Linux also lists pipx/uv venvs under $HOME: count the one candidate only
  assert.equal(findPython(probeEnv, { exists: only, probe: p.probe, sleep: () => {} }), null);
  assert.equal(p.calls, 3);
});

test("findPython: the probe gets the per-try timeout, patient 90 s and default 30 s", () => {
  const seen = [];
  const only = (x) => x === PY;
  findPython(probeEnv, { exists: only, probe: (py, ms) => (seen.push(ms), true), sleep: () => {} });
  findPython(probeEnv, {
    exists: only,
    probe: (py, ms) => (seen.push(ms), true),
    sleep: () => {},
    ...PATIENT,
  });
  assert.deepEqual(seen, [30_000, 90_000]);
});

test("findPython: patient naps are long enough for a loaded box to breathe", () => {
  const naps = [];
  findPython(probeEnv, {
    exists: () => true,
    probe: flaky(2).probe,
    sleep: (ms) => naps.push(ms),
    ...PATIENT,
  });
  assert.equal(naps.length, 2);
  assert.ok(naps.every((n) => n >= 10_000));
});

// ---- 12-02: a full rebuild of 10,740 files under load ran the whole 3600 s and was killed at the last step, so
// an hour of extraction bought nothing and the alert said "timed out". A full gets three hours; an incremental
// keeps one hour (it is 32 files, and an hour for that already means something is wrong).
test("buildTimeoutMs: full 3 h, incremental 1 h", () => {
  assert.equal(buildTimeoutMs(false), 3 * 3600 * 1000);
  assert.equal(buildTimeoutMs(true), 3600 * 1000);
});

test("pythonProbe: the real probe answers for a real python and says no for a missing one", () => {
  assert.equal(pythonProbe(process.execPath.replace(/node(\.exe)?$/i, "no-such-python")), false);
});

// ---- the served graph's own stamp (12-02): graph.json ends with "built_at_commit"; the MCP server reports it.
// An incremental refresh that rewrites no node left it at an old sha while BUILT_AT moved on, so every session
// was told "graph built at <old sha>: graph may be stale". stampGraph keeps the two equal without a rewrite.
const SHA_OLD = "9c0d484e8e2e908ef4fc8845b441206ed258d5db";
const SHA_NEW = "62ee771a50d622541483106db253fb0675bdb659";
function graphFile(tail) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "graph-stamp-"));
  const file = path.join(dir, "graph.json");
  const body = `{\n  "nodes": [${'{"id": "n"},'.repeat(200)}{"id": "z"}],\n  "hyperedges": []${tail}`;
  fs.writeFileSync(file, body);
  return file;
}

test("graph stamp: reads built_at_commit from the file's tail", () => {
  const file = graphFile(`,\n  "built_at_commit": "${SHA_OLD}"\n}`);
  assert.equal(readGraphStamp(file)?.sha, SHA_OLD);
});

test("graph stamp: no stamp (or not a 40-hex sha at the end) reads null", () => {
  assert.equal(readGraphStamp(graphFile("\n}")), null);
  assert.equal(readGraphStamp(graphFile(`,\n  "built_at_commit": "9c0d484"\n}`)), null);
  assert.equal(readGraphStamp(path.join(os.tmpdir(), "no-such-graph-stamp.json")), null);
});

test("graph stamp: stampGraph rewrites only the 40 sha bytes, same size, rest byte-identical", () => {
  const file = graphFile(`,\n  "built_at_commit": "${SHA_OLD}"\n}\n`);
  const before = fs.readFileSync(file, "utf8");
  assert.equal(stampGraph(file, SHA_NEW), "stamped");
  const after = fs.readFileSync(file, "utf8");
  assert.equal(after.length, before.length);
  assert.equal(after, before.replace(SHA_OLD, SHA_NEW));
  assert.equal(readGraphStamp(file).sha, SHA_NEW);
  JSON.parse(after);
});

test("graph stamp: the same sha is left alone (no write, so no server reload)", () => {
  const file = graphFile(`,\n  "built_at_commit": "${SHA_NEW}"\n}`);
  const old = new Date("2026-01-01T00:00:00Z");
  fs.utimesSync(file, old, old);
  assert.equal(stampGraph(file, SHA_NEW), "same");
  assert.equal(fs.statSync(file).mtimeMs, old.getTime());
});

test("graph stamp: a graph with no stamp is never edited, and a short sha is refused", () => {
  const file = graphFile("\n}");
  const before = fs.readFileSync(file, "utf8");
  assert.equal(stampGraph(file, SHA_NEW), "absent");
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.throws(() => stampGraph(file, "62ee771"), /40-hex/);
});

test("graph stamp: parseGraphStamp is pure and anchors on the closing brace", () => {
  const tail = `"hyperedges": [],\n  "built_at_commit": "${SHA_OLD}"\n}\n`;
  const m = core.parseGraphStamp(tail);
  assert.equal(m.sha, SHA_OLD);
  assert.equal(tail.slice(m.index, m.index + 40), SHA_OLD);
  assert.equal(core.parseGraphStamp(`"built_at_commit": "${SHA_OLD}", "nodes": []}`), null);
});

test("graph stamp: status says STALE only when the served stamp differs from BUILT_AT", () => {
  assert.equal(
    core.servedStampLine({ stamp: SHA_NEW, builtSha: SHA_NEW }),
    "served: @62ee771a5 (matches BUILT_AT)",
  );
  assert.match(
    core.servedStampLine({ stamp: SHA_OLD, builtSha: SHA_NEW }),
    /^graph STALE @9c0d484e8, use host: .*BUILT_AT 62ee771a5/,
  );
  assert.match(
    core.servedStampLine({ stamp: null, builtSha: SHA_NEW }),
    /no built_at_commit stamp/,
  );
});

// ---- R-1353 (12-03): a full refresh runs inside `heavy-slot.mjs run`, whose holder ends its job at the hold cap
// (default 90 min, exit 76). The 3 h build therefore needs the spawn to carry RF_HEAVY_SLOT_MAX_HOLD_MIN, and the
// cap must cover the patient probe as well. STALE_RUN_MIN must not close a run that is still inside its limits.
test("slotHoldMin: the hold cap covers the patient probe and the 3 h build, above the slot's 90 min default", () => {
  assert.equal(patientProbeMs(), 5 * 90_000 + 4 * 15_000);
  assert.ok(slotHoldMin() * 60_000 >= patientProbeMs() + buildTimeoutMs(false));
  assert.ok(slotHoldMin() > DEFAULT_MAX_HOLD_MIN);
  assert.ok(parseMaxHoldMs(slotEnv({}).RF_HEAVY_SLOT_MAX_HOLD_MIN) >= refreshRunMs(false));
});

test("slotEnv: sets the hold cap, keeps a larger one already set, replaces a smaller or junk one", () => {
  const need = String(slotHoldMin());
  assert.equal(slotEnv({ KEEP: "1" }).RF_HEAVY_SLOT_MAX_HOLD_MIN, need);
  assert.equal(slotEnv({ KEEP: "1" }).KEEP, "1");
  assert.equal(slotEnv({ RF_HEAVY_SLOT_MAX_HOLD_MIN: "600" }).RF_HEAVY_SLOT_MAX_HOLD_MIN, "600");
  assert.equal(slotEnv({ RF_HEAVY_SLOT_MAX_HOLD_MIN: "90" }).RF_HEAVY_SLOT_MAX_HOLD_MIN, need);
  assert.equal(slotEnv({ RF_HEAVY_SLOT_MAX_HOLD_MIN: "junk" }).RF_HEAVY_SLOT_MAX_HOLD_MIN, need);
});

test("slotRun: the full refresh runs in heavy-slot with the hold cap in its env (without it the 3 h build dies at 90 min)", () => {
  const calls = [];
  const spawn = (cmd, args, opts) => (calls.push({ cmd, args, opts }), { status: 0 });
  const r = slotRun({ heavySlot: "HS", self: "SELF", argv: ["--full"], env: { KEEP: "1" }, spawn });
  assert.equal(r.status, 0);
  assert.equal(calls.length, 1);
  const { args, opts } = calls[0];
  assert.deepEqual(args.slice(0, 5), ["HS", "run", "--label", "graph-refresh", "--"]);
  assert.deepEqual(args.slice(-3), ["SELF", "--full", "--in-slot"]);
  assert.equal(opts.env.RF_HEAVY_SLOT_MAX_HOLD_MIN, String(slotHoldMin()));
  assert.equal(opts.env.KEEP, "1");
  assert.ok(parseMaxHoldMs(opts.env.RF_HEAVY_SLOT_MAX_HOLD_MIN) >= refreshRunMs(false));
});

// R-1353 addendum: git fetch, git checkout and the canary each run under a 10 min hard timeout, so the worst full
// run is probe 8.5 + fetch 10 + checkout 10 + build 180 + canary 10 = 218.5 min before the server restart. A fixed
// 15 min allowance let a slow canary be killed before BUILT_AT was written.
test("aroundBuildMs: derived from the step timeouts, so the hold cap covers fetch + checkout + canary at their limits", () => {
  assert.equal(STEP_TIMEOUT_MS, 600_000);
  assert.equal(MCP_CALL_MS, 120_000);
  assert.ok(aroundBuildMs() >= 3 * STEP_TIMEOUT_MS + 3 * MCP_CALL_MS);
  assert.equal(refreshRunMs(false), patientProbeMs() + buildTimeoutMs(false) + aroundBuildMs());
  assert.ok(
    slotHoldMin() * 60_000 >= patientProbeMs() + 3 * STEP_TIMEOUT_MS + buildTimeoutMs(false),
  );
  assert.ok(slotHoldMin() >= 219); // the 218.5 min worst case, whole minutes
  assert.equal(STALE_RUN_MIN.full, 360);
});

test("STALE_RUN_MIN: an incremental may run its hour plus the probe; a full covers the slot hold plus a queue wait", () => {
  assert.ok(STALE_RUN_MIN.incremental * 60_000 >= buildTimeoutMs(true) + patientProbeMs());
  assert.ok(STALE_RUN_MIN.full >= slotHoldMin() + 60);
  assert.deepEqual(STALE_RUN_MIN, staleRunMin());
});
