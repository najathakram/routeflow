// node --test scripts/lib/verify-chain.test.mjs — the verify chain file, its runner and its selection (infra-l1).
// Fake steps and a fake clock only; the one real-process case spawns `node -e` children for a few hundred ms.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { importSpecifier } from "./read-trace.mjs";
import {
  TREE_TAG,
  chainAsText,
  classifyChange,
  effectiveVerify,
  formatTable,
  keepGoingFor,
  importClosure,
  parseChain,
  readClosure,
  readEffectiveVerify,
  readTargets,
  runChain,
  selectSteps,
  stepScript,
  uncoveredReads,
  widenPaths,
} from "./verify-chain.mjs";
import {
  REQUIRED_IDS,
  chainProblem,
  diffFiles,
  linkRefusal,
  linkedNodeModules,
} from "../verify-chain.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const realChain = () => parseChain(readFileSync(join(ROOT, "scripts", "verify-chain.txt"), "utf8"));
const ids = (sel) => sel.filter((s) => s.run).map((s) => s.step.id);

const FAKE = `# comment
lint | static |  | node lint.mjs
tool-a | selftest | scripts/tool-a.mjs;scripts/tool-a/ | node scripts/tool-a.self-test.mjs
always | selftest |  | node always.mjs
early | static,local-only,env:RF_VERIFY_MODE=fast |  | node early.mjs
`;

test("parseChain reads id, tags, env, paths and a command that itself contains the separator", () => {
  const [a, b, , d] = parseChain(FAKE + "pipe | static |  | echo a | sort\n");
  assert.equal(a.id, "lint");
  assert.deepEqual([...b.tags], ["selftest"]);
  assert.deepEqual(b.paths, ["scripts/tool-a.mjs", "scripts/tool-a/"]);
  assert.deepEqual(d.env, { RF_VERIFY_MODE: "fast" });
  assert.equal(parseChain(FAKE + "pipe | static |  | echo a | sort\n").at(-1).cmd, "echo a | sort");
});

test("parseChain refuses a duplicate id, a short line and a bad id (a typo never drops a step silently)", () => {
  assert.throws(() => parseChain(FAKE + "lint | static |  | node x.mjs\n"), /duplicate id lint/);
  assert.throws(() => parseChain("oops | static | node x.mjs\n"), /want "id \| tags/);
  assert.throws(() => parseChain("Bad_Id | static |  | node x\n"), /bad id/);
});

test("required steps are pinned by name, not by a count (item 3)", () => {
  const chain = realChain();
  const have = new Set(chain.map((s) => s.id));
  for (const id of [
    "check-git-hooks",
    "campaign-ledger-early",
    "verify-turbo-self-test",
    "verify-turbo-affected-self-test",
    "bugs-self-test",
    "plane-doctor-offline",
    "check-git-hooks-self-test",
    "verify-gate-self-test",
    "verify-chain-test",
  ])
    assert.ok(have.has(id), `required step ${id} is missing from scripts/verify-chain.txt`);
  assert.equal(REQUIRED_IDS.length, 61, "every step of the old 65-step line except the 4 bookends");
  assert.equal(chainProblem(chain), null);
});

// The CLI without the run-everything switches: under hosted CI (CI=true) `--list --files` would print
// "-- run all" on every line and the path-gate pins below would test nothing (they failed there).
const cliEnv = () => {
  const env = { ...process.env };
  for (const k of ["CI", "FULL_VERIFY", "RF_VERIFY_ALL"]) delete env[k];
  return env;
};
const cli = (...args) =>
  spawnSync(process.execPath, [join(ROOT, "scripts", "verify-chain.mjs"), ...args], {
    encoding: "utf8",
    cwd: ROOT,
    env: cliEnv(),
  });
const tmpChain = (text) => {
  const dir = mkdtempSync(join(tmpdir(), "vchain-"));
  const f = join(dir, "chain.txt");
  writeFileSync(f, text);
  return f;
};

test("M1: an empty chain file exits 1, even under --list", () => {
  const r = cli("--list", "--chain", tmpChain("# only comments\n"));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /has no steps/);
});

test("M1: a chain file missing one old step exits 1 and names it", () => {
  const text = readFileSync(join(ROOT, "scripts", "verify-chain.txt"), "utf8")
    .split("\n")
    .filter((l) => !l.startsWith("lane-idle-self-test |"))
    .join("\n");
  const r = cli("--list", "--chain", tmpChain(text));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /missing from the chain file: lane-idle-self-test$/m);
  assert.equal(cli("--list").status, 0);
});

test("L2: --files is refused without --list", () => {
  const r = cli("--files", "apps/x.ts");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--files is accepted only with --list/);
});

test("M2: a gated step runs when only a file its script imports changed; scripts/lib/ is a floor", () => {
  const files = {
    "scripts/t.self-test.mjs": 'import { a } from "./lib/x.mjs";\n',
    "scripts/lib/x.mjs": 'export { b } from "../../tools/deep/y.mjs";\nexport const a = 1;\n',
    "tools/deep/y.mjs": 'import "./lib/x.mjs";\nexport const b = 2;\n', // a cycle-free leaf with a dead import
  };
  const fs = {
    read: (p) => {
      if (!(p in files)) throw new Error("ENOENT");
      return files[p];
    },
    exists: (p) => p in files,
  };
  const [step, lost] = widenPaths(
    parseChain(
      "t | selftest | scripts/t.self-test.mjs | node scripts/t.self-test.mjs\n" +
        "gone | selftest | scripts/gone.mjs | node scripts/gone.self-test.mjs\n",
    ),
    fs,
  );
  assert.ok(step.paths.includes("scripts/lib/x.mjs") && step.paths.includes("tools/deep/y.mjs"));
  assert.ok(step.paths.includes("scripts/lib/"));
  assert.deepEqual(ids(selectSteps([step], { files: ["tools/deep/y.mjs"], env: {} })), ["t"]);
  assert.deepEqual(ids(selectSteps([step], { files: ["scripts/lib/other.mjs"], env: {} })), ["t"]);
  assert.deepEqual(ids(selectSteps([step], { files: ["apps/web/a.tsx"], env: {} })), []);
  assert.deepEqual(lost.paths, [], "an unreadable script loses its gate and always runs");
  assert.deepEqual(ids(selectSteps([lost], { files: ["apps/web/a.tsx"], env: {} })), ["gone"]);
});

test("M2: importClosure is cycle-safe and stepScript reads `node [--test] <file>` only", () => {
  const fs = {
    read: (p) =>
      ({ "a.mjs": 'import "./b.mjs";', "b.mjs": 'import "./a.mjs";' })[p] ??
      (() => {
        throw new Error("x");
      })(),
    exists: (p) => p === "a.mjs" || p === "b.mjs",
  };
  assert.deepEqual(importClosure("a.mjs", fs).sort(), ["a.mjs", "b.mjs"]);
  assert.equal(importClosure("missing.mjs", fs), null);
  assert.equal(stepScript("node --test scripts/a.test.mjs"), "scripts/a.test.mjs");
  assert.equal(stepScript("npm run plane:doctor -- --offline"), null);
});

test("M3: a change to only .claude/skills/plane/SKILL.md is code and runs the plane steps", () => {
  assert.equal(classifyChange([".claude/skills/plane/SKILL.md"]), "code");
  assert.equal(classifyChange(["README.md", "docs/x.md", ".claude/lessons/LESSONS.md"]), "docs");
  assert.equal(classifyChange(["apps/web/README.md"]), "code");
  const r = cli("--list", "--files", ".claude/skills/plane/SKILL.md");
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^RUN  plane-sync-self-test$/m);
});

test("R-422 L: a change to only .claude/skills/future-proof/SKILL.md runs stop-gate6-spec (it reads that file)", () => {
  const only = cli("--list", "--files", ".claude/skills/future-proof/SKILL.md");
  assert.equal(only.status, 0);
  assert.match(only.stdout, /^RUN  stop-gate6-spec$/m);
  const app = cli("--list", "--files", "apps/api/src/main.ts");
  assert.equal(app.status, 0);
  assert.doesNotMatch(app.stdout, /^RUN  stop-gate6-spec$/m);
});

test("package.json keeps the bookends app specs pin; the expanded chain has every old step in a valid order", () => {
  const v = readEffectiveVerify(ROOT);
  assert.ok(
    v.startsWith(
      "node scripts/campaign-check.mjs --freshness-only && node scripts/check-git-hooks.mjs && ",
    ),
  );
  assert.ok(v.endsWith("node scripts/campaign-check.mjs && node scripts/verify-gate.mjs commit"));
  const steps = v.split(" && ");
  const at = (c) => steps.indexOf(c);
  // cheap checks and every tool self-test run before the long suites (item 4)
  const turbo = at("node scripts/verify-turbo.mjs");
  assert.ok(turbo > 0);
  for (const s of realChain()) assert.ok(at(s.cmd) < turbo, `${s.id} must run before verify-turbo`);
  assert.ok(
    at("node scripts/campaign/bugs.mjs self-test") <
      at("node scripts/campaign/plane-sync.self-test.mjs"),
  );
  assert.ok(
    at("node scripts/campaign/plane-apply.self-test.mjs") < at("npm run plane:doctor -- --offline"),
  );
});

test("effectiveVerify leaves a fixture root (no chain file, plain && script) unchanged", () => {
  assert.equal(effectiveVerify(join(ROOT, "no-such-dir"), "node a && node b"), "node a && node b");
  assert.equal(chainAsText(parseChain(FAKE)).split(" && ").length, 4);
});

test("classifyChange: docs, ledger, both, code, unknown", () => {
  assert.equal(classifyChange(["docs/a.md", "README.md"]), "docs");
  assert.equal(classifyChange([".claude/campaign/status/F1.jsonl"]), "ledger");
  assert.equal(classifyChange(["docs/x.md", ".claude/campaign/status/F1.jsonl"]), "docs+ledger");
  assert.equal(classifyChange(["docs/x.md", "apps/web/a.tsx"]), "code");
  assert.equal(classifyChange(null), "unknown");
  assert.equal(classifyChange([]), "code");
});

test("an app-only diff skips path-scoped tool self-tests; a diff touching the tool runs it (item 5)", () => {
  const steps = parseChain(FAKE);
  assert.deepEqual(ids(selectSteps(steps, { files: ["apps/web/page.tsx"], env: {} })), [
    "lint",
    "always",
    "early",
  ]);
  assert.deepEqual(ids(selectSteps(steps, { files: ["scripts/tool-a/x.mjs"], env: {} })), [
    "lint",
    "tool-a",
    "always",
    "early",
  ]);
});

test("CI / FULL_VERIFY / RF_VERIFY_ALL / unknown diff run every self-test; local-only steps skip under CI and FULL_VERIFY", () => {
  const steps = parseChain(FAKE);
  const app = ["apps/web/page.tsx"];
  assert.deepEqual(ids(selectSteps(steps, { files: app, env: { CI: "true" } })), [
    "lint",
    "tool-a",
    "always",
  ]);
  assert.deepEqual(ids(selectSteps(steps, { files: app, env: { FULL_VERIFY: "1" } })), [
    "lint",
    "tool-a",
    "always",
  ]);
  assert.deepEqual(ids(selectSteps(steps, { files: app, env: { RF_VERIFY_ALL: "1" } })), [
    "lint",
    "tool-a",
    "always",
    "early",
  ]);
  assert.deepEqual(ids(selectSteps(steps, { files: null, env: {} })), [
    "lint",
    "tool-a",
    "always",
    "early",
  ]);
});

test("a docs-only or ledger-only change runs no tool self-test, only the static checks (item 6)", () => {
  const steps = parseChain(FAKE);
  assert.deepEqual(ids(selectSteps(steps, { files: ["docs/a.md"], env: {} })), ["lint", "early"]);
  assert.deepEqual(ids(selectSteps(steps, { files: [".claude/campaign/x.jsonl"], env: {} })), [
    "lint",
    "early",
  ]);
});

test("on the real chain: an app-only diff runs fewer steps than the full chain", () => {
  const chain = realChain();
  const app = ids(selectSteps(chain, { files: ["apps/web/src/app/page.tsx"], env: {} }));
  const all = ids(selectSteps(chain, { files: null, env: {} }));
  assert.equal(all.length, chain.length);
  assert.ok(app.length < all.length);
  assert.ok(app.includes("check-git-hooks") && !app.includes("plane-sync-self-test"));
  const docs = ids(selectSteps(chain, { files: ["docs/runbooks/x.md"], env: {} }));
  const tags = (id) => chain.find((s) => s.id === id).tags;
  assert.ok(docs.every((id) => tags(id).has("static") || tags(id).has(TREE_TAG)));
});

// ---- whole-tree steps are never path-gated (PR #4614 Verify run 46333160354) ----------------------------------
// registry-root.self-test.mjs git-greps the whole tracked tree, so a new file ANYWHERE (here scripts/lib/) can fail
// it. A step like that must never be skipped because the diff missed its declared paths. Every step that scans the
// whole tree is listed here by name, carries the `tree` tag, has no paths and runs for every kind of diff.
const WHOLE_TREE_IDS = ["registry-root-self-test", "scan-signatures"];

const realFs = {
  read: (rel) => readFileSync(join(ROOT, rel), "utf8"),
  exists: (rel) => existsSync(join(ROOT, rel)),
  isFile: (rel) => {
    try {
      return lstatSync(join(ROOT, rel)).isFile();
    } catch {
      return false;
    }
  },
  isDir: (rel) => {
    try {
      return lstatSync(join(ROOT, rel)).isDirectory();
    } catch {
      return false;
    }
  },
};

test("C2: readTargets names join(ROOT, ...) and quoted repo paths, not URLs, node: modules or computed joins", () => {
  const text = [
    'const a = readFileSync(join(ROOT, ".husky", "pre-push"), "utf8");',
    'const b = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));',
    'spawnSync("node", ["scripts/campaign-check.mjs"]);',
    'const c = path.resolve(here, "tool.mjs");',
    'import x from "node:fs"; const u = "https://example.com/a.json";',
    'readFileSync(join(ROOT, "scripts", name));',
  ].join("\n");
  const got = readTargets(text);
  for (const want of [".husky/pre-push", "package.json", "scripts/campaign-check.mjs", "tool.mjs"])
    assert.ok(got.includes(want), want);
  for (const not of ["node:fs", "https://example.com/a.json", "scripts"])
    assert.ok(!got.includes(not), not);
});

test("C2: widenPaths adds the data files the static scan names (a floor; the runtime trace is the guard)", () => {
  const files = {
    "scripts/t.self-test.mjs":
      'const T = path.resolve(here, "t.mjs");\nreadFileSync(join(ROOT, "data", "in.json"));\n',
    "scripts/t.mjs": 'const cfg = readFileSync(join(ROOT, "conf", "c.txt"), "utf8");\n',
    "data/in.json": "{}",
    "conf/c.txt": "x",
  };
  const fs = {
    read: (p) => {
      if (!(p in files)) throw new Error("ENOENT");
      return files[p];
    },
    exists: (p) => p in files,
    isFile: (p) => p in files,
  };
  const [raw] = parseChain(
    "t | selftest | scripts/t.self-test.mjs | node scripts/t.self-test.mjs\n",
  );
  assert.deepEqual(readClosure("scripts/t.self-test.mjs", fs), [
    "conf/c.txt",
    "data/in.json",
    "scripts/t.mjs",
    "scripts/t.self-test.mjs",
  ]);
  assert.deepEqual(uncoveredReads(raw, fs), ["conf/c.txt", "data/in.json", "scripts/t.mjs"]);
  assert.deepEqual(
    ids(selectSteps([raw], { files: ["conf/c.txt"], env: {} })),
    [],
    "red: the bare scope misses it",
  );
  const [step] = widenPaths([raw], fs);
  assert.deepEqual(uncoveredReads(step, fs), []);
  assert.deepEqual(ids(selectSteps([step], { files: ["conf/c.txt"], env: {} })), ["t"]);
  assert.deepEqual(ids(selectSteps([step], { files: ["apps/web/a.tsx"], env: {} })), []);
});

// The guard (R-497 HIGH-2): a RUNTIME trace, not the static scan that also widens the paths. These rows run their script
// under scripts/lib/read-trace.mjs, which fails the step when the run reads a repo path its widened paths do not cover.
const TRACED = [
  "entitlement-sweep-self-test",
  "verify-gate-self-test",
  "verify-turbo-affected-self-test",
];
const TRACER_PATH = join(ROOT, "scripts", "lib", "read-trace.mjs");
// R-520 HIGH: `--import` takes a URL or a relative specifier; an absolute Windows path ("C:\\...") is read as scheme "c:".
const TRACER = importSpecifier(TRACER_PATH);

test("C2: the scoped C2 rows run under the read tracer, skip an app-only diff, and verify-turbo's real-repo half is unscoped", () => {
  const chain = widenPaths(realChain(), realFs);
  const byId = (id) => chain.find((s) => s.id === id);
  for (const id of TRACED) {
    const s = byId(id);
    assert.ok(s?.paths.length > 0, `${id} is path-scoped`);
    assert.match(
      s.cmd,
      /^node --import \.\/scripts\/lib\/read-trace\.mjs /,
      `${id} runs under the tracer`,
    );
    assert.equal(s.env.RF_READ_TRACE_ROW, id, `${id} names itself to the tracer`);
  }
  // Any row that runs under the tracer must name itself, or the exit check fails on "no step".
  for (const s of chain.filter((x) => /read-trace\.mjs/.test(x.cmd)))
    assert.equal(s.env.RF_READ_TRACE_ROW, s.id, `${s.id} names itself to the tracer`);
  // HIGH-1: the real-repo half walks apps/ and packages/ (workspace graph, -script specs, FS12), so it runs always.
  assert.deepEqual(byId("verify-turbo-self-test").paths, []);
  const ran = (files) => ids(selectSteps(chain, { files, env: {} }));
  const appOnly = ran(["apps/web/app/(dashboard)/products/tier-ladder-wiring.static.test.ts"]);
  for (const id of TRACED) assert.ok(!appOnly.includes(id), `${id} skips an app-only diff`);
  assert.ok(
    appOnly.includes("verify-turbo-self-test"),
    "the reviewer's FS12 probe runs the real-repo half",
  );
  assert.ok(ran(["scripts/entitlement-sweep.mjs"]).includes("entitlement-sweep-self-test"));
  assert.ok(ran(["scripts/lib/verify-scope.mjs"]).includes("verify-turbo-affected-self-test"));
  assert.ok(ran([".husky/pre-push"]).includes("verify-gate-self-test"));
  assert.ok(ran(["scripts/lib/verify-result.mjs"]).includes("verify-gate-self-test"));
});

test("C2 R-520 HIGH: the tracer is preloaded by file URL, never by a raw path (a Windows C:\\ path is a URL scheme)", () => {
  assert.match(TRACER, /^file:\/\/\//, "the test spawns preload by file URL");
  // Why a raw path fails on Windows: "C:\\..." parses as a URL whose scheme is "c:", which --import refuses.
  assert.equal(new URL("C:\\r\\scripts\\lib\\read-trace.mjs").protocol, "c:");
  // The Windows form, built here on any OS where node:url can (Node >= 22 takes { windows: true }; CI's Node 20 cannot).
  const win = (f) => pathToFileURL(f, { windows: true });
  if (win("C:\\a").href === "file:///C:/a")
    assert.equal(
      importSpecifier("C:\\r\\scripts\\lib\\read-trace.mjs", win),
      "file:///C:/r/scripts/lib/read-trace.mjs",
    );
  // Every --import this file spawns goes through importSpecifier, not a bare join().
  const self = readFileSync(fileURLToPath(import.meta.url), "utf8");
  assert.ok(!/"--import",\s*join\(/.test(self), "no spawn passes --import a raw joined path");
});

test("C2 R-520 MED: the tracer's temp dir comes from os.tmpdir(), so a run with TMPDIR unset still works", () => {
  const src = readFileSync(TRACER_PATH, "utf8");
  assert.ok(!/process\.env\.TMPDIR/.test(src), "no TMPDIR-or-/tmp fallback (Windows has neither)");
  assert.match(src, /os\.tmpdir\(\)/);
  const ok = tracedRun('import "node:fs";\n', "scripts/t.mjs", {}, ["TMPDIR", "TEMP", "TMP"]);
  assert.equal(ok.status, 0, ok.err);
});

// A scratch repo with one scoped row and a script; returns the traced run's { status, err }.
function tracedRun(script, paths, extra = {}, unset = []) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "read-trace-")));
  const files = {
    "scripts/verify-chain.txt": `t | selftest | ${paths} | node --import ./scripts/lib/read-trace.mjs scripts/t.mjs\n`,
    "scripts/t.mjs": script,
    "docs/adr/0001-a.md": "# a\n",
    "apps/web/page.tsx": "x\n",
    ...extra,
  };
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  const env = { ...process.env, RF_READ_TRACE_ROW: "t", RF_READ_TRACE_ROOT: dir };
  delete env.RF_READ_TRACE_FILE;
  delete env.NODE_OPTIONS;
  for (const k of unset) delete env[k];
  const r = spawnSync(process.execPath, ["--import", TRACER, join(dir, "scripts", "t.mjs")], {
    cwd: dir,
    encoding: "utf8",
    env,
  });
  return { status: r.status, err: r.stderr };
}
const ADR_PROBE = [
  'import { readFileSync } from "node:fs";',
  'import { join } from "node:path";',
  "const ROOT = process.cwd();",
  'const name = ["0001", "a.md"].join("-");',
  'readFileSync(join(ROOT, "docs", "adr", name), "utf8");',
  "",
].join("\n");

test('C2 HIGH-2 probe: a computed join(ROOT, "docs", "adr", name) read outside the scope goes RED and is named', () => {
  // The static scan cannot see this read (the name is computed), so the scope passes it; the runtime trace does not.
  assert.ok(
    !readTargets(ADR_PROBE).some((t) => t.startsWith("docs/adr/0001")),
    "invisible to the static scan",
  );
  const red = tracedRun(ADR_PROBE, "scripts/t.mjs");
  assert.equal(red.status, 1, red.err);
  assert.match(red.err, /read-trace \(t\): 1 path\(s\)/);
  assert.match(red.err, /^ {2}docs\/adr\/0001-a\.md$/m);
  const green = tracedRun(ADR_PROBE, "scripts/t.mjs;docs/adr/");
  assert.equal(green.status, 0, green.err);
});

test("C2 tracer: a directory walk needs a dir/ entry, a node child's reads are traced, a failing script keeps its status", () => {
  const walk =
    'import { readdirSync } from "node:fs";\nreaddirSync(process.cwd() + "/apps/web");\n';
  const dirRed = tracedRun(walk, "scripts/t.mjs;apps/web/page.tsx");
  assert.equal(dirRed.status, 1, dirRed.err);
  assert.match(dirRed.err, /apps\/web\/ \(directory read\)/);
  assert.equal(tracedRun(walk, "scripts/t.mjs;apps/web/").status, 0);
  const child = [
    'import { spawnSync } from "node:child_process";',
    // Computed names, so the static scan cannot widen the scope to them: only the trace sees them.
    'spawnSync(process.execPath, [["scripts", "c.mjs"].join("/")], { stdio: "inherit" });',
    "",
  ].join("\n");
  const kid = {
    "scripts/c.mjs":
      'import { readFileSync } from "node:fs";\nreadFileSync(["apps", "web", "page.tsx"].join("/"));\n',
  };
  const childRed = tracedRun(child, "scripts/t.mjs", kid);
  assert.equal(childRed.status, 1, childRed.err);
  assert.match(childRed.err, /^ {2}apps\/web\/page\.tsx$/m);
  assert.equal(tracedRun(child, "scripts/t.mjs;apps/web/page.tsx", kid).status, 0);
  assert.equal(
    tracedRun("process.exit(3);\n", "scripts/t.mjs").status,
    3,
    "a red script stays red",
  );
  const unnamed = tracedRun("\n", "scripts/t.mjs");
  assert.equal(unnamed.status, 0);
});

test("C2 MED-1 / LOW-1: a readdir/glob/walk over join(ROOT, ...) widens to the directory; a cap throws and the row runs always", () => {
  const got = readTargets(
    // Assembled, so this file's own text does not widen verify-chain-test to apps/api/src/.
    [
      "readdir",
      'Sync(join(ROOT, "apps", "api", "src"));\nwalk',
      'Files(join(ROOT, "packages"));\n',
    ].join(""),
  );
  assert.ok(got.includes("apps/api/src/") && got.includes("packages/"), JSON.stringify(got));
  assert.ok(
    !readTargets('const WS = ["apps/web/", "packages/ui/"];\n').some((t) => t.endsWith("/")),
    "a quoted prefix is not a read",
  );
  const files = {
    "scripts/t.self-test.mjs": 'readdirSync(join(ROOT, "fix", "d"));\nimport "./a.mjs";\n',
    "scripts/a.mjs": 'import "./b.mjs";\n',
    "scripts/b.mjs": "",
  };
  const fs = {
    read: (p) => {
      if (!(p in files)) throw new Error("ENOENT");
      return files[p];
    },
    exists: (p) => p in files,
    isFile: (p) => p in files,
    isDir: (p) => p === "fix/d",
  };
  assert.ok(readClosure("scripts/t.self-test.mjs", fs).includes("fix/d/"));
  const [raw] = parseChain(
    "t | selftest | scripts/t.self-test.mjs | node scripts/t.self-test.mjs\n",
  );
  const [step] = widenPaths([raw], fs);
  assert.ok(step.paths.includes("fix/d/"));
  assert.deepEqual(ids(selectSteps([step], { files: ["fix/d/new.json"], env: {} })), ["t"]);
  assert.throws(() => importClosure("scripts/t.self-test.mjs", fs, 1), /import depth passes 1/);
  assert.throws(() => readClosure("scripts/t.self-test.mjs", fs, 0), /more than 0 scripts/);
  // widenPaths turns a cap hit into "always run", never a silent partial scope.
  const deep = { ...files };
  for (let i = 0; i < 12; i++) deep[`scripts/d${i}.mjs`] = `import "./d${i + 1}.mjs";\n`;
  deep["scripts/d12.mjs"] = "";
  deep["scripts/t.self-test.mjs"] = 'import "./d0.mjs";\n';
  const dfs = {
    ...fs,
    read: (p) => {
      if (!(p in deep)) throw new Error("ENOENT");
      return deep[p];
    },
    exists: (p) => p in deep,
    isFile: (p) => p in deep,
  };
  assert.deepEqual(widenPaths([raw], dfs)[0].paths, []);
});

test("parseChain refuses paths on a tree step; a tree selftest runs even on a docs-only / ledger-only diff", () => {
  assert.throws(
    () => parseChain("t | selftest,tree | scripts/t.mjs | node scripts/t.mjs\n"),
    /tagged "tree".*takes no paths/,
  );
  const steps = parseChain(FAKE + "scan | selftest,tree |  | node scan.mjs\n");
  for (const f of ["docs/a.json", ".claude/lessons/_meta.json", ".claude/campaign/x.jsonl"])
    assert.ok(ids(selectSteps(steps, { files: [f], env: {} })).includes("scan"), f);
});

test("every whole-tree step is tagged tree, has no paths and runs for an apps-only, scripts/lib-only, docs-only and ledger-only diff", () => {
  const chain = widenPaths(realChain(), realFs);
  const tagged = chain.filter((s) => s.tags.has(TREE_TAG)).map((s) => s.id);
  assert.deepEqual(
    tagged.sort(),
    [...WHOLE_TREE_IDS].sort(),
    "tree-tagged steps == WHOLE_TREE_IDS",
  );
  for (const id of WHOLE_TREE_IDS) {
    const step = chain.find((s) => s.id === id);
    assert.ok(step, `${id} is in the chain`);
    assert.deepEqual(step.paths, [], `${id} has no path scope`);
  }
  for (const files of [
    ["apps/web/src/app/page.tsx"],
    ["scripts/lib/some-new-helper.mjs"],
    ["docs/runbooks/x.json"],
    [".claude/campaign/status/F1.jsonl"],
  ]) {
    const ran = ids(selectSteps(chain, { files, env: {} }));
    for (const id of WHOLE_TREE_IDS) assert.ok(ran.includes(id), `${id} runs for ${files[0]}`);
  }
});

test("a step whose script (or anything it imports) git-greps / ls-files the whole tree must be in WHOLE_TREE_IDS", () => {
  // A git argv array starting with grep or ls-files that passes the repo root (a lone dot) as a pathspec.
  const WHOLE_TREE_ARGV = /\[\s*["'](?:grep|ls-files)["'][^\]]*["']\.["']/;
  const found = [];
  for (const step of realChain()) {
    const script = stepScript(step.cmd);
    const closure = script ? importClosure(script, realFs) : null;
    if (closure?.some((f) => WHOLE_TREE_ARGV.test(realFs.read(f)))) found.push(step.id);
  }
  assert.ok(found.includes("registry-root-self-test"), "the detector sees the known case");
  const missing = found.filter((id) => !WHOLE_TREE_IDS.includes(id));
  assert.deepEqual(missing, [], "tag these steps tree (no paths) and add them to WHOLE_TREE_IDS");
});

test("diffFiles: master, main and a detached HEAD mean 'run everything'", () => {
  for (const branch of ["master", "main", "HEAD", ""])
    assert.equal(diffFiles(ROOT, { branch, files: ["a"], env: {} }), null);
  assert.deepEqual(diffFiles(ROOT, { branch: "ci/x", files: ["a"], env: {} }), ["a"]);
});

test("runChain stops at the first failure with its exit code and prints the timing table (items 1-2)", () => {
  const steps = parseChain(FAKE);
  const sel = selectSteps(steps, { files: null, env: {} });
  let t = 0;
  const logs = [];
  const ran = [];
  const { code, results } = runChain(sel, {
    spawn: (s) => {
      ran.push(s.id);
      t += 1500;
      return s.id === "tool-a" ? 3 : 0;
    },
    now: () => t,
    log: (m) => logs.push(m),
  });
  assert.equal(code, 3);
  assert.deepEqual(ran, ["lint", "tool-a"]);
  assert.equal(results.at(-1).code, 3);
  const table = logs.at(-1);
  assert.match(table, /verify chain timing \(2 run, 0 skipped\)/);
  assert.match(table, /tool-a\s+1\.5s\s+FAILED exit 3/);
  assert.match(table, /TOTAL\s+3\.0s/);
});

test("runChain treats a killed step (null status) as a failure", () => {
  const sel = selectSteps(parseChain(FAKE), { files: null, env: {} });
  const { code } = runChain(sel, { spawn: () => null, log: () => {} });
  assert.equal(code, 1);
});

test("formatTable names skipped steps with their reason and the slowest steps", () => {
  const out = formatTable([
    { id: "a", skipped: false, ms: 125_000, code: 0 },
    { id: "b", skipped: true, why: "diff touches none of its paths", ms: 0 },
  ]);
  assert.match(out, /a\s+2m05s/);
  assert.match(out, /b\s+-\s+skipped: diff touches none of its paths/);
  assert.match(out, /slowest: a 2m05s/);
});

test("a planted static failure stops a real run in seconds, before any self-test (item 4 proof)", () => {
  const chain = `bad | static |  | node -e "process.exit(7)"
slow | selftest |  | node -e "setTimeout(()=>{},60000)"
`;
  const t0 = Date.now();
  const { code, results } = runChain(
    selectSteps(parseChain(chain), { files: ["apps/x.ts"], env: {} }),
    {
      spawn: (s) => spawnSync(s.cmd, { shell: true, stdio: "ignore" }).status,
      log: () => {},
    },
  );
  const ms = Date.now() - t0;
  assert.equal(code, 7);
  assert.equal(results.length, 1);
  assert.ok(ms < 180_000, `stopped after ${ms} ms`);
  console.log(`# planted static failure stopped the run after ${ms} ms`);
});

test("a linked node_modules is refused with a clear message (item 6)", () => {
  const fs = {
    list: (d) => (d.endsWith("apps") ? ["web"] : []),
    exists: () => true,
    lstat: (p) => ({ isSymbolicLink: () => p.includes("web") }),
  };
  const links = linkedNodeModules("/r", fs);
  assert.equal(links.length, 1);
  assert.match(linkRefusal(links), /refused\. node_modules is a link/);
  assert.equal(linkRefusal([]), null);
});

// ---- R2-B row 2: CI runs every step and lists ALL failures; a local push still stops at the first ----------

test("keepGoingFor: CI keeps going, a local run (and FULL_VERIFY without CI) stops at the first failure", () => {
  assert.equal(keepGoingFor({ CI: "true" }), true);
  assert.equal(keepGoingFor({ CI: "1" }), true);
  assert.equal(keepGoingFor({}), false);
  assert.equal(keepGoingFor({ CI: "" }), false);
  assert.equal(keepGoingFor({ FULL_VERIFY: "1" }), false);
  assert.equal(keepGoingFor({ RF_VERIFY_ALL: "1" }), false);
});

test("runChain keepGoing: every step runs, the list names ALL failures, exit is the first failure's code", () => {
  const chain = `a | static |  | a
b | static |  | b
c | static |  | c
d | static |  | d
`;
  const sel = selectSteps(parseChain(chain), { files: null, env: { CI: "true" } });
  const ran = [];
  const logs = [];
  const { code, results, failed } = runChain(sel, {
    spawn: (s) => {
      ran.push(s.id);
      return s.id === "b" ? 4 : s.id === "d" ? null : 0; // d is killed (null status)
    },
    log: (m) => logs.push(m),
    keepGoing: true,
  });
  assert.deepEqual(ran, ["a", "b", "c", "d"], "a failure must not stop a CI run");
  assert.equal(code, 4, "exit with the FIRST failed step's code");
  assert.deepEqual(failed, ["b", "d"]);
  assert.equal(results.length, 4);
  const all = logs.join("\n");
  assert.match(all, /verify-chain: 2 of 4 steps FAILED: b \(exit 4\), d \(exit 1\)/);
  assert.doesNotMatch(all, /later steps not run/);
  assert.match(
    logs.at(-1),
    /verify-chain: 2 of 4 steps FAILED/,
    "the failure list is the LAST line",
  );
});

test("runChain keepGoing with no failure exits 0 and prints no failure list", () => {
  const sel = selectSteps(parseChain(FAKE), { files: null, env: {} });
  const logs = [];
  const { code, failed } = runChain(sel, {
    spawn: () => 0,
    log: (m) => logs.push(m),
    keepGoing: true,
  });
  assert.equal(code, 0);
  assert.deepEqual(failed, []);
  assert.doesNotMatch(logs.join("\n"), /FAILED/);
});

test("runChain without keepGoing (a local push) still stops at the first failure and reports only it", () => {
  const sel = selectSteps(parseChain(FAKE), { files: null, env: {} });
  const ran = [];
  const { code, failed } = runChain(sel, {
    spawn: (s) => (ran.push(s.id), s.id === "lint" ? 2 : 3),
    log: () => {},
  });
  assert.equal(code, 2);
  assert.deepEqual(ran, ["lint"]);
  assert.deepEqual(failed, ["lint"]);
});

/** A chain file with every required id passing, plus two planted failures, for the real CLI. */
function cliChain() {
  const ok = 'node -e "process.exit(0)"';
  const lines = [`planted-one | static |  | node -e "process.exit(5)"`];
  for (const id of REQUIRED_IDS) lines.push(`${id} | static |  | ${ok}`);
  lines.push(`planted-two | static |  | node -e "process.exit(6)"`);
  const dir = mkdtempSync(join(tmpdir(), "r2b-chain-"));
  const file = join(dir, "chain.txt");
  writeFileSync(file, lines.join("\n") + "\n");
  return file;
}

const runCli = (file, env) =>
  spawnSync(process.execPath, [join(ROOT, "scripts", "verify-chain.mjs"), "--chain", file], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, CI: "", FULL_VERIFY: "", RF_VERIFY_ALL: "", ...env },
  });

test("the CLI under CI runs past a failure and ends with the list of every failed step", () => {
  const r = runCli(cliChain(), { CI: "true" });
  assert.equal(r.status, 5, r.stdout + r.stderr);
  assert.match(
    r.stdout,
    /verify-chain: 2 of \d+ steps FAILED: planted-one \(exit 5\), planted-two \(exit 6\)/,
  );
  assert.match(
    r.stdout,
    /> verify-chain: launch-once-self-test/,
    "steps after the first failure ran",
  );
});

test("the CLI on a local run stops at the first failure (unchanged push behaviour)", () => {
  const r = runCli(cliChain(), {});
  assert.equal(r.status, 5, r.stdout + r.stderr);
  assert.match(r.stdout, /step "planted-one" failed \(exit 5\); later steps not run/);
  assert.doesNotMatch(r.stdout, /> verify-chain: check-git-hooks/);
});
