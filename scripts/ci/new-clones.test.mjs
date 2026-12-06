// node --test scripts/ci/new-clones.test.mjs
// Guard 2 (W-1741): new-clones.mjs reports clones a PR ADDS, never ones already on the base, never in tests.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scrubbedGitEnv } from "../lib/check-git-hooks.mjs";
import {
  annotation,
  check,
  isIgnored,
  isScannable,
  newCloneWarnings,
  parseAddedLines,
  summaryMarkdown,
} from "./new-clones.mjs";

const BS = String.fromCharCode(92);
const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "new-clones.mjs");

// A 10-line function body; `n` renames every identifier so the copy is a type-2 clone.
const body = (n) => `
export function summarize${n}(rows${n}: Array<{ qty: number; price: number; tag: string }>) {
  const totals${n}: Record<string, number> = {};
  let grand${n} = 0;
  for (const row${n} of rows${n}) {
    const line${n} = Math.round(row${n}.qty * row${n}.price * 100) / 100;
    totals${n}[row${n}.tag] = (totals${n}[row${n}.tag] ?? 0) + line${n};
    grand${n} += line${n};
  }
  return grand${n};
}
`;

const git = (cwd, ...args) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: scrubbedGitEnv() });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

/** A throwaway repo: branch `base` holds a.ts + b.ts (already a clone pair); HEAD adds `added`. */
function fixture(added) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "new-clones-fx-"));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@example.test");
  git(dir, "config", "user.name", "t");
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(path.join(dir, "src", "a.ts"), body("A"));
  fs.writeFileSync(path.join(dir, "src", "b.ts"), body("A"));
  git(dir, "add", "src");
  git(dir, "commit", "-q", "-m", "base");
  git(dir, "branch", "base");
  for (const [name, text] of Object.entries(added)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  git(dir, "add", "src");
  git(dir, "commit", "-q", "-m", "feature");
  return dir;
}
const run = (dir) => {
  const lines = [];
  const res = check({ cwd: dir, base: "base", log: (l) => lines.push(l) });
  return { ...res, lines };
};

test("a new clone (renamed identifiers) added by the PR is reported with a warning annotation", () => {
  const dir = fixture({ "src/c.ts": body("Z") });
  try {
    const { warnings, lines } = run(dir);
    const c = warnings.filter((w) => w.file === "src/c.ts");
    assert.ok(c.length >= 1, JSON.stringify([warnings, lines]));
    assert.match(c[0].otherFile, /^src\/[ab]\.ts$/);
    assert.ok(
      lines.some((l) => l.startsWith("::warning file=src/c.ts,line=")),
      lines.join("\n"),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a clone that already exists on the base is not reported (a.ts and b.ts)", () => {
  const dir = fixture({ "src/unrelated.ts": "export const one = 1;\n" });
  try {
    const { warnings } = run(dir);
    assert.deepEqual(warnings, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("clones in test, spec and e2e files are ignored", () => {
  const dir = fixture({
    "src/x.test.ts": body("T"),
    "src/y.spec.ts": body("S"),
    "src/e2e/z.ts": body("E"),
  });
  try {
    assert.deepEqual(run(dir).warnings, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the CLI exits 0 with a new clone, with no clone, and with a bad base ref", () => {
  const dir = fixture({ "src/c.ts": body("Z") });
  try {
    const go = (base) =>
      spawnSync(process.execPath, [SCRIPT, "--base", base], {
        cwd: dir,
        encoding: "utf8",
        env: { ...scrubbedGitEnv(), GITHUB_STEP_SUMMARY: "" },
      });
    const withClone = go("base");
    assert.equal(withClone.status, 0);
    assert.match(withClone.stdout, /Reuse check/);
    assert.equal(go("no-such-ref").status, 0);
    assert.match(go("no-such-ref").stdout, /skipped/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("newCloneWarnings keeps only clones whose side is mostly lines the PR added, in a non-ignored file", () => {
  const side = (name, start = 1, end = 20) => ({ name, start, end });
  const report = {
    duplicates: [
      {
        kind: "renamed",
        tokens: 90,
        firstFile: side(`src${BS}a.ts`),
        secondFile: side(`src${BS}c.ts`, 5, 25),
      },
      { firstFile: side("src/a.ts"), secondFile: side("src/old.ts", 1, 20) },
      { firstFile: side("src/a.ts"), secondFile: side("src/d.test.ts") },
      { firstFile: side("src/q.ts"), secondFile: side("src/r.ts") },
    ],
  };
  const w = newCloneWarnings(
    report,
    new Map([
      ["src/c.ts", new Set(Array.from({ length: 21 }, (_, i) => i + 5))],
      ["src/old.ts", new Set([1, 2, 3])], // 3 of 20 lines added: the clone was already there
      ["src/d.test.ts", new Set(Array.from({ length: 20 }, (_, i) => i + 1))],
    ]),
  );
  assert.equal(w.length, 1);
  assert.deepEqual(
    [w[0].file, w[0].line, w[0].endLine, w[0].otherFile, w[0].kind],
    ["src/c.ts", 5, 25, "src/a.ts", "renamed"],
  );
  assert.match(
    annotation(w[0]),
    /^::warning file=src\/c\.ts,line=5,endLine=25,title=Possible reinvention::/,
  );
  assert.match(summaryMarkdown(w), /\| `src\/c\.ts` \| 5-25 \| `src\/a\.ts:1` \| renamed \| 90 \|/);
  assert.match(summaryMarkdown([]), /No new clones/);
});

test("ignore rules: migrations, specs, tests, e2e, code-map, generated, d.ts", () => {
  for (const p of [
    "apps/api/prisma/migrations/2026_x/migration.sql",
    "apps/api/src/a.spec.ts",
    "apps/web/src/a.test.tsx",
    "apps/web/e2e/login.spec.ts",
    ".claude/code-map/api.ts",
    "apps/api/src/generated/x.ts",
    "apps/web/types.d.ts",
  ])
    assert.equal(isScannable(p), false, p);
  assert.equal(isScannable("apps/api/src/orders/orders.service.ts"), true);
  assert.equal(isScannable("apps/web/src/app/page.tsx"), true);
  assert.equal(isIgnored(`apps${BS}web${BS}e2e${BS}x.ts`), true);
});

test("parseAddedLines reads added line numbers from a -U0 diff and skips ignored files", () => {
  const diff = [
    "diff --git a/src/c.ts b/src/c.ts",
    "--- a/src/c.ts",
    "+++ b/src/c.ts",
    "@@ -3,0 +4,2 @@",
    "@@ -9 +11 @@",
    "+++ b/src/c.test.ts",
    "@@ -0,0 +1,5 @@",
    "+++ /dev/null",
  ].join(String.fromCharCode(10));
  const m = parseAddedLines(diff);
  assert.deepEqual([...m.keys()], ["src/c.ts"]);
  assert.deepEqual([...m.get("src/c.ts")], [4, 5, 11]);
});

test("a third copy of code that is already cloned on the base is still reported", () => {
  const dir = fixture({ "src/c.ts": body("A") });
  try {
    const { warnings } = run(dir);
    assert.ok(
      warnings.some((w) => w.file === "src/c.ts"),
      JSON.stringify(warnings),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
