// node --test scripts/ci/new-clones.integration.mjs  (runs the real jscpd binary)
// Not named *.test.mjs on purpose: light-check has no `npm ci`, so only the pr-form job (which installs the pinned
// jscpd) runs this file. Missing jscpd FAILS here, never skips.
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
  JSCPD_JS,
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
export function summarize${n}(rows${n}: Array<{ qty: number; offset: number; tag: string }>) {
  const totals${n}: Record<string, number> = {};
  let grand${n} = 0;
  for (const row${n} of rows${n}) {
    const line${n} = row${n}.qty + row${n}.offset;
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

test("the pinned jscpd is installed (missing means fail, not skip)", () => {
  assert.ok(
    fs.existsSync(JSCPD_JS),
    "node_modules/jscpd is missing: install the pinned jscpd before this test",
  );
});

test("a new clone (renamed identifiers) added by the PR is reported with an error annotation", () => {
  const dir = fixture({ "src/c.ts": body("Z") });
  try {
    const { warnings, lines } = run(dir);
    const c = warnings.filter((w) => w.file === "src/c.ts");
    assert.ok(c.length >= 1, JSON.stringify([warnings, lines]));
    assert.match(c[0].otherFile, /^src\/[ab]\.ts$/);
    assert.ok(
      lines.some((l) => l.startsWith("::error file=src/c.ts,line=")),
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

test("the CLI blocks (exit 1) a new clone, passes it with a valid Reuse-Waiver trailer, and fails open on a bad base ref", () => {
  const dir = fixture({ "src/c.ts": body("Z") });
  try {
    const go = (base) =>
      spawnSync(process.execPath, [SCRIPT, "--base", base], {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...scrubbedGitEnv(),
          GITHUB_STEP_SUMMARY: "",
          GH_TOKEN: "",
          GITHUB_REPOSITORY: "",
          PR_NUMBER: "",
          PR_BODY: "",
          RF_AUDIT_LOG: path.join(dir, "audit.log"),
        },
      });
    const blocked = go("base");
    assert.equal(blocked.status, 1, blocked.stdout + blocked.stderr);
    assert.match(blocked.stdout, /::error file=src\/c\.ts/);
    assert.match(blocked.stdout, /Reuse-Waiver/);
    git(
      dir,
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "chore: waive",
      "-m",
      "Reuse-Waiver: second copy is deliberate, the first will be removed",
    );
    const waived = go("base");
    assert.equal(waived.status, 0, waived.stdout + waived.stderr);
    assert.match(
      fs.readFileSync(path.join(dir, "audit.log"), "utf8"),
      /^\d{4}-\d\d-\d\dT[\d:.]+Z \| \S+ \| [0-9a-f]+ \| docs-only=no \| reuse-waiver \(1 new clone\): second copy is deliberate, the first will be removed$/m,
    );
    assert.equal(go("no-such-ref").status, 0);
    assert.match(go("no-such-ref").stdout, /skipped/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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
