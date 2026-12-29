#!/usr/bin/env node
// W-3450 part 3: the spec files a pull request's changes can reach. A REPORT beside the full run: nothing is skipped
// on its answer, and any error means "run everything".
//
//   node scripts/ci-related.mjs --base <40-hex sha> [--root <dir>] [--json]
//
// Four sources, all but the last already in this repo:
//   1. jest --findRelatedTests, per workspace: who imports a changed file;
//   2. scripts/db-lane.mjs: the DB specs, also through Prisma models and the scripts a spec starts;
//   3. scripts/lib/verify-scope.mjs: the changes that move every workspace, and who depends on a package;
//   4. ALWAYS: every spec that reads files or starts a program, because no import shows what it depends on.
// In doubt a whole workspace runs: a changed file jest cannot link (outside its roots, or not code), a deleted source
// file, a shared test helper, a package.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  cleanGitEnv,
  directSelection,
  loadWorkspaces,
  withDependents,
  withImporters,
} from "./lib/verify-scope.mjs";

const require = createRequire(import.meta.url);
const {
  findCrossWorkspaceSpecs,
  findSameWorkspaceReaders,
} = require("./lib/cross-workspace-specs.cjs");

/** Workspace dir -> the files its jest can link: `roots` of its jest config. A package always runs whole. */
export const LINKED = {
  "apps/api": /^apps\/api\/src\//,
  "apps/web": /^apps\/web\/(app|components|lib|hooks)\//,
  "apps/mobile": /^apps\/mobile\//,
};
const SPEC = /\.(spec|test)\.[cm]?[tj]sx?$/;
const CODE = /\.[cm]?[tj]sx?$/;
const HELPER =
  /(^|\/)(testing|test|test-utils|__mocks__|__fixtures__|fixtures)\/|jest[^/]*\.[cm]?js$/;
/** Text no jest spec can link; the specs that read it are in ALWAYS. */
const PROSE = /\.md$|^docs\/|^\.claude\/|^\.vscode\/|^LICENSE$/;
const READS =
  /\b(readFileSync|readdirSync|existsSync|statSync|readFile|readdir|globSync|glob|createProgram|spawnSync|spawn|execFileSync|execFile|execSync|fork)\b/;

/** True for a spec whose own text reads files or starts a program. */
export const readsSources = (text) => READS.test(text);

/**
 * Pure. What must run whole: `{ all: reason }`, or `{ whole: { "<workspace dir>": reason }, link: [files jest links] }`.
 * `changes` = [{ status, file }] from `git diff --name-status --no-renames`.
 */
export function decide(changes, workspaces) {
  const files = changes.map((c) => c.file);
  if (!files.length) return { all: "no changed file" };
  const direct = directSelection(files, workspaces);
  if (direct.mode === "full") return { all: direct.reason };
  const whole = {};
  const link = [];
  const dirOf = (name) => workspaces.find((w) => w.name === name).dir;
  for (const { status, file } of changes) {
    if (PROSE.test(file)) continue;
    const ws = workspaces.find((w) => file.startsWith(`${w.dir}/`));
    if (!ws) {
      if (!file.startsWith("scripts/")) return { all: `${file} is outside every workspace` };
      whole["apps/api"] ??= file;
    } else if (!LINKED[ws.dir]) {
      for (const n of withDependents(new Set([ws.name]), workspaces)) whole[dirOf(n)] ??= file;
    } else if (SPEC.test(file)) {
      if (status !== "D") link.push(file);
    } else if (
      status === "D" ||
      !LINKED[ws.dir].test(file) ||
      !CODE.test(file) ||
      HELPER.test(file)
    ) {
      whole[ws.dir] ??= file;
    } else link.push(file);
  }
  return { whole, link };
}

function run(cmd, args, cwd) {
  const r = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    env: cleanGitEnv(),
    maxBuffer: 1 << 28,
  });
  if (r.status !== 0)
    throw new Error(`${args.slice(0, 4).join(" ")}: ${(r.stderr || r.error || "").slice(-800)}`);
  return r.stdout.split(/\r?\n/).filter(Boolean);
}

/** `{ reason, specs: { "<workspace dir>": { all: [...], run: [...], whole: reason | null } } }`, repo-relative paths. */
export function related(root, base) {
  const changes = run("git", ["diff", "--name-status", "--no-renames", base, "HEAD"], root).map(
    (l) => ({ status: l[0], file: l.slice(l.indexOf("\t") + 1) }),
  );
  const workspaces = loadWorkspaces(root).filter((w) => w.dir !== "apps/control"); // its own workflow
  const plan = decide(changes, workspaces);
  const files = changes.map((c) => c.file);
  if (!plan.all) {
    const seen = withImporters(root, { mode: "scoped", workspaces: [] }, files, workspaces);
    if (seen.mode === "full") plan.all = seen.reason;
    else
      for (const n of seen.importedBy ?? [])
        plan.whole[workspaces.find((w) => w.name === n).dir] ??=
          "a relative import crosses into it";
  }
  const always = {};
  for (const found of [findCrossWorkspaceSpecs(root), findSameWorkspaceReaders(root)])
    for (const [dir, list] of Object.entries(found))
      for (const s of list) (always[dir] ??= new Set()).add(`${dir}/${s.spec}`);
  const specs = {};
  let linked = 0;
  for (const { dir } of workspaces) {
    const cwd = path.join(root, dir);
    const pkg = JSON.parse(readFileSync(path.join(cwd, "package.json"), "utf8"));
    if (!/\bjest\b|run-unit-tests/.test(pkg.scripts?.test ?? "")) continue;
    const bin = createRequire(path.join(cwd, "package.json")).resolve("jest/package.json");
    // The api's own config leaves the DB, smtp, script and repo-truth specs to other lanes: count them all here.
    const list = (extra) =>
      run(
        process.execPath,
        [
          path.join(path.dirname(bin), "bin", "jest.js"),
          "--listTests",
          ...(dir === "apps/api" ? ["--testPathIgnorePatterns=/node_modules/"] : []),
          ...extra,
        ],
        cwd,
      )
        .filter((l) => path.isAbsolute(l))
        .map((l) => path.relative(root, l).split(path.sep).join("/"));
    const all = list([]).sort();
    const whole = plan.all ?? plan.whole[dir] ?? null;
    let hit = new Set(all);
    if (!whole) {
      const own = plan.link.filter(
        (f) => f.startsWith(`${dir}/`) && existsSync(path.join(root, f)),
      );
      const near = own.length
        ? list(["--findRelatedTests", ...own.map((f) => path.join(root, f))])
        : [];
      if (dir === "apps/api" && own.length) {
        const script = path.join(root, "scripts", "db-lane.mjs");
        near.push(
          ...JSON.parse(run(process.execPath, [script, "--base", base, "--json"], root)[0]).specs,
        );
      }
      linked += near.length;
      hit = new Set([...near, ...(always[dir] ?? [])]);
      for (const f of all)
        if (!hit.has(f) && readsSources(readFileSync(path.join(root, f), "utf8"))) hit.add(f);
    }
    specs[dir] = { all, run: all.filter((f) => hit.has(f)), whole };
  }
  // Nothing linked and nothing whole: the diff is code no spec imports, so the empty answer is not trusted.
  if (!plan.all && !linked && !Object.keys(plan.whole).length) {
    plan.all = "no spec is linked to this change";
    for (const s of Object.values(specs)) Object.assign(s, { run: s.all, whole: plan.all });
  }
  return { reason: plan.all ?? null, specs };
}

function main(argv) {
  const arg = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const base = arg("--base") ?? "";
  if (!/^[0-9a-f]{40}$/.test(base)) {
    console.error("usage: ci-related.mjs --base <40-hex sha> [--root <dir>] [--json]");
    return 2;
  }
  const root = path.resolve(
    arg("--root") ?? path.join(path.dirname(fileURLToPath(import.meta.url)), ".."),
  );
  const out = related(root, base);
  if (argv.includes("--json")) console.log(JSON.stringify(out));
  else
    for (const [dir, s] of Object.entries(out.specs)) {
      const count = `${s.run.length} of ${s.all.length} spec files`;
      console.log(
        `ci-related (report only): ${dir} ${count}${s.whole ? `, whole: ${s.whole}` : ""}`,
      );
    }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = main(process.argv.slice(2));
