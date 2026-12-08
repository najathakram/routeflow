// path-filters.mjs: a path-filtered workflow must start whenever a file its tests read changes
// (OPPORTUNITIES row 5, 2026-11-30). On 2026-11-29 tools/ops-monitor/test/hooks-sync.test.mjs read
// .claude/settings.json, tool-tests.yml did not watch that file, a PR changed it, and master went red
// with no check running (#4617 -> #4625). path-filters.test.mjs runs `uncoveredReads` over the real
// repo and fails naming the test, the file it reads and the workflows that run it.
//
// The scan is text-based (no parser package; tool-tests installs none). Per file it finds:
//   - constants derived from the test's own location (`import.meta.url` / `__dirname`), and from each
//     other, then every `join|resolve(CONST, "a", "b")` and `new URL("../x", import.meta.url)`;
//   - whole repo paths written as string literals (".claude/settings.json") that exist in the repo;
//   - relative import specifiers ("../lib/x.mjs").
// A call with a non-literal segment (`join(REPO, ".claude", "hooks", name)`) counts as a read of the
// directory it names so far. Every repo module a test reaches is scanned the same way, transitively
// (R-442: desk.test.mjs -> merge-desk.mjs -> review-tier.mjs -> scripts/lib/risk-paths.mjs).
// Out of scope here: control.yml (apps/control/test/ci-workflow.spec.ts already pins its paths) and
// db-migrations.yml (jest DB specs; its paths are curated per file).

import { execFileSync } from "node:child_process";
import path from "node:path";
import { scrubbedGitEnv } from "../lib/check-git-hooks.mjs";

/** `exists` for the read scans: true only for a git-tracked file, or a directory holding one. A file
 *  git does not track (gitignored local-assets/, scratch files) can never start a workflow, so it is
 *  not a read; CI has none of them, so counting them made the scan differ per machine (W-1858). */
export function trackedExists(root) {
  const files = new Set();
  const dirs = new Set();
  const out = execFileSync("git", ["ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
    env: scrubbedGitEnv(),
    maxBuffer: 256 * 1024 * 1024,
  });
  for (const f of out.split("\0").filter(Boolean)) {
    files.add(f);
    for (
      let d = path.posix.dirname(f);
      d !== "." && d !== "/" && !dirs.has(d);
      d = path.posix.dirname(d)
    ) {
      dirs.add(d);
    }
  }
  return (rel) => {
    const r = String(rel).replace(/\\/g, "/").replace(/\/+$/, "");
    return files.has(r) || dirs.has(r);
  };
}

/** Which tests each path-filtered workflow runs. `evidence` must appear in the workflow's code, so this
 *  table cannot drift from what the workflow really runs. `tests` are git pathspec globs. */
export const TEST_SETS = {
  "tool-tests.yml": [
    {
      evidence: "node tools/ops-monitor/test/run-all.mjs",
      tests: ["tools/ops-monitor/test/*.test.mjs"],
    },
    {
      evidence: "node scripts/ci/run-self-tests.mjs tools scripts/fleet",
      tests: ["tools/**/*.self-test.mjs", "scripts/fleet/**/*.self-test.mjs"],
    },
    {
      evidence: "'scripts/fleet/*.test.mjs' 'scripts/ci/*.test.mjs'",
      tests: ["scripts/fleet/*.test.mjs", "scripts/ci/*.test.mjs"],
    },
    {
      evidence: "'scripts/beta/*.test.mjs'",
      tests: ["scripts/beta/*.test.mjs"],
    },
    {
      evidence: "'.claude/hooks/*.test.mjs')",
      tests: [".claude/hooks/*.test.mjs"],
    },
  ],
  "light-check.yml": [
    {
      evidence: "'.claude/hooks/*.test.mjs' 'scripts/fleet/*.test.mjs' 'scripts/ci/*.test.mjs'",
      tests: [".claude/hooks/*.test.mjs", "scripts/fleet/*.test.mjs", "scripts/ci/*.test.mjs"],
    },
  ],
};

/** GitHub's `paths:` glob semantics (the same rules as ci-workflow.spec.ts): `**` crosses directories
 *  (`**\/` also matches none), `*` stays inside one segment, `?` is one non-slash character. */
export function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      if (glob[i + 2] === "/") {
        re += "(?:.*/)?";
        i += 2;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** The `paths:` / `paths-ignore:` lists under `on.pull_request` of a workflow, as plain strings. */
export function prFilter(text) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const pr = lines.findIndex((l) => /^ {2}pull_request:\s*$/.test(l));
  if (pr < 0) return null;
  const out = { paths: null, pathsIgnore: null };
  let key = null;
  for (let i = pr + 1; i < lines.length; i++) {
    const l = lines[i];
    if (/^\s{0,2}\S/.test(l)) break;
    const k = /^ {4}(paths|paths-ignore):\s*$/.exec(l);
    if (k) {
      key = k[1] === "paths" ? "paths" : "pathsIgnore";
      out[key] = [];
      continue;
    }
    const m = /^ {6}-\s*["']?([^"'#]+?)["']?\s*(#.*)?$/.exec(l);
    if (key && m) out[key].push(m[1]);
    else if (/^ {4}\S/.test(l)) key = null;
  }
  return out;
}

/** Does a change to `file` (or anything under the directory `file`) start a workflow with this filter? */
export function triggers(filter, file) {
  if (!filter) return false;
  const hit = (globs) =>
    globs.some((g) => globToRegExp(g).test(file) || globToRegExp(g).test(`${file}/x`));
  if (filter.paths) return hit(filter.paths);
  // paths-ignore: the change starts the run unless SOME ignore glob matches the file (R-442).
  if (filter.pathsIgnore) return !filter.pathsIgnore.some((g) => globToRegExp(g).test(file));
  return true;
}

const LIT = /"([^"\n]*)"|'([^'\n]*)'/g;
const lits = (s) => [...s.matchAll(LIT)].map((m) => m[1] ?? m[2]);
const TOP =
  /^(?:\.claude|\.github|\.husky|scripts|apps|packages|tools|docs)\/|^(?:package\.json|package-lock\.json|turbo\.json|\.gitignore|\.gitattributes|\.npmrc)$/;

// An installed package (node_modules) is never a change a PR makes, so a read of it cannot start a workflow.
const isInstalled = (rel) => rel.split("/").includes("node_modules");

/** Repo-relative paths a test file reads (see the header). `exists(rel)` filters literals to real files. */
export function repoReadsOf(text, testFile, { root, exists }) {
  const dir = path.dirname(path.join(root, testFile));
  const consts = new Map();
  const reads = new Set();
  const add = (abs) => {
    const rel = path.relative(root, abs).split(path.sep).join("/");
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel) && !isInstalled(rel)) reads.add(rel);
  };
  // literal string args directly after the first argument, stopping at the first non-literal one
  const leadingLits = (argsText) => {
    const out = [];
    for (const part of argsText.split(",").slice(1)) {
      const m = /^\s*(?:"([^"\n]*)"|'([^'\n]*)')\s*\)?\s*;?\s*$/.exec(part);
      if (!m) break;
      out.push(m[1] ?? m[2]);
    }
    return out;
  };
  for (const line of text.split(/\r?\n/)) {
    // A declaration only at the start of a line: quoted fixture code ("const X = ...") is not one.
    const decl = /^\s*(?:export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(.+)$/.exec(line);
    if (decl) {
      const [, name, expr] = decl;
      if (/import\.meta\.url|__dirname/.test(expr)) {
        const segs = lits(expr).filter((s) => !/^(node:|file:)/.test(s));
        consts.set(name, path.resolve(dir, ...segs));
      } else {
        const j = /^(?:path\.)?(?:join|resolve)\(\s*([A-Za-z_$][\w$]*)\s*(.*)$/.exec(expr.trim());
        if (j && consts.has(j[1]))
          consts.set(name, path.resolve(consts.get(j[1]), ...leadingLits(`x${j[2]}`)));
      }
    }
    for (const m of line.matchAll(
      /\b(?:path\.)?(?:join|resolve)\(\s*([A-Za-z_$][\w$]*)\s*((?:,\s*(?:"[^"\n]*"|'[^'\n]*'))*)/g,
    ))
      if (consts.has(m[1])) add(path.resolve(consts.get(m[1]), ...lits(m[2])));
    for (const m of line.matchAll(
      /new URL\(\s*(?:"([^"\n]+)"|'([^'\n]+)')\s*,\s*import\.meta\.url/g,
    ))
      add(path.resolve(dir, m[1] ?? m[2]));
    for (const m of line.matchAll(/(?:from\s+|import\(\s*)["'](\.\.?\/[^"']+)["']/g))
      add(path.resolve(dir, m[1]));
    // A bare literal counts only on a line that reads or runs something: path strings are also fixture
    // data (classifier inputs, assertion text), and those are not reads of the real file.
    if (READ_CALL.test(line))
      for (const s of lits(line))
        if (TOP.test(s) && !isInstalled(s) && exists(s)) reads.add(s.replace(/\/+$/, ""));
  }
  for (const abs of consts.values()) add(abs);
  for (const d of DECLARED_READS)
    if (d.test === testFile && d.evidence.test(text)) reads.add(d.read);
  return [...reads].filter((r) => !isInstalled(r) && exists(r));
}

const READ_CALL =
  /\b(?:readFileSync|readFile|existsSync|readdirSync|statSync|createReadStream|spawnSync|spawn|execFileSync|execFile|execSync)\(/;

/** Reads the scan cannot see because the test computes them (a git ls-files glob). Each must still be
 *  proven by `evidence` in the test's own text, so the list cannot rot into a lie. */
export const DECLARED_READS = [
  {
    test: "scripts/ci/gitleaks-config.test.mjs",
    read: "apps/api/.env.example",
    evidence: /"git", \["ls-files", "\*\.env\.example", "\.env\.example"\]/,
  },
];

/** [{ test, read, workflows }] for every read no workflow that runs `test` would start on. */
export function uncoveredReads({ workflows, listFiles, readFile, root, exists }) {
  const runners = new Map(); // test file -> [workflow file]
  for (const [wf, sets] of Object.entries(TEST_SETS))
    for (const set of sets)
      for (const t of listFiles(set.tests))
        runners.set(t, [...new Set([...(runners.get(t) ?? []), wf])]);
  const out = [];
  for (const [test, wfs] of [...runners].sort()) {
    for (const { read, via } of transitiveReads(test, { readFile, root, exists })) {
      if (!wfs.some((wf) => triggers(prFilter(workflows[wf]), read)))
        out.push({ test, read, via, workflows: wfs });
    }
  }
  return out;
}

const MODULE = /\.(?:mjs|cjs|js)$/;

/** Every read of `test` and, transitively, of each repo module it reaches (a module read is itself a
 *  file to scan: desk.test.mjs -> desk.mjs -> scripts/lib/registry-root.mjs). `via` names the module
 *  whose text holds the read (the test itself for a direct one). */
export function transitiveReads(test, { readFile, root, exists }) {
  const seen = new Set([test]);
  const queue = [test];
  const out = new Map(); // read -> via
  while (queue.length) {
    const file = queue.shift();
    for (const read of repoReadsOf(readFile(file), file, { root, exists })) {
      if (!out.has(read)) out.set(read, file);
      if (MODULE.test(read) && !seen.has(read)) {
        seen.add(read);
        queue.push(read);
      }
    }
  }
  return [...out].map(([read, via]) => ({ read, via }));
}

/** Problems with TEST_SETS against the workflow text: a missing workflow or evidence line. */
export function evidenceProblems(workflows) {
  const out = [];
  for (const [wf, sets] of Object.entries(TEST_SETS)) {
    const code = (workflows[wf] ?? "")
      .split(/\r?\n/)
      .filter((l) => !/^\s*#/.test(l))
      .join("\n");
    if (!workflows[wf]) out.push(`${wf}: missing`);
    else if (!prFilter(code)?.paths)
      out.push(`${wf}: no on.pull_request.paths (not path-filtered any more?)`);
    for (const s of sets)
      if (workflows[wf] && !code.includes(s.evidence))
        out.push(`${wf}: no longer runs "${s.evidence}"`);
  }
  return out;
}

// ── B1628: jest specs that read a file ci.yml's paths-ignore hides ──────────────────────────────────────────────
// A PR that changes only such a file (.claude/**, docs/**, **.md) never starts ci.yml, so the spec never ran on it:
// fixture-git-env-scrub reads .claude/hooks/stop.mjs, docs-truth reads .claude/lessons/_meta.json. jest-reads.yml is
// the check those PRs get. Every such read must be in its `paths:`, every such spec in its run text (named by its path
// under the workspace, jest's cwd there), and every `paths:` entry must still match a read (no stale trigger).
export const JEST_SPECS = [
  "apps/api/**/*.spec.ts",
  "apps/web/**/*.test.ts",
  "apps/web/**/*.test.tsx",
  "packages/**/*.spec.ts",
  "packages/**/*.test.ts",
];
export const JEST_READS_WF = "jest-reads.yml";

/** Problem lines (empty = covered) for the jest specs' reads of files ci.yml ignores. */
export function hiddenJestReads({ workflows, listFiles, readFile, root, exists }) {
  const hidden = (prFilter(workflows["ci.yml"] ?? "")?.pathsIgnore ?? []).map(globToRegExp);
  const code = (workflows[JEST_READS_WF] ?? "")
    .split(/\r?\n/)
    .filter((l) => !/^\s*#/.test(l))
    .join("\n");
  const filter = prFilter(code);
  const out = [];
  const reads = new Set();
  for (const test of listFiles(JEST_SPECS)) {
    const runs = code.includes(test.replace(/^(?:apps|packages)\/[^/]+\//, ""));
    for (const { read, via } of transitiveReads(test, { readFile, root, exists })) {
      if (!hidden.some((re) => re.test(read))) continue;
      reads.add(read);
      const by = via === test ? "" : ` (through ${via})`;
      if (!filter?.paths || !triggers(filter, read))
        out.push(`${test} reads ${read}${by}: not in ${JEST_READS_WF} paths:`);
      if (!runs) out.push(`${test} reads ${read}${by}: ${JEST_READS_WF} does not run it`);
    }
  }
  for (const p of (filter?.paths ?? []).filter((p) => p !== `.github/workflows/${JEST_READS_WF}`))
    if (![...reads].some((r) => triggers({ paths: [p] }, r)))
      out.push(`${JEST_READS_WF} paths: ${p} matches no hidden jest read (stale)`);
  return out;
}
