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
  for (const d of names.filter((f) => CODE_EXT.test(f) && !removed.has(f))) {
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

/**
 * The tested-base freshness verdict. lag: commits the tested base is behind master (null = unknown); paths: every
 * path the PR touches (new and previous); delta: files changed in tested-base..master (null = unknown).
 * Returns { ok, detail, overlaps }.
 */
export function staleVerdict({ lag, paths, delta, config, readPr, readMaster }) {
  const max = config.maxBehindBy ?? 20;
  const wide = config.maxBehindNoOverlap ?? max;
  if (lag === null || lag === undefined)
    return { ok: false, detail: "tested base unknown: no usable lag", overlaps: [] };
  if (lag <= max) return { ok: true, detail: `${lag} behind (max ${max})`, overlaps: [] };
  const strict = [...(config.strictFreshPrefixes ?? []), ...(config.dbPrefixes ?? [])];
  const hard = paths.find((p) => startsAny(p, strict));
  if (hard)
    return {
      ok: false,
      detail: `${lag} behind master (max ${max}: migrations, prisma schema or packages/pricing never take the wider ${wide}; ${hard}); needs a fresh Verify (close+reopen)`,
      overlaps: [],
    };
  if (lag > wide)
    return {
      ok: false,
      detail: `${lag} behind master (max ${max}, or ${wide} with no overlap); needs a fresh Verify (close+reopen)`,
      overlaps: [],
    };
  if (!Array.isArray(delta) || delta.length >= COMPARE_FILE_CAP)
    return {
      ok: false,
      detail: `${lag} behind master (max ${max}); the delta (files changed since the tested base) is ${Array.isArray(delta) ? `cut at ${COMPARE_FILE_CAP}` : "unknown"}, so overlap cannot be ruled out; needs a fresh Verify (close+reopen)`,
      overlaps: [],
    };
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

const git = (repoDir, args) =>
  execFileSync("git", ["-C", repoDir, ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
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

/**
 * Readers over a local clone. master = origin/master after one fetch; the PR head is fetched from refs/pull/<n>/head
 * when its commit is not there yet. A path missing from a ref reads as ""; an unavailable ref reads as null.
 */
export function gitSources({ repoDir, pr, sha, git: gitFn = git, okFn = ok }) {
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
  const read = (ref, p) => {
    try {
      return gitFn(repoDir, ["show", `${ref}:${p}`]);
    } catch {
      return "";
    }
  };
  return {
    readMaster(p) {
      masterReady ??=
        fetchOk("master") || okFn(repoDir, ["rev-parse", "--verify", "origin/master^{commit}"]);
      return masterReady ? read("origin/master", p) : null;
    },
    readPr(p) {
      headReady ??=
        okFn(repoDir, ["cat-file", "-e", `${sha}^{commit}`]) ||
        (fetchOk(`refs/pull/${pr}/head`) && okFn(repoDir, ["cat-file", "-e", `${sha}^{commit}`]));
      return headReady ? read(sha, p) : null;
    },
  };
}
