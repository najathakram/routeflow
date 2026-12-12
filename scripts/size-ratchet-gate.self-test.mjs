#!/usr/bin/env node
// Self-test for scripts/size-ratchet-gate.mjs (the pre-push size-ratchet gate, #2865).
// Wired into `npm run verify`. Exit 0 when every check passes, 1 otherwise.
//
// The planted-file cases build a throwaway tree under .size-ratchet-selftest/ (gitignored) that holds
// verbatim copies of the gate, apps/api's jest config + tsconfig and the REAL size-ratchet.spec.ts, plus
// the 22 tracked files at planted line counts. The gate computes its root from its own location and the
// spec from its own __dirname, so the copies check the fixture tree with no seam in either file. It sits
// inside the repo (not os.tmpdir()) only so jest and ts-jest resolve from the repo's node_modules.
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scrubbedGitEnv } from "./lib/check-git-hooks.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GATE = "scripts/size-ratchet-gate.mjs";
const SPEC = "apps/api/src/common/size-ratchet.spec.ts";
let failed = 0;
const ok = (name, cond, detail = "") => {
  console.log(`${cond ? "  ok  " : "  FAIL"} ${name}${cond ? "" : ` ${detail}`}`);
  if (!cond) failed += 1;
};
const read = (rel) =>
  existsSync(path.join(ROOT, rel)) ? readFileSync(path.join(ROOT, rel), "utf8") : null;

// ── S1: the hook runs the gate, unconditionally, before anything that can end the hook early ──
const hook = (read(".husky/pre-push") ?? "").split(/\r?\n/);
const at = (re) => hook.findIndex((l) => re.test(l));
const gateLine = at(
  /^printf '%s\\n' "\$refs" \| node scripts\/size-ratchet-gate\.mjs \|\| exit 1$/,
);
ok(
  "S1 .husky/pre-push runs the gate at top level, git's pre-push refs on stdin, `|| exit 1`",
  gateLine >= 0,
);
for (const [label, re] of [
  ["the SKIP_VERIFY hatch", /^if \[ "\$SKIP_VERIFY" = "1" \]/],
  ["the verified-tree fast path", /already passed 'npm run verify'/],
  [
    "the verify gate (W-1045 replaced the bare `npm run verify`)",
    /^node scripts\/verify-gate\.mjs run\b/,
  ],
]) {
  const i = at(re);
  ok(
    `S1 ...before ${label}`,
    gateLine >= 0 && i > gateLine,
    `(gate line ${gateLine}, ${label} line ${i})`,
  );
}

// ── S2: no escape hatch — the gate reads no environment variable and takes no argument ──
const gateSrc = read(GATE);
ok(`S2 ${GATE} exists`, gateSrc !== null);
ok(
  "S2 the gate reads no process.env (no SKIP path)",
  gateSrc !== null && !/process\.env/.test(gateSrc),
);
ok(
  "S2 the gate reads no process.argv (no flag can narrow it)",
  gateSrc !== null && !/process\.argv/.test(gateSrc),
);

// ── S3-S5: planted trees ──
const spec = read(SPEC);
const headroom = Number(/const HEADROOM = (\d+);/.exec(spec)?.[1]);
const block = /const BASELINE: Record<string, number> = \{([\s\S]*?)\n\};/.exec(spec)?.[1] ?? "";
const baseline = [...block.matchAll(/^\s*"([^"]+)":\s*(\d+),/gm)].map((m) => [m[1], Number(m[2])]);
const VICTIM = "apps/mobile/components/NewOrderScreen.tsx";
ok(
  "S3 parsed HEADROOM and the 23 BASELINE rows from the spec",
  headroom > 0 && baseline.length === 23,
  `(headroom ${headroom}, rows ${baseline.length})`,
);
ok(
  `S3 ${VICTIM} is tracked by the ratchet`,
  baseline.some(([rel]) => rel === VICTIM),
);

const FIXTURES = path.join(ROOT, ".size-ratchet-selftest");
const lines = (n) => "x\n".repeat(n);
const planted = [];
function plant(name, { over = null, dropSpec = false } = {}) {
  const dir = path.join(FIXTURES, `${process.pid}-${name}`);
  planted.push(dir);
  const put = (rel, text) => {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
  };
  const copy = (rel) => {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    copyFileSync(path.join(ROOT, rel), path.join(dir, rel));
  };
  for (const rel of [
    GATE,
    "scripts/lib/docs-only.mjs",
    "apps/api/package.json",
    "apps/api/jest.repo-truth.config.js",
    // package.json's jest.setupFiles (SA-1547 F1) must exist in the planted tree
    "apps/api/jest.setup-stripe-key.cjs",
    // the lane config derives its spec list from this (cross-workspace-lane.spec.ts)
    "scripts/lib/cross-workspace-specs.cjs",
    "apps/api/tsconfig.json",
  ]) {
    copy(rel);
  }
  // W-1959: the gate wants a node_modules at the tree root; empty is enough (jest still resolves by walking up).
  mkdirSync(path.join(dir, "node_modules"), { recursive: true });
  if (!dropSpec) copy(SPEC);
  for (const [rel, base] of baseline) put(rel, lines(base + headroom + (rel === over ? 1 : 0)));
  return dir;
}
function gate(dir) {
  const r = spawnSync(process.execPath, [path.join(dir, GATE)], {
    cwd: dir,
    encoding: "utf8",
    env: scrubbedGitEnv(),
  });
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}`, error: r.error };
}

try {
  if (gateSrc !== null && baseline.length === 23 && headroom > 0) {
    const atCap = gate(plant("at-cap"));
    ok(
      "S3 every tracked file exactly at baseline + headroom -> gate passes",
      atCap.status === 0,
      `(exit ${atCap.status})\n${atCap.out.slice(-1500)}`,
    );

    const over = gate(plant("over", { over: VICTIM }));
    ok(
      `S4 ${VICTIM} planted at cap + 1 -> gate fails`,
      over.status !== 0 && over.status !== null,
      `(exit ${over.status})`,
    );
    ok(
      "S4 ...and names the file and its line count",
      over.out.includes(`${VICTIM} grew to`),
      `\n${over.out.slice(-1500)}`,
    );

    const noSpec = gate(plant("no-spec", { dropSpec: true }));
    ok(
      "S5 spec missing -> gate fails, never a silent pass",
      noSpec.status !== 0 && noSpec.status !== null,
      `(exit ${noSpec.status})\n${noSpec.out.slice(-800)}`,
    );
  }
} finally {
  // Only this run's trees: a concurrent run in the same checkout owns its own <pid>-* dirs.
  for (const dir of planted) rmSync(dir, { recursive: true, force: true });
  try {
    rmdirSync(FIXTURES); // only when empty
  } catch {}
}
// ── S6-S9: the docs-only exemption (lead 2026-12-01: a fresh tree with no install could not push bookkeeping). A
// throwaway git repo OUTSIDE the checkout, so jest cannot resolve from any node_modules: only the exemption passes.
const fresh = mkdtempSync(path.join(tmpdir(), "rf-ratchet-docs-"));
try {
  const git = (...a) =>
    spawnSync("git", a, { cwd: fresh, encoding: "utf8", env: scrubbedGitEnv() }).stdout.trim();
  const put = (rel, text) => {
    mkdirSync(path.dirname(path.join(fresh, rel)), { recursive: true });
    writeFileSync(path.join(fresh, rel), text);
  };
  for (const rel of [GATE, "scripts/lib/docs-only.mjs", SPEC, "apps/api/package.json"])
    put(rel, read(rel) ?? "");
  git("init", "-q", "-b", "master");
  const commit = (rel, msg) => {
    put(rel, `${msg}\n`);
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", msg);
    return git("rev-parse", "HEAD");
  };
  const base = commit("README.md", "base");
  git("update-ref", "refs/remotes/origin/master", base);
  const docs = commit(".claude/lessons/LESSONS.md", "docs");
  const code = commit("apps/api/src/x.ts", "code");
  const Z = "0".repeat(40);
  const run = (stdin) =>
    spawnSync(process.execPath, [path.join(fresh, GATE)], {
      cwd: fresh,
      input: stdin,
      encoding: "utf8",
      env: scrubbedGitEnv(),
    });
  const line = (sha, remote = Z) => `refs/heads/b ${sha} refs/heads/b ${remote}\n`;
  const d = run(line(docs));
  ok(
    "S6 a docs-only push (new branch, vs origin/master) from a tree with NO node_modules passes, saying why",
    d.status === 0 && /docs-only push/.test(d.stdout),
    `(exit ${d.status}) ${d.stdout}${d.stderr}`,
  );
  const c = run(line(code, docs));
  ok(
    "S7 a code push from the same tree still runs jest (so it fails here, with no install)",
    c.status !== 0 && /no install \(node_modules missing\)/.test(c.stderr),
    `(exit ${c.status}) ${c.stdout}${c.stderr}`,
  );
  const mixed = run(line(docs) + line(code, docs));
  ok(
    "S8 one docs-only ref plus one code ref is NOT docs-only: jest runs",
    mixed.status !== 0 && /no install \(node_modules missing\)/.test(mixed.stderr),
    `(exit ${mixed.status})`,
  );
  // S10 (W-1959): a non-docs push from a tree with no node_modules exits 1 with ONE clear line naming the fix.
  const noInstall = run(line(code, docs));
  const errLines = noInstall.stderr.split(/\r?\n/).filter(Boolean);
  ok(
    "S10 a code push from a tree with no install: exit 1, ONE tree-install line on stderr, no stack",
    noInstall.status === 1 &&
      errLines.length === 1 &&
      errLines[0] ===
        `size-ratchet gate: this tree has no install (node_modules missing); run \`node scripts/tree-install.mjs --tree ${realpathSync(fresh)}\` and push again.` &&
      !/\n\s+at /.test(noInstall.stderr) &&
      !/npm ci/.test(noInstall.stderr),
    `(exit ${noInstall.status}) ${noInstall.stderr}`,
  );
  git("update-ref", "-d", "refs/remotes/origin/master");
  const unknown = run(line(docs, "f".repeat(40)));
  const empty = run("");
  ok(
    "S9 fails closed: an uncomputable diff (unknown remote sha, no origin/master) or empty stdin runs jest",
    [unknown, empty].every(
      (r) => r.status !== 0 && /no install \(node_modules missing\)/.test(r.stderr),
    ),
    `(exit ${unknown.status} / ${empty.status})`,
  );
} finally {
  rmSync(fresh, { recursive: true, force: true });
}

ok(
  "cleanup: this run's planted trees removed",
  planted.every((dir) => !existsSync(dir)),
);

console.log(
  failed
    ? `\nsize-ratchet-gate self-test: ${failed} FAILED`
    : "\nsize-ratchet-gate self-test: all passed",
);
process.exit(failed ? 1 : 0);
