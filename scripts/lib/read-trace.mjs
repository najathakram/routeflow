// Runtime read tracing for a path-scoped verify-chain step (C2 round 1, R-497 HIGH-2).
//
// A path scope is safe only when it covers every repo file the step reads. A static scan cannot see a computed path,
// a directory walk or a glob, so the scoped rows run their self-test under this preload:
//
//   RF_READ_TRACE_ROW=<step id> node --import ./scripts/lib/read-trace.mjs scripts/<tool>.self-test.mjs
//
// While the step runs, every fs read (read/readdir/stat/exists/access/open/stream, sync, callback and promise forms) and
// every path-like argument of a spawned child, resolved under the repo root, is recorded. Node children inherit the
// preload through NODE_OPTIONS and append to the same trace file. When the top process exits, each recorded path is
// checked against the step's paths as `widenPaths` computes them from scripts/verify-chain.txt. Any path the scope does
// not cover fails the step (exit 1) and is named, so a scope that misses an input goes red on the push that adds it
// instead of on master.
//
// Ignored: anything outside the repo, node_modules/, .git/, caches and build output (dist/, .next/, .turbo/,
// coverage/, .jest-cache/), and a path that does not exist (an existence probe for an absent file).
// A directory read is covered only by a "dir/" entry at or above it: a walk depends on every file below it.
import fs from "node:fs";
import os from "node:os";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
// Static on purpose: a computed import() reads as a possible DB loader to scripts-live-target-guard.spec.ts.
import { parseChain, widenPaths } from "./verify-chain.mjs";

export const ROW_ENV = "RF_READ_TRACE_ROW";
export const FILE_ENV = "RF_READ_TRACE_FILE";
export const ROOT_ENV = "RF_READ_TRACE_ROOT";

const SELF = fileURLToPath(import.meta.url);
const IGNORED = /(^|\/)(node_modules|\.git|dist|\.next|\.turbo|coverage|\.jest-cache)(\/|$)/;

/** Pure. A repo-relative posix path for `p` when it lies inside `root` and is not ignored; else null. */
export function repoRel(root, p, cwd = process.cwd()) {
  if (typeof p !== "string" && !(p instanceof URL)) return null;
  let abs;
  try {
    abs = path.resolve(cwd, p instanceof URL ? fileURLToPath(p) : p);
  } catch {
    return null;
  }
  const rel = path.relative(root, abs);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return rel === "" ? "." : null;
  const posix = rel.split(path.sep).join("/");
  return IGNORED.test(posix) ? null : posix;
}

/** Pure. True when `paths` covers a recorded read: a file by an exact or "dir/" entry, a directory by a "dir/" at/above. */
export function readCovered(paths, rec) {
  if (rec.kind === "dir") {
    const d = rec.path === "." ? "" : `${rec.path}/`;
    return paths.some((p) => p.endsWith("/") && d.startsWith(p));
  }
  return paths.some((p) => (p.endsWith("/") ? rec.path.startsWith(p) : rec.path === p));
}

/** Pure. The recorded reads `paths` does not cover, de-duplicated and sorted. */
export function uncoveredTrace(paths, recs) {
  const out = new Map();
  for (const r of recs) if (!readCovered(paths, r)) out.set(`${r.kind}:${r.path}`, r);
  return [...out.values()].sort((a, b) => a.path.localeCompare(b.path));
}

function install() {
  // realpath: process.cwd() and most resolved paths are real (/private/tmp, not /tmp), so the root must be too.
  const root = fs.realpathSync(
    path.resolve(process.env[ROOT_ENV] || path.join(path.dirname(SELF), "..", "..")),
  );
  const top = !process.env[FILE_ENV];
  if (top) {
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "rf-read-trace-"));
    process.env[FILE_ENV] = path.join(dir, "trace.jsonl");
    fs.writeFileSync(process.env[FILE_ENV], "");
    process.env[ROOT_ENV] = root;
    // Node children inherit the preload, so a spawned tool's reads are traced too.
    const imp = `--import ${importSpecifier(SELF)}`;
    const prev = process.env.NODE_OPTIONS ?? "";
    if (!prev.includes(imp)) process.env.NODE_OPTIONS = `${prev} ${imp}`.trim();
  }
  const traceFile = process.env[FILE_ENV];
  const origAppend = fs.appendFileSync;
  const origStat = fs.statSync;
  const origExists = fs.existsSync;
  const origWrite = fs.writeFileSync;
  let busy = false;
  const record = (p, kind = "file") => {
    if (busy) return;
    const rel = repoRel(root, p);
    if (rel === null) return;
    busy = true;
    // Only a path that exists is an input; a push that adds a file under a walked directory is caught by the walk.
    if (!origExists(path.resolve(String(p instanceof URL ? fileURLToPath(p) : p)))) {
      busy = false;
      return;
    }
    try {
      origAppend(
        traceFile,
        `${JSON.stringify(process.env.RF_READ_TRACE_DUMP ? { path: rel, kind, t: Date.now() } : { path: rel, kind })}\n`,
      );
    } catch {
      /* the trace file vanished: the top process reports what it has */
    } finally {
      busy = false;
    }
  };

  const wrap = (obj, name, kind) => {
    const orig = obj[name];
    if (typeof orig !== "function") return;
    obj[name] = function traced(p, ...rest) {
      record(p, kind);
      return orig.call(this, p, ...rest);
    };
  };
  for (const n of [
    "readFileSync",
    "readFile",
    "createReadStream",
    "openSync",
    "open",
    "readlinkSync",
  ])
    wrap(fs, n, "file");
  for (const n of [
    "existsSync",
    "statSync",
    "lstatSync",
    "stat",
    "lstat",
    "accessSync",
    "access",
    "exists",
  ])
    wrap(fs, n, "file");
  for (const n of ["readdirSync", "readdir", "opendirSync", "opendir"]) wrap(fs, n, "dir");
  for (const n of ["readFile", "open"]) wrap(fs.promises, n, "file");
  for (const n of ["stat", "lstat", "access"]) wrap(fs.promises, n, "file");
  for (const n of ["readdir", "opendir"]) wrap(fs.promises, n, "dir");

  // A child's argv: every token that resolves to an existing repo path (a script, a config, a hook) is a read.
  const argvReads = (cmd, args, opts) => {
    const cwd = typeof opts?.cwd === "string" ? opts.cwd : process.cwd();
    const tokens = [cmd, ...(Array.isArray(args) ? args : [])].filter((t) => typeof t === "string");
    for (const t of tokens.flatMap((t) => t.split(/\s+/))) {
      const abs = path.resolve(cwd, t);
      const rel = repoRel(root, abs);
      if (rel === null || rel === ".") continue;
      let st;
      try {
        st = origStat(abs);
      } catch {
        continue;
      }
      record(abs, st.isDirectory() ? "dir" : "file");
    }
  };
  for (const n of ["spawn", "spawnSync", "execFile", "execFileSync", "fork"]) {
    const orig = childProcess[n];
    childProcess[n] = function tracedSpawn(cmd, args, opts) {
      argvReads(cmd, Array.isArray(args) ? args : [], Array.isArray(args) ? opts : args);
      return orig.apply(this, arguments);
    };
  }
  for (const n of ["exec", "execSync"]) {
    const orig = childProcess[n];
    childProcess[n] = function tracedExec(command, opts) {
      argvReads(command, [], typeof opts === "object" ? opts : undefined);
      return orig.apply(this, arguments);
    };
  }
  syncBuiltinESMExports();

  if (!top) return;
  const row = process.env[ROW_ENV];
  process.on("exit", (code) => {
    busy = true; // the check's own reads are not the step's
    const recs = fs
      .readFileSync(traceFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    if (process.env.RF_READ_TRACE_DUMP)
      origWrite(process.env.RF_READ_TRACE_DUMP, recs.map((r) => JSON.stringify(r)).join("\n"));
    const verdict = checkTrace(root, row, recs);
    if (verdict.problem) {
      process.stderr.write(`\nread-trace (${row ?? "no row"}): ${verdict.problem}\n`);
      if (code === 0) process.exitCode = 1;
    }
  });
}

/**
 * The `--import` value for a preload file. Always a file: URL: a raw Windows path ("C:\\...") parses as a URL with
 * scheme "c:" and Node refuses to load it (R-520 HIGH). `toUrl` is injectable so a test can build the Windows form.
 */
export function importSpecifier(file, toUrl = pathToFileURL) {
  return toUrl(file).href;
}

/**
 * The exit check: the step's widened paths (scripts/verify-chain.txt under `root`, widened as the runner does) against
 * every recorded read. Returns { problem } naming each uncovered path, or {} when the scope covers them all.
 */
export function checkTrace(root, row, recs, lib = { parseChain, widenPaths }) {
  if (!row) return { problem: `${ROW_ENV} is not set, so there is no scope to check against` };
  const rfs = {
    read: (r) => fs.readFileSync(path.join(root, r), "utf8"),
    exists: (r) => fs.existsSync(path.join(root, r)),
    isFile: (r) => {
      try {
        return fs.lstatSync(path.join(root, r)).isFile();
      } catch {
        return false;
      }
    },
    isDir: (r) => {
      try {
        return fs.lstatSync(path.join(root, r)).isDirectory();
      } catch {
        return false;
      }
    },
  };
  let steps;
  try {
    steps = lib.widenPaths(lib.parseChain(rfs.read("scripts/verify-chain.txt")), rfs);
  } catch (e) {
    return { problem: `cannot read the chain: ${e.message}` };
  }
  const step = steps.find((s) => s.id === row);
  if (!step) return { problem: `no step "${row}" in scripts/verify-chain.txt` };
  if (step.paths.length === 0) return {}; // an unscoped step runs on every push: nothing to miss
  const miss = uncoveredTrace(step.paths, recs);
  if (miss.length === 0) return {};
  const list = miss
    .map((r) => `  ${r.kind === "dir" ? r.path + "/ (directory read)" : r.path}`)
    .join("\n");
  return {
    problem:
      `${miss.length} path(s) this step read are outside its paths, so a push touching them would skip it:\n${list}\n` +
      `Add them (a folder as "dir/") to the step's paths in scripts/verify-chain.txt, or move the read to an unscoped step.`,
  };
}

if (process.env[ROW_ENV] || process.env[FILE_ENV]) install();
