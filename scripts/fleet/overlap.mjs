// Overlap-aware staleness of a PR's tested base, ONE rule for the merge desk (merge-desk.mjs) and gated-merge.sh
// (lead, 2026-12-02). The flat "at most 20 behind" rule became a loop: the CI queue takes ~45 min, ~20 PRs merge in
// that time, so a PR comes back green and already 43 behind. What matters is whether anything that landed since the
// tested base can change what the PR's tests proved.
//
//   fresh when  behind <= maxBehindBy (20)                                          (unchanged)
//   or          behind <= maxBehindNoOverlap (60) AND no file changed since the tested base is in the PR's radius
//   never       past maxBehindBy for migrations, prisma schema, packages/pricing (strictFreshPrefixes + dbPrefixes)
//
// Radius of a PR = its own files, the module (unitOf) of each, and one import hop in either direction: a PR file
// imports a changed file, or a changed file imports a PR file. A direct import scan, not scripts/graph.mjs: the
// graph answers by symbol through a python helper with a 5-minute ceiling, far past the desk's 200 s budget.
// Fails CLOSED: an unknown lag, a truncated or missing delta, or an unreadable source is never "no overlap".
//
// Self-contained (node builtins only): gated-merge.sh loads this file from origin/master through git show.
import { execFileSync } from "node:child_process";

export const COMPARE_FILE_CAP = 300; // GitHub's compare API lists at most 300 files; at the cap the list may be cut
export const SHOWN_OVERLAPS = 8;
const NEWLINE = String.fromCharCode(10);
const UNIT_SEP = String.fromCharCode(31); // git log --format=%x1f

const CODE_EXT = /\.(?:[cm]?[jt]sx?)$/i;
const RESOLVE_EXT = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json"];
const isGroup = (seg) => /^\(.*\)$/.test(seg);

/** The module a file belongs to: the unit whose files change together. Coarse on purpose (it errs toward overlap). */
export function unitOf(file) {
  const segs = String(file).split("/");
  const dir = segs.slice(0, -1);
  if (dir.length === 0) return ".";
  const take = (n) => dir.slice(0, n).join("/");
  if (dir[0] === "packages" && dir.length >= 2) return take(2);
  if (dir[0] === "apps" && dir[1] === "api" && dir[2] === "src")
    return dir.length >= 4 ? take(4) : take(3);
  if (dir[0] === "apps" && dir[2] === "app") {
    let end = 3;
    while (end < dir.length) {
      end++;
      if (!isGroup(dir[end - 1])) break;
    }
    return take(end);
  }
  if (dir[0] === "apps" && dir[2] === "components") return dir.length >= 4 ? take(4) : take(3);
  return dir.join("/");
}

const norm = (p) => {
  const out = [];
  for (const s of p.split("/")) {
    if (s === "" || s === ".") continue;
    if (s === "..") out.pop();
    else out.push(s);
  }
  return out.join("/");
};
const expand = (base) => [
  base,
  ...RESOLVE_EXT.map((e) => base + e),
  ...RESOLVE_EXT.map((e) => `${base}/index${e}`),
];

/**
 * Repo paths an import in `source` can resolve to. Relative and "@/" specifiers expand to file candidates; a workspace
 * package ("@routeflow/x") is the prefix "packages/x/" (ends with "/"); everything else (react, node:fs) is ignored.
 */
export function importCandidates(importer, source) {
  const out = [];
  const re = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["']([^"'\n]+)["']/g;
  const dir = importer.split("/").slice(0, -1).join("/");
  let m;
  while ((m = re.exec(String(source ?? "")))) {
    const spec = m[1];
    if (spec.startsWith("./") || spec.startsWith("../"))
      out.push(...expand(norm(`${dir}/${spec}`)));
    else if (spec.startsWith("@/")) {
      const root = importer.split("/").slice(0, 2).join("/");
      out.push(...expand(norm(`${root}/${spec.slice(2)}`)));
    } else if (spec.startsWith("@routeflow/")) {
      out.push(`packages/${spec.slice("@routeflow/".length).split("/")[0]}/`);
    }
  }
  return out;
}

const hitsAny = (candidates, target) =>
  candidates.some((c) => (c.endsWith("/") ? target.startsWith(c) : target === c));

/**
 * Files changed since the tested base that sit in the PR's radius. delta: [{ filename, status, previous_filename }].
 * readPr(path) / readMaster(path): file text, "" when the file is not there, null when the source cannot be read.
 * Returns { overlaps: [{ delta, pr, why }], unknown: string | null }.
 */
export function overlapList({ paths, delta, readPr, readMaster }) {
  readPr.warm?.(paths.filter((f) => CODE_EXT.test(f)));
  const prSet = new Set(paths);
  const names = [
    ...new Set(delta.flatMap((f) => [f.filename, f.previous_filename].filter(Boolean))),
  ];
  const overlaps = [];
  const seen = new Set();
  const add = (d, p, why) => {
    const k = `${d}|${p}|${why}`;
    if (!seen.has(k)) {
      seen.add(k);
      overlaps.push({ delta: d, pr: p, why });
    }
  };
  let unknown = null;
  const prUnits = new Map();
  for (const p of paths) if (!prUnits.has(unitOf(p))) prUnits.set(unitOf(p), p);

  for (const d of names) {
    if (prSet.has(d)) add(d, d, "same file");
    else if (prUnits.has(unitOf(d))) add(d, prUnits.get(unitOf(d)), `same module ${unitOf(d)}`);
  }
  // PR file imports a changed file
  for (const p of paths.filter((f) => CODE_EXT.test(f))) {
    const text = readPr(p);
    if (text === null) {
      unknown ??= `source of ${p} at the PR head is unreadable`;
      continue;
    }
    const cands = importCandidates(p, text);
    for (const d of names) if (d !== p && hitsAny(cands, d)) add(d, p, "PR file imports it");
  }
  // changed file imports a PR file
  const removed = new Set(delta.filter((f) => f.status === "removed").map((f) => f.filename));
  const live = names.filter((f) => CODE_EXT.test(f) && !removed.has(f));
  readMaster.warm?.(live);
  for (const d of live) {
    const text = readMaster(d);
    if (text === null) {
      unknown ??= `source of ${d} on master is unreadable`;
      continue;
    }
    const cands = importCandidates(d, text);
    for (const p of paths) if (p !== d && hitsAny(cands, p)) add(d, p, "it imports a PR file");
  }
  return { overlaps, unknown };
}

const startsAny = (f, prefixes = []) => prefixes.some((p) => f.startsWith(p));

const SPEC_FILE = /\.(?:spec|test)\.[cm]?[jt]sx?$/i;

// A repo-scan spec is recognised by its SHAPE: it reads or walks files (any fs read, a directory walk, a glob, or git
// ls-files), not by one call. readdirSync + require, fs.promises.readFile and glob() all count (R-1004).
const SCAN_SHAPE =
  /\b(?:readFileSync|readFile|readdirSync|readdir|opendirSync|opendir|globSync|glob)\b|\bls-files\b/;
export const readsSource = (text) => SCAN_SHAPE.test(text);

/** A basename pattern with * as the only wildcard: tsconfig*.json, eslint.config.* (R-1004 toolchain files). */
const nameRe = (pat) =>
  new RegExp(
    "^" +
      String(pat)
        .split("*")
        .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, (c) => "\\" + c))
        .join("[^/]*") +
      "$",
  );
const baseName = (p) => p.slice(p.lastIndexOf("/") + 1);

/**
 * A path in a strict area: under a strict prefix (migrations, prisma schema, pricing, CI workflows, shared lint and TS
 * config packages), one of config.strictFreshFiles (shared enums), or a toolchain file by basename (lockfile,
 * package.json, turbo.json, tsconfig*, eslint/jest/babel config: config.strictFreshNames). A change to any of these
 * can break a PR that imports none of it.
 */
export function isStrictPath(p, config) {
  const prefixes = [...(config.strictFreshPrefixes ?? []), ...(config.dbPrefixes ?? [])];
  if (startsAny(p, prefixes) || (config.strictFreshFiles ?? []).includes(p)) return true;
  const b = baseName(p);
  return (config.strictFreshNames ?? []).some((pat) => nameRe(pat).test(b));
}

/**
 * A changed file (new or previous path) that makes the PR's own paths prove nothing: under a strict prefix, one of
 * config.strictFreshFiles, or a spec that reads source by readFileSync (a repo-scan tripwire). Returns
 * { hit, why, unknown }: unknown when a candidate spec could not be read (never "does not scan").
 */
export function strictDeltaHit({ delta, config, readMaster }) {
  const names = [
    ...new Set(delta.flatMap((f) => [f.filename, f.previous_filename].filter(Boolean))),
  ];
  for (const d of names) {
    if (isStrictPath(d, config))
      return {
        hit: d,
        why: "migrations, prisma schema, pricing, shared enums, or toolchain config",
      };
  }
  const removed = new Set(delta.filter((f) => f.status === "removed").map((f) => f.filename));
  const specs = names.filter((f) => SPEC_FILE.test(f) && !removed.has(f));
  readMaster.warm?.(specs);
  let unknown = null;
  for (const d of specs) {
    const text = readMaster(d);
    if (text === null) unknown ??= `source of ${d} on master is unreadable`;
    else if (readsSource(text))
      return { hit: d, why: "a spec that scans source files: it reads or walks the tree" };
  }
  return { hit: null, why: "", unknown };
}

/**
 * The PR side of the same rule (R-907): a spec the PR touches that reads source by readFileSync scans trees, so any
 * file changed on master since the tested base can trip it, imported or not. Returns { hit, unknown }.
 */
export function prScanSpecHit({ paths, readPr }) {
  const specs = paths.filter((p) => SPEC_FILE.test(p));
  readPr.warm?.(specs);
  let unknown = null;
  for (const p of specs) {
    const text = readPr(p);
    if (text === null) unknown ??= `source of ${p} in the PR is unreadable`;
    else if (readsSource(text)) return { hit: p, unknown: null };
  }
  return { hit: null, unknown };
}

/**
 * The tested-base freshness verdict. lag: commits the tested base is behind master (null = unknown); paths: every
 * path the PR touches (new and previous); delta: files changed in tested-base..master (null = unknown).
 * Returns { ok, detail, overlaps }.
 */
export function staleVerdict({
  lag,
  paths,
  delta,
  config,
  readPr,
  readMaster,
  capped = true,
  nonDeskCommits = null,
}) {
  const max = config.maxBehindBy ?? 20;
  // The wider window is a SWITCH (config.overlapRuleOn): off, absent or any other value keeps the plain `max`.
  const wide = config.overlapRuleOn === true ? (config.maxBehindNoOverlap ?? max) : max;
  const refuse = (why, overlaps = []) => ({
    ok: false,
    detail: `${lag} behind master (max ${max}${wide > max ? `, or ${wide} with no overlap` : ""})${why ? `; ${why}` : ""}; needs a fresh Verify (close+reopen)`,
    overlaps,
  });
  if (lag === null || lag === undefined)
    return { ok: false, detail: "tested base unknown: no usable lag", overlaps: [] };
  if (lag <= max) return { ok: true, detail: `${lag} behind (max ${max})`, overlaps: [] };
  const hard = paths.find((p) => isStrictPath(p, config));
  if (hard)
    return refuse(
      `strict: migrations, prisma schema or packages/pricing (and the shared enums and toolchain config) never take the wider window (${hard})`,
    );
  if (lag > wide) return refuse("");
  if (!Array.isArray(delta) || (capped && delta.length >= COMPARE_FILE_CAP))
    return refuse(
      `the delta (files changed since the tested base) is ${Array.isArray(delta) ? `cut at ${COMPARE_FILE_CAP}` : "unknown"}, so overlap cannot be ruled out`,
    );
  // Hygiene panel F3 (a): strictness is symmetric. A changed file in a strict area can break a PR that never touches
  // it (a new column, a pricing change, an enum value), and a repo-scan spec reads whole source trees, so any new
  // code can trip it: either way the PR's own paths prove nothing and the plain window applies.
  const strictDelta = strictDeltaHit({ delta, config, readMaster });
  if (strictDelta.unknown) return refuse(`overlap unknown: ${strictDelta.unknown}`);
  if (strictDelta.hit)
    return refuse(`strict: ${strictDelta.hit} changed since the tested base (${strictDelta.why})`);
  const prScan = prScanSpecHit({ paths, readPr });
  if (prScan.unknown) return refuse(`overlap unknown: ${prScan.unknown}`);
  if (prScan.hit)
    return refuse(
      `strict: ${prScan.hit} is a spec that scans source files, so any file changed since the tested base can trip it`,
    );
  // F3 (b): a commit that is not a desk merge (a hand merge, a bot PR) is invisible to the desk's own record, so
  // nothing says what it touched alongside this PR's tests: the plain window applies.
  if (!Array.isArray(nonDeskCommits))
    return refuse("overlap unknown: the commits since the tested base are unknown");
  if (nonDeskCommits.length) {
    const shown = nonDeskCommits
      .slice(0, 3)
      .map(
        (c) =>
          `${String(c.sha).slice(0, 7)}${c.subject ? ` ${String(c.subject).slice(0, 50)}` : ""}`,
      )
      .join("; ");
    const more = nonDeskCommits.length > 3 ? `; +${nonDeskCommits.length - 3} more` : "";
    return refuse(
      `${nonDeskCommits.length} commit(s) since the tested base are not a desk merge (${shown}${more}), so the plain window applies`,
    );
  }
  const { overlaps, unknown } = overlapList({ paths, delta, readPr, readMaster });
  if (unknown)
    return {
      ok: false,
      detail: `${lag} behind master (max ${max}); overlap unknown: ${unknown}; needs a fresh Verify (close+reopen)`,
      overlaps,
    };
  if (overlaps.length) {
    const shown = overlaps
      .slice(0, SHOWN_OVERLAPS)
      .map((o) => `${o.delta} <- ${o.pr} (${o.why})`)
      .join("; ");
    const more =
      overlaps.length > SHOWN_OVERLAPS ? `; +${overlaps.length - SHOWN_OVERLAPS} more` : "";
    return {
      ok: false,
      detail: `${lag} behind master (max ${max}, or ${wide} with no overlap); overlap since the tested base: ${shown}${more}; needs a fresh Verify (close+reopen)`,
      overlaps,
    };
  }
  return {
    ok: true,
    detail: `${lag} behind (max ${max}, or ${wide} with no overlap): none of the ${delta.length} file(s) changed since the tested base touches this PR or its imports`,
    overlaps: [],
  };
}

// ---- default sources: the local checkout's git objects, never the REST budget ---------------------------------
// The compare API lists at most 300 files and 21..60 master commits routinely change 300-550, so the delta comes from
// `git diff` (no cap); the REST list is only the fallback (and then COMPARE_FILE_CAP applies).

const git = (repoDir, args, input) =>
  execFileSync("git", ["-C", repoDir, ...args], {
    encoding: input === undefined ? "utf8" : null,
    input,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 120_000,
    windowsHide: true,
  });
const ok = (repoDir, args) => {
  try {
    git(repoDir, args);
    return true;
  } catch {
    return false;
  }
};

/** One `git cat-file --batch` for many paths of one ref: Map(path -> text, "" when absent). Throws when git fails. */
export function batchRead(repoDir, ref, paths, gitFn = git) {
  const out = new Map();
  if (!paths.length) return out;
  const buf = gitFn(repoDir, ["cat-file", "--batch"], paths.map((p) => `${ref}:${p}\n`).join(""));
  let pos = 0;
  for (const p of paths) {
    const nl = buf.indexOf(10, pos);
    if (nl < 0) throw new Error("cat-file --batch: output ended early");
    const header = buf.toString("utf8", pos, nl);
    pos = nl + 1;
    if (/ missing$/.test(header)) {
      out.set(p, "");
      continue;
    }
    const m = /^[0-9a-f]+ (\w+) (\d+)$/.exec(header);
    if (!m) throw new Error(`cat-file --batch: unexpected header "${header.slice(0, 60)}"`);
    const size = Number(m[2]);
    out.set(p, m[1] === "blob" ? buf.toString("utf8", pos, pos + size) : "");
    pos += size + 1;
  }
  return out;
}

/** Commits in from..to, newest first: [{ sha, subject }], or null when git cannot say. */
export function commitsBetween(repoDir, from, to, gitFn = git) {
  if (!/^[0-9a-f]{40}$/.test(String(from))) return null;
  try {
    return String(gitFn(repoDir, ["log", "--format=%H%x1f%s", `${from}..${to}`]))
      .split(NEWLINE)
      .filter((l) => l.trim())
      .map((l) => {
        const [sha, subject = ""] = l.split(UNIT_SEP);
        return { sha, subject };
      });
  } catch {
    return null;
  }
}

/** Files changed from..to, uncapped, no rename detection (old and new path both listed), or null. */
export function deltaBetween(repoDir, from, to, gitFn = git) {
  if (!/^[0-9a-f]{40}$/.test(String(from))) return null;
  try {
    const parts = String(
      gitFn(repoDir, ["diff", "--name-status", "--no-renames", "-z", from, to]),
    ).split("\0");
    const files = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const status = parts[i];
      if (!/^[AMDTU]$/.test(status)) return null;
      files.push({ filename: parts[i + 1], status: status === "D" ? "removed" : "modified" });
    }
    return files;
  } catch {
    return null;
  }
}

/**
 * A cached reader of files at one ref of a local clone: read(path) is the text ("" when absent, null when git failed or
 * `ready()` is false), read.warm(paths) fills the cache with one batch.
 */
export function refReader({ repoDir, ref, gitFn = git, ready = () => true }) {
  const cache = new Map();
  const fill = (paths) => {
    const need = paths.filter((p) => !cache.has(p));
    if (!need.length) return;
    try {
      for (const [p, t] of batchRead(repoDir, ref, need, gitFn)) cache.set(p, t);
    } catch {
      for (const p of need) cache.set(p, null);
    }
  };
  const read = (p) => {
    if (!ready()) return null;
    fill([p]);
    return cache.get(p);
  };
  read.warm = (paths) => {
    if (ready()) fill(paths);
  };
  return read;
}

/**
 * Sources over a local clone. master = origin/master after one fetch; the PR head is fetched from refs/pull/<n>/head
 * when its commit is not there yet. A path missing from a ref reads as ""; an unavailable ref or a git failure reads as
 * null (never as ""), so the verdict fails closed. delta(base): files changed base..origin/master, or null.
 */
export function gitSources({ repoDir, pr, sha, git: gitFn = git, okFn = ok, masterTip = null }) {
  let masterReady = null;
  let headReady = null;
  const fetchOk = (ref) => {
    try {
      gitFn(repoDir, ["fetch", "-q", "origin", ref]);
      return true;
    } catch {
      return false;
    }
  };
  // A failed fetch leaves whatever origin/master was fetched last, possibly long ago: the lag comes from today's
  // master, so a delta against the old ref misses the newest commits (R-903). The local ref is usable only if it
  // already contains the master tip the lag was measured against (masterTip()); with no tip it is unknown.
  const localHasTip = () => {
    let tip = null;
    try {
      tip = masterTip?.() ?? null;
    } catch {
      return false;
    }
    return (
      /^[0-9a-f]{40}$/.test(String(tip)) &&
      okFn(repoDir, ["merge-base", "--is-ancestor", tip, "origin/master"])
    );
  };
  const master = () => (masterReady ??= fetchOk("master") || localHasTip());
  const head = () =>
    (headReady ??=
      okFn(repoDir, ["cat-file", "-e", `${sha}^{commit}`]) ||
      (fetchOk(`refs/pull/${pr}/head`) && okFn(repoDir, ["cat-file", "-e", `${sha}^{commit}`])));
  const reader = (ref, ready) => refReader({ repoDir, ref, gitFn, ready });
  return {
    readMaster: reader("origin/master", master),
    readPr: reader(sha, head),
    /** Commits in base..origin/master, newest first: [{ sha, subject }], or null when unknown. */
    commits: (base) => (master() ? commitsBetween(repoDir, base, "origin/master", gitFn) : null),
    /** Files changed base..origin/master (no cap): [{ filename, status }], or null when unknown. */
    delta: (base) => (master() ? deltaBetween(repoDir, base, "origin/master", gitFn) : null),
  };
}
