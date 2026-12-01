#!/usr/bin/env node
// Install a worktree's dependencies in about a minute from a shared, read-only store (infra review item A1).
//
//   node scripts/tree-install.mjs [--tree <dir>] [--dry-run] [--verify]
//   node scripts/tree-install.mjs --stores [--tree <dir>]      which stores are in use / removable (report only)
//
// HOW. One store per lockfile: <store root>/<sha256 of package-lock.json>/ holds the skeleton (root and workspace
// package.json files, the lockfile, .npmrc) and the node_modules folders `npm ci --ignore-scripts` made for it. It is
// built ONCE, under the machine-wide heavy slot, and only when the disk keeps the free-space floor (20 GB). After the
// build every file in it is made read-only. Store root: RF_INSTALL_STORE, else ~/.routeflow/install-store.
// A tree then gets its OWN node_modules folders (real directories) whose files are HARDLINKS to the store's files:
// no new data, only directory entries. Per tree, never shared:
//   - every directory (so any NEW file a tool writes lands in this tree only);
//   - the workspace links (@routeflow/* -> this tree's apps/* and packages/*), re-made, never pointing at the store;
//   - node_modules/.package-lock.json (npm rewrites it in place), copied;
//   - node_modules/.prisma and every node_modules/.cache: not taken from the store; `prisma generate` and the tools
//     write them fresh in this tree.
// Then the tree runs what `npm ci` would have run minus husky: the root `postinstall` (builds the shared packages'
// dist), each workspace's `postinstall` (api: prisma generate), and scripts/lib/check-git-hooks.mjs ensureGitHooks.
// A tool that tries to change a linked file IN PLACE fails with EPERM/EACCES (read-only) instead of changing every
// tree; replacing or deleting a linked file only touches this tree.
//
// NEVER a junction or symlink of node_modules itself to another tree or to the store (L-on-record 10-23: a junctioned
// node_modules resolves @routeflow/* to the other tree's packages). The tree must have no node_modules yet; this
// script never deletes or overwrites anything in a tree, and never deletes a store (--stores only reports).
//
// --dry-run   print the plan (store state, counts, steps); write nothing.
// --verify    after the install: `npm run check-types` (under the heavy slot), one Jest spec
//             (apps/api src/common/enum-parity.spec.ts, which needs the generated Prisma client), then a store
//             check: no store file changed since it was sealed and every store file is still read-only.
// Exit: 0 ok, 1 a step failed, 2 refused / usage.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MIN_FREE_GB = 20;
export const MANIFEST = ".tree-install-store.json";
export const TREE_MARKER = ".tree-install.json";
export const PLAN_FILE = ".tree-install-plan.json";
export const LINK_CONCURRENCY = 64;
export const VERIFY_SPEC = { cwd: "apps/api", spec: "src/common/enum-parity.spec.ts" };
const IS_WIN = process.platform === "win32";
// More libuv threads for the parallel link step (read when the pool first starts, so set before any async fs call).
if (!process.env.UV_THREADPOOL_SIZE) process.env.UV_THREADPOOL_SIZE = "32";

export class Refusal extends Error {}

export const storeRootFor = (env = process.env) =>
  env.RF_INSTALL_STORE
    ? path.resolve(env.RF_INSTALL_STORE)
    : path.join(os.homedir(), ".routeflow", "install-store");

export const lockSha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

/** Workspace folders ("apps/api", ...) from a v2/v3 lockfile: the targets of its `link: true` entries. */
export function workspaceDirs(lock) {
  const out = new Set();
  for (const [key, v] of Object.entries(lock?.packages ?? {})) {
    if (!key.startsWith("node_modules/") || !v?.link || typeof v.resolved !== "string") continue;
    const rel = v.resolved.replace(/\\/g, "/");
    if (rel.startsWith("..") || path.isAbsolute(rel) || rel.includes("node_modules")) continue;
    out.add(rel);
  }
  return [...out].sort();
}

/**
 * What to do with a store entry, by its path relative to one node_modules root (forward slashes):
 * "skip" (made per tree by tools), "copy" (rewritten in place by npm), else "link" (hardlink / re-made link).
 */
export function classify(rel) {
  const first = rel.split("/")[0];
  if (first === ".cache" || first === ".prisma") return "skip";
  if (rel === ".package-lock.json" || rel === TREE_MARKER)
    return rel === TREE_MARKER ? "skip" : "copy";
  return "link";
}

/** Strip Windows' \\?\ prefix and trailing separators so path.relative compares cleanly. */
const clean = (p) => path.resolve(String(p).replace(/^\\\\\?\\/, ""));

/**
 * The target a re-made link in the tree must have. `raw` is the store link's readlink value, `linkInStore` its path.
 * The link must resolve inside the store's skeleton (a workspace folder or another store node_modules entry);
 * the result points at the same place inside the tree. Throws a Refusal when it leaves the store.
 */
export function rebaseLink(raw, linkInStore, storeDir, treeDir, builtIn = null) {
  const abs = path.isAbsolute(raw) ? clean(raw) : path.resolve(path.dirname(linkInStore), raw);
  // Windows junctions are absolute and still name the temp folder npm ran in (renamed to storeDir afterwards).
  for (const base of builtIn ? [storeDir, builtIn] : [storeDir]) {
    const rel = path.relative(clean(base), abs);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) return path.join(treeDir, rel);
  }
  throw new Refusal(
    `store link ${linkInStore} points outside the store (${raw}); rebuild the store`,
  );
}

/** The node_modules roots of a store or tree: the root one plus one per workspace folder. */
export const moduleRoots = (base, workspaces) => [
  "node_modules",
  ...workspaces.map((w) => `${w}/node_modules`),
];

/**
 * Walk the store's node_modules roots; returns { dirs, files, copies, links, skipped, bytes } with paths relative
 * to the store (forward slashes), links as { rel, raw }. Missing roots are skipped (a workspace with no own deps).
 */
export function planStore(storeDir, workspaces, { sizes = false } = {}) {
  const plan = { dirs: [], files: [], copies: [], links: [], skipped: [], bytes: 0 };
  for (const root of moduleRoots(storeDir, workspaces)) {
    const absRoot = path.join(storeDir, root);
    if (!fs.existsSync(absRoot)) continue;
    plan.dirs.push(root);
    const stack = [""];
    while (stack.length) {
      const sub = stack.pop();
      for (const d of fs.readdirSync(path.join(absRoot, sub), { withFileTypes: true })) {
        const relInRoot = sub ? `${sub}/${d.name}` : d.name;
        const rel = `${root}/${relInRoot}`;
        const kind = classify(relInRoot);
        if (kind === "skip") {
          plan.skipped.push(rel);
          continue;
        }
        if (d.isSymbolicLink()) {
          plan.links.push({ rel, raw: fs.readlinkSync(path.join(storeDir, rel)) });
        } else if (d.isDirectory()) {
          plan.dirs.push(rel);
          stack.push(relInRoot);
        } else {
          (kind === "copy" ? plan.copies : plan.files).push(rel);
          if (sizes) plan.bytes += fs.lstatSync(path.join(storeDir, rel)).size;
        }
      }
    }
  }
  return plan;
}

/**
 * The store's plan, cached in the store (it never changes after the seal) so a tree skips the walk of ~150,000
 * entries. Written once, temp file then rename; a missing or unreadable cache is rebuilt.
 */
export function loadPlan(storeDir, workspaces) {
  const file = path.join(storeDir, PLAN_FILE);
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    /* no cache yet */
  }
  const plan = planStore(storeDir, workspaces);
  try {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(plan));
    fs.renameSync(tmp, file);
  } catch {
    /* another run wrote it first, or the store root is read-only: the walk result is still good */
  }
  return plan;
}

const freeGbOf = (dir) => {
  const s = fs.statfsSync(dir);
  return (s.bavail * s.bsize) / 1e9;
};

function nearestExisting(p) {
  let cur = path.resolve(p);
  while (!fs.existsSync(cur)) {
    const up = path.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return cur;
}

/** Default command runner: inherits stdio, returns the exit status. */
export function runCmd(cmd, args, { cwd, env = process.env } = {}) {
  const r = spawnSync(cmd, args, {
    cwd,
    env,
    stdio: "inherit",
    shell: IS_WIN && !path.isAbsolute(cmd),
    windowsHide: true,
  });
  return r.status ?? 1;
}

/** Make every regular file under `dir` read-only (keeps execute bits). Returns the count. */
export function sealReadOnly(dir) {
  let n = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    for (const d of fs.readdirSync(cur, { withFileTypes: true })) {
      const p = path.join(cur, d.name);
      if (d.isSymbolicLink()) continue;
      if (d.isDirectory()) stack.push(p);
      else {
        const m = fs.lstatSync(p).mode;
        fs.chmodSync(p, m & 0o555);
        n++;
      }
    }
  }
  return n;
}

/** Build the store for `tree`'s lockfile into storeDir (temp folder, then rename). Returns the manifest. */
export function buildStore(
  tree,
  storeRoot,
  sha,
  { run = runCmd, freeGb = freeGbOf, log = console.log, now = Date.now } = {},
) {
  const storeDir = path.join(storeRoot, sha);
  const free = freeGb(nearestExisting(storeRoot));
  if (!(free >= MIN_FREE_GB))
    throw new Refusal(
      `store build refused: ${free.toFixed(1)} GB free, the floor is ${MIN_FREE_GB} GB (a store is about 2 GB). ` +
        "Free space first (npm run janitor is report-only). Nothing was written.",
    );
  fs.mkdirSync(storeRoot, { recursive: true });
  const tmp = path.join(storeRoot, `${sha}.building-${process.pid}-${now()}`);
  fs.mkdirSync(tmp);
  const lock = JSON.parse(fs.readFileSync(path.join(tree, "package-lock.json"), "utf8"));
  const workspaces = workspaceDirs(lock);
  for (const f of ["package.json", "package-lock.json", ".npmrc"])
    if (fs.existsSync(path.join(tree, f))) fs.copyFileSync(path.join(tree, f), path.join(tmp, f));
  for (const w of workspaces) {
    const src = path.join(tree, w, "package.json");
    if (!fs.existsSync(src)) throw new Refusal(`workspace ${w} has no package.json in ${tree}`);
    fs.mkdirSync(path.join(tmp, w), { recursive: true });
    fs.copyFileSync(src, path.join(tmp, w, "package.json"));
  }
  log(
    `tree-install: building store ${sha.slice(0, 12)} with npm ci under the heavy slot (${free.toFixed(1)} GB free)`,
  );
  const t0 = now();
  const status = run(
    process.execPath,
    [
      path.join(tree, "scripts", "heavy-slot.mjs"),
      "run",
      "--label",
      "tree-install-store",
      "--",
      process.execPath,
      fileURLToPath(import.meta.url),
      "--store-step",
      tmp,
    ],
    { cwd: tmp },
  );
  if (status === 2)
    throw new Refusal(
      `store build refused at slot grant (disk under the ${MIN_FREE_GB} GB floor); the empty skeleton is left at ${tmp}`,
    );
  if (status !== 0)
    throw new Error(
      `store build: npm ci exited ${status}; the partial store is left at ${tmp} (remove it by hand)`,
    );
  for (const root of moduleRoots(tmp, workspaces))
    for (const gen of [".cache", ".prisma"]) {
      const p = path.join(tmp, root, gen);
      if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true }); // inside our own temp store only
    }
  fs.writeFileSync(path.join(tmp, PLAN_FILE), JSON.stringify(planStore(tmp, workspaces)));
  const sealed = sealReadOnly(tmp);
  const manifest = {
    lockSha: sha,
    workspaces,
    builtIn: tmp,
    builtAt: new Date(now()).toISOString(),
    sealedAtMs: now(),
    buildMs: now() - t0,
    files: sealed,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
  };
  fs.writeFileSync(path.join(tmp, MANIFEST), JSON.stringify(manifest, null, 2));
  try {
    fs.renameSync(tmp, storeDir);
  } catch (e) {
    if (!fs.existsSync(path.join(storeDir, MANIFEST))) throw e;
    log(
      `tree-install: another run finished store ${sha.slice(0, 12)} first; using it (left ${tmp} to remove by hand)`,
    );
    return readManifest(storeDir);
  }
  return manifest;
}

/**
 * Runs INSIDE the heavy slot (heavy-slot.mjs run -- node tree-install.mjs --store-step <dir>): re-checks the floor
 * at grant time (the queue can be long and the disk moves), then `npm ci --ignore-scripts` in the skeleton.
 * Returns 2 when the disk is under the floor (npm never ran).
 */
export function storeStep(dir, { run = runCmd, freeGb = freeGbOf, log = console.log } = {}) {
  const free = freeGb(dir);
  if (!(free >= MIN_FREE_GB)) {
    log(
      `tree-install: store build refused at slot grant: ${free.toFixed(1)} GB free, floor ${MIN_FREE_GB} GB; npm not run`,
    );
    return 2;
  }
  log(`tree-install: slot granted, ${free.toFixed(1)} GB free; npm ci --ignore-scripts in ${dir}`);
  return run("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: dir });
}

export const readManifest = (storeDir) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(storeDir, MANIFEST), "utf8"));
  } catch {
    return null;
  }
};

/** Every node_modules (root or workspace) that already exists in the tree, as lstat sees it. */
function existingModules(tree, workspaces) {
  return moduleRoots(tree, workspaces).filter((r) => {
    try {
      fs.lstatSync(path.join(tree, r));
      return true;
    } catch {
      return false;
    }
  });
}

/** Hardlink/copy/re-link the planned store entries into the tree. All link targets are checked first. */
export async function materialize(
  storeDir,
  tree,
  plan,
  { link = fs.promises.link, symlink = fs.symlinkSync, builtIn = null } = {},
) {
  const linkTargets = plan.links.map(({ rel, raw }) => {
    const target = rebaseLink(raw, path.join(storeDir, rel), storeDir, tree, builtIn);
    if (!fs.existsSync(target))
      throw new Refusal(`link ${rel} needs ${target}, which this tree does not have`);
    return { rel, target };
  });
  // Directories level by level (parents exist before children), each level and then the links in parallel:
  // ~150,000 sequential CreateHardLink calls took 156 s on a loaded NTFS host.
  const levels = new Map();
  for (const d of plan.dirs) {
    const depth = d.split("/").length;
    if (!levels.has(depth)) levels.set(depth, []);
    levels.get(depth).push(d);
  }
  for (const depth of [...levels.keys()].sort((a, b) => a - b))
    await pool(levels.get(depth), (d) =>
      fs.promises.mkdir(path.join(tree, d), { recursive: true }),
    );
  await pool(plan.files, (f) => link(path.join(storeDir, f), path.join(tree, f)));
  for (const f of plan.copies) {
    fs.copyFileSync(path.join(storeDir, f), path.join(tree, f));
    fs.chmodSync(path.join(tree, f), 0o644);
  }
  for (const { rel, target } of linkTargets) {
    const at = path.join(tree, rel);
    const isDir = fs.statSync(target).isDirectory();
    if (IS_WIN) {
      if (!isDir) throw new Refusal(`link ${rel} is a file link; Windows needs a directory target`);
      symlink(target, at, "junction");
    } else symlink(path.relative(path.dirname(at), target), at, isDir ? "dir" : "file");
  }
}

/** Run `fn` over `items` with at most LINK_CONCURRENCY in flight; rejects on the first failure. */
async function pool(items, fn, n = LINK_CONCURRENCY) {
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) await fn(items[i++]);
    }),
  );
}

/** Store files changed after the seal, or writable again. Walks the whole store (about 10-20 s). */
export function checkStore(storeDir, manifest) {
  const changed = [];
  const writable = [];
  const stack = [storeDir];
  while (stack.length) {
    const cur = stack.pop();
    for (const d of fs.readdirSync(cur, { withFileTypes: true })) {
      const p = path.join(cur, d.name);
      if (d.isSymbolicLink()) continue;
      if (d.isDirectory()) {
        stack.push(p);
        continue;
      }
      if ((d.name === MANIFEST || d.name === PLAN_FILE) && cur === storeDir) continue;
      const st = fs.lstatSync(p);
      if (st.mtimeMs > manifest.sealedAtMs + 1000) changed.push(path.relative(storeDir, p));
      if (st.mode & 0o222) writable.push(path.relative(storeDir, p));
    }
  }
  return { changed, writable };
}

/** Lockfile hash of every registered worktree that still exists; for --stores. */
export function treeLockShas(fromDir, { git = spawnSync } = {}) {
  const r = git("git", ["worktree", "list", "--porcelain"], {
    cwd: fromDir,
    encoding: "utf8",
    windowsHide: true,
  });
  if (r.status !== 0) throw new Error(`git worktree list failed: ${r.stderr}`);
  const out = [];
  for (const line of r.stdout.split(/\r?\n/)) {
    if (!line.startsWith("worktree ")) continue;
    const dir = line.slice(9).trim();
    const lockPath = path.join(dir, "package-lock.json");
    if (!fs.existsSync(lockPath)) continue;
    let marker = null;
    try {
      marker = JSON.parse(fs.readFileSync(path.join(dir, "node_modules", TREE_MARKER), "utf8"));
    } catch {
      /* not installed from a store */
    }
    out.push({
      dir,
      sha: lockSha(fs.readFileSync(lockPath)),
      installedFrom: marker?.lockSha ?? null,
    });
  }
  return out;
}

/** Pure: per store, the trees whose lockfile matches and those installed from it; removable when none match. */
export function storesReport(stores, trees) {
  return stores.map((sha) => {
    const matching = trees.filter((t) => t.sha === sha);
    const installed = trees.filter((t) => t.installedFrom === sha);
    return {
      sha,
      matching: matching.length,
      installed: installed.length,
      removable: matching.length === 0 && installed.length === 0,
    };
  });
}

export function parseArgs(argv) {
  const o = { tree: process.cwd(), dryRun: false, verify: false, stores: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") o.dryRun = true;
    else if (a === "--verify") o.verify = true;
    else if (a === "--stores") o.stores = true;
    else if (a === "--tree" && argv[i + 1]) o.tree = argv[++i];
    else if (a === "--store-step" && argv[i + 1]) o.storeStep = argv[++i];
    else if (a === "--help" || a === "-h") o.help = true;
    else throw new Refusal(`unknown argument ${JSON.stringify(a)}`);
  }
  o.tree = path.resolve(o.tree);
  return o;
}

const secs = (ms) => `${(ms / 1000).toFixed(1)} s`;

export async function main(argv = process.argv.slice(2), deps = {}) {
  const {
    env = process.env,
    run = runCmd,
    log = console.log,
    freeGb = freeGbOf,
    now = Date.now,
  } = deps;
  const o = parseArgs(argv);
  if (o.help) {
    log(
      fs
        .readFileSync(fileURLToPath(import.meta.url), "utf8")
        .split("\n")
        .slice(1, 32)
        .join("\n"),
    );
    return 0;
  }
  if (o.storeStep) return storeStep(path.resolve(o.storeStep), { run, freeGb, log });
  const storeRoot = storeRootFor(env);
  if (o.stores) {
    const shas = fs.existsSync(storeRoot)
      ? fs
          .readdirSync(storeRoot)
          .filter((n) => /^[0-9a-f]{64}$/.test(n) && readManifest(path.join(storeRoot, n)))
      : [];
    const rows = storesReport(shas, (deps.treeLockShas ?? treeLockShas)(o.tree));
    if (!rows.length) log(`tree-install: no stores under ${storeRoot}`);
    for (const r of rows)
      log(
        `${r.sha.slice(0, 12)}  trees with this lockfile: ${r.matching}  installed from it: ${r.installed}  ${r.removable ? "REMOVABLE (report only; nothing deleted)" : "in use"}`,
      );
    return 0;
  }

  const tree = o.tree;
  const lockPath = path.join(tree, "package-lock.json");
  if (!fs.existsSync(path.join(tree, "package.json")) || !fs.existsSync(lockPath))
    throw new Refusal(`${tree} has no package.json + package-lock.json`);
  const sha = lockSha(fs.readFileSync(lockPath));
  const workspaces = workspaceDirs(JSON.parse(fs.readFileSync(lockPath, "utf8")));
  const present = existingModules(tree, workspaces);
  const marker = (() => {
    try {
      return JSON.parse(fs.readFileSync(path.join(tree, "node_modules", TREE_MARKER), "utf8"));
    } catch {
      return null;
    }
  })();
  if (present.length && o.verify && !o.dryRun && marker?.lockSha === sha) {
    log(
      `tree-install: ${tree} is already installed from store ${sha.slice(0, 12)}; running --verify only`,
    );
    const dir = path.join(storeRoot, sha);
    return runVerify(tree, dir, readManifest(dir), { run, log });
  }
  if (present.length)
    throw new Refusal(
      `${tree} already has ${present.join(", ")}. This script never deletes or overwrites; remove them yourself first ` +
        "(a junctioned node_modules must be unlinked, never deleted recursively).",
    );
  const storeDir = path.join(storeRoot, sha);
  let manifest = readManifest(storeDir);
  const sameVolume = () => {
    const a = fs.statSync(nearestExisting(storeRoot)).dev;
    const b = fs.statSync(tree).dev;
    if (a !== b)
      throw new Refusal(
        `store ${storeRoot} and tree ${tree} are on different volumes; set RF_INSTALL_STORE to a folder on the tree's volume`,
      );
  };
  sameVolume();

  if (o.dryRun) {
    log(`tree-install (dry run): tree ${tree}`);
    log(`  lockfile sha256 ${sha}`);
    log(
      `  store ${storeDir}: ${manifest ? `ready (built ${manifest.builtAt})` : `MISSING, would build with npm ci --ignore-scripts under the heavy slot (needs ${MIN_FREE_GB} GB free; ${freeGb(nearestExisting(storeRoot)).toFixed(1)} GB now)`}`,
    );
    if (manifest) {
      const p = planStore(storeDir, workspaces, { sizes: true });
      log(
        `  would make ${p.dirs.length} dirs, hardlink ${p.files.length} files (${(p.bytes / 1e9).toFixed(2)} GB shared, not copied), copy ${p.copies.length}, re-make ${p.links.length} links, leave out ${p.skipped.length} (${[...new Set(p.skipped.map((s) => s.split("/").pop()))].join(", ") || "none"})`,
      );
    }
    log(
      `  then: root postinstall, workspace postinstall (${workspaces.join(", ")}), git hooks${o.verify ? ", --verify checks" : ""}`,
    );
    return 0;
  }

  const t0 = now();
  if (!manifest) manifest = buildStore(tree, storeRoot, sha, { run, freeGb, log, now });
  const tStore = now();
  const plan = loadPlan(storeDir, manifest.workspaces ?? workspaces);
  await materialize(storeDir, tree, plan, { ...deps, builtIn: manifest.builtIn ?? null });
  fs.writeFileSync(
    path.join(tree, "node_modules", TREE_MARKER),
    JSON.stringify(
      { lockSha: sha, store: storeDir, installedAt: new Date(now()).toISOString() },
      null,
      2,
    ),
  );
  const tLink = now();
  log(
    `tree-install: linked ${plan.files.length} files, copied ${plan.copies.length}, ${plan.links.length} links in ${secs(tLink - tStore)}`,
  );

  const steps = [["npm", ["run", "postinstall", "--if-present"], tree]];
  for (const w of workspaces) {
    const pj = JSON.parse(fs.readFileSync(path.join(tree, w, "package.json"), "utf8"));
    if (pj.scripts?.postinstall) steps.push(["npm", ["run", "postinstall"], path.join(tree, w)]);
  }
  for (const [cmd, args, cwd] of steps) {
    log(`tree-install: ${path.relative(tree, cwd) || "."}: ${cmd} ${args.join(" ")}`);
    const s = run(cmd, args, { cwd });
    if (s !== 0) {
      log(`tree-install: FAILED (${s}) in ${cwd}`);
      return 1;
    }
  }
  const hooks = deps.ensureHooks ?? defaultEnsureHooks;
  hooks(tree, log);
  log(
    `tree-install: done in ${secs(now() - t0)} (store ${secs(tStore - t0)}, links ${secs(tLink - tStore)}, postinstall ${secs(now() - tLink)})`,
  );

  return o.verify ? runVerify(tree, storeDir, manifest, { run, log }) : 0;
}

/** --verify: type check (under the heavy slot), one Jest spec that needs the Prisma client, then the store check. */
export function runVerify(tree, storeDir, manifest, { run = runCmd, log = console.log } = {}) {
  const checks = [
    [
      process.execPath,
      [
        path.join(tree, "scripts", "heavy-slot.mjs"),
        "run",
        "--label",
        "tree-install-verify",
        "--",
        "npm",
        "run",
        "check-types",
      ],
      tree,
    ],
    ["npx", ["jest", VERIFY_SPEC.spec], path.join(tree, VERIFY_SPEC.cwd)],
  ];
  for (const [cmd, args, cwd] of checks) {
    log(
      `tree-install --verify: ${cmd === process.execPath ? "node" : cmd} ${args.slice(cmd === process.execPath ? 1 : 0).join(" ")}`,
    );
    const s = run(cmd, args, { cwd });
    if (s !== 0) {
      log(`tree-install --verify: FAILED (${s})`);
      return 1;
    }
  }
  const { changed, writable } = checkStore(storeDir, manifest);
  log(
    `tree-install --verify: store files changed since seal: ${changed.length}, writable again: ${writable.length}`,
  );
  for (const f of [...changed, ...writable].slice(0, 20)) log(`  ${f}`);
  if (changed.length || writable.length) return 1;
  log("tree-install --verify: PASS");
  return 0;
}

let ensureGitHooksFn;
function defaultEnsureHooks(tree, log) {
  try {
    const r = ensureGitHooksFn({ cwd: tree });
    log(`tree-install: ${r.message}`);
  } catch (e) {
    log(`tree-install: could not ensure git hooks: ${e instanceof Error ? e.message : e}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  ({ ensureGitHooks: ensureGitHooksFn } = await import("./lib/check-git-hooks.mjs"));
  try {
    process.exit(await main());
  } catch (e) {
    console.error(`tree-install: ${e instanceof Error ? e.message : e}`);
    process.exit(e instanceof Refusal ? 2 : 1);
  }
}
