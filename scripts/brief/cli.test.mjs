// LT-4: the three CLIs, the shipped template and role cards, and the start-load hook.
// Plain `node --test scripts/brief/cli.test.mjs`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { main as briefMain } from "./brief.mjs";
import { main as digestMain } from "./ci-digest.mjs";
import { main as checkMain } from "./handback-check.mjs";
import { HANDBACK_FIELDS, HANDBACK_MAX_LINES } from "./lib.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..", "..");
const capture = () => {
  const out = [];
  return { out, log: (s) => out.push(String(s)), err: (s) => out.push(`ERR ${s}`) };
};

test("brief.mjs: two roles over one shared block share their first bytes exactly", () => {
  const dir = mkdtempSync(join(tmpdir(), "brief-cli-"));
  const item = join(dir, "item.md");
  writeFileSync(item, "Fix the thing in `scripts/brief/lib.mjs`.\n");
  const a = join(dir, "a.md");
  const b = join(dir, "b.md");
  const c1 = capture();
  assert.equal(briefMain(["--role", "builder", "--item", item, "--out", a], c1), 0);
  assert.equal(briefMain(["--role", "reviewer", "--item", item, "--out", b], capture()), 0);
  const shared = readFileSync(join(REPO, "scripts", "brief", "shared-block.md"), "utf8");
  const ta = readFileSync(a, "utf8");
  const tb = readFileSync(b, "utf8");
  assert.equal(ta.slice(0, shared.length), shared);
  assert.equal(tb.slice(0, shared.length), shared);
  assert.notEqual(ta, tb);
  const meta = JSON.parse(c1.out.at(-1));
  assert.equal(meta.sharedBytes, Buffer.byteLength(shared));
  assert.equal(meta.bytes, Buffer.byteLength(ta));
});

test("brief.mjs: an unknown role or a missing item is a usage error, never a partial brief", () => {
  const c = capture();
  assert.equal(briefMain(["--role", "wizard", "--item", "x"], c), 2);
  assert.equal(briefMain(["--role", "builder"], capture()), 2);
  assert.equal(briefMain(["--role", "../../etc", "--item", "x"], capture()), 2);
});

test("the shared block stays small and holds no date or item text", () => {
  const shared = readFileSync(join(REPO, "scripts", "brief", "shared-block.md"), "utf8");
  assert.ok(
    Buffer.byteLength(shared) <= 4096,
    `shared block is ${Buffer.byteLength(shared)} bytes`,
  );
  assert.ok(!/20\d\d-\d\d-\d\d/.test(shared), "no date in the shared block");
});

test("the hand-back template has exactly the checked fields, within 12 lines", () => {
  const t = readFileSync(join(REPO, "scripts", "brief", "handback-template.md"), "utf8").trimEnd();
  const lines = t.split("\n");
  assert.ok(lines.length <= HANDBACK_MAX_LINES);
  assert.deepEqual(
    lines.map((l) => l.split(":")[0]),
    HANDBACK_FIELDS,
  );
});

test("handback-check.mjs: exit 0 on a good report, 1 with each problem named", () => {
  const dir = mkdtempSync(join(tmpdir(), "handback-"));
  const good = join(dir, "good.md");
  writeFileSync(
    good,
    "Verdict: done\nSha: abc\nFiles: a\nTests: 3 passed, 0 failed\nRisks: none\nNext: PR\n",
  );
  assert.equal(checkMain([good], capture()), 0);
  const bad = join(dir, "bad.md");
  writeFileSync(bad, "Verdict: done\nTests: green\n");
  const c = capture();
  assert.equal(checkMain([bad], c), 1);
  assert.ok(c.out.some((l) => l.includes("missing field: Sha")));
  assert.ok(c.out.some((l) => l.includes("Tests line has no counts")));
  assert.equal(checkMain([], capture()), 2);
});

test("ci-digest.mjs: --run reads through the injected gh call; a non-numeric id is refused", () => {
  const c = capture();
  const calls = [];
  const run = (id) => {
    calls.push(id);
    return "Verify\tstep\t2026-11-30T00:00:00Z ✖ a case broke (1ms)\n";
  };
  assert.equal(digestMain(["--run", "46351977369"], { ...c, run }), 0);
  assert.deepEqual(calls, ["46351977369"]);
  assert.ok(c.out.join("\n").includes("✖ a case broke"));
  assert.equal(digestMain(["--run", "1;rm -rf /"], { ...capture(), run }), 2);
  assert.equal(digestMain([], capture()), 2);
  assert.equal(
    digestMain(["--run", "1"], {
      ...capture(),
      run: () => {
        throw new Error("gh: not found");
      },
    }),
    3,
  );
});

const hook = join(REPO, ".claude", "hooks", "start-load.mjs");
const runHook = (env, input = "{}") =>
  spawnSync(process.execPath, [hook], {
    input,
    encoding: "utf8",
    env: { ...process.env, CI: "", RF_START_LOAD: "", ...env },
  });

test("start-load hook: one line with the global file and the memory index for the payload's folder", () => {
  const home = mkdtempSync(join(tmpdir(), "start-home-"));
  mkdirSync(join(home, ".claude", "projects", "C--work-repo", "memory"), { recursive: true });
  writeFileSync(join(home, ".claude", "CLAUDE.md"), "g".repeat(2048));
  writeFileSync(
    join(home, ".claude", "projects", "C--work-repo", "memory", "MEMORY.md"),
    "m".repeat(1024),
  );
  const r = runHook({ RF_START_LOAD_HOME: home }, JSON.stringify({ cwd: "C:\\work\\repo" }));
  assert.equal(r.status, 0);
  const lines = r.stdout.trim().split("\n");
  assert.equal(lines.length, 1);
  assert.match(
    lines[0],
    /^\[start load\] [\d.]+ KB of standing rules: global CLAUDE\.md 2\.0 KB, /,
  );
  assert.match(lines[0], /memory index 1\.0 KB$/);
});

test("start-load hook: silent on CI, when off, and on a garbage payload it still exits 0", () => {
  assert.equal(runHook({ CI: "1" }).stdout, "");
  assert.equal(runHook({ RF_START_LOAD: "off" }).stdout, "");
  const g = runHook({}, "not json");
  assert.equal(g.status, 0);
});

// W-1955: the builder card and the lead's template carry the three mandatory sections; the reviewer card and the
// template carry the variation-map paste and the two exact gate lines (what gate-delta.jq counts).
test("W-1955: builder, reviewer and lead templates carry the mandatory sections and exact gate lines", () => {
  const read = (...p) => readFileSync(join(REPO, ...p), "utf8");
  const builder = read("scripts", "brief", "roles", "builder.md");
  const reviewer = read("scripts", "brief", "roles", "reviewer.md");
  const templates = read(".claude", "skills", "fleet-lead", "references", "TEMPLATES.md");
  for (const h of ["## Step 0 (KNOW)", "## Variation map", "## Test per row"]) {
    assert.ok(builder.includes(h), `builder card: ${h}`);
    assert.ok(templates.includes(h), `TEMPLATES.md: ${h}`);
  }
  assert.match(builder, /graph\.mjs radius/);
  assert.match(builder, /entry point x role x undo \/ repeat \/ twice x phone width/);
  const VERDICT = "VERDICT R-#### · seat X · #N at <40-sha> · PASS|FAIL";
  const BETA = "BETA · #N at <40-sha> · PASS|FAIL";
  for (const [name, text] of [
    ["reviewer card", reviewer],
    ["TEMPLATES.md", templates],
  ]) {
    assert.ok(text.includes(VERDICT), `${name}: the exact VERDICT line`);
    assert.ok(text.includes(BETA), `${name}: the exact BETA line`);
    assert.match(text, /Variation map/, `${name}: pastes the map`);
  }
});
