#!/usr/bin/env node
// Install a NEW worktree's node_modules in ~1.5 min from a shared, sealed store (infra review A1, part A).
//   node scripts/tree-install.mjs [--tree <dir>]      kill switch: RF_TREE_INSTALL=off (plain npm ci instead)
//   node scripts/tree-install.mjs --gc [--apply [--only <entry>]]   part B GC: report, or remove unreferenced entries
// Store <RF_INSTALL_STORE or ~/.routeflow/install-store>/v2/<sha256 of package-lock.json>: one `npm ci --ignore-scripts`
// per lockfile under the heavy slot (25 GB free needed when queueing AND at slot grant). Sealed only if every lockfile
// package is at its locked version (`npm ls` reports ~1,800 "extraneous" on a clean install, so it cannot gate): plan
// hash, content sha256, sizes and seal time recorded, then the Windows seal: a deny ACE for Everyone on write-data
// and append (icacls (WD,AD) /T). The ACE belongs to the file, so every hardlink shares it, and no tree deleter clears
// it. No read-only flag (B1582): a copy of a read-only file stays read-only, so a tool that re-copies a linked file
// (prisma generate) failed; the flag is cleared on an older store before linking, and kept only under a stand-in seal.
// Tree: its OWN node_modules directories with HARDLINKED files; per tree: every directory, the workspace links (into
// this tree's apps/* and packages/*), npm's .package-lock.json (a copy), .prisma/.cache (left out, written fresh). Then
// root + workspace postinstall (package dist, prisma generate) and git hooks. Before linking: every file's size and
// mtime, and the ACE on the store root plus 64 sampled files (RF_TREE_INSTALL_DEEP=1 also re-hashes all content).
// Self-heal, never blind: a failed check re-hashes every file; content equal to the seal = re-seal (mtime back, read-
// only, ACE) and link; different = rename the store to <sha>.quarantine-<ts> (kept; only --gc removes it, once
// unreferenced) and rebuild it.
// darwin (owner 12-02): the same store, but each tree's files are APFS CLONES (`cp -c`, clonefile), copy-on-write, so a
// tree's write lands on its own blocks and the store needs no seal or read-only flag; each module root is cloned whole,
// then checked against the plan entry for entry. Another volume, a volume that cannot clone, any other host (no seal)
// or the kill switch runs a plain npm ci in the tree. NEVER links node_modules
// itself to another tree or the store (lesson 10-23); refuses a tree with any node_modules. Deletes only its own
// unfinished .building-* folders, and under --gc --apply entries no tree uses (see gcPlan). One store build per lockfile at a time: <sha>.build-lock (atomic mkdir, owner pid; a
// dead owner's lock is broken) makes a second builder wait, then use the sealed store (12-02: two lanes both built one
// and the loser left ~2 GB behind). Disk floors are net of other runs: each run holds 2.5 GB (link) or 5 GB (full
// install) in ~/.routeflow/disk-reservations/<pid>.json from before its first floor check to its end, every check
// subtracts the other live runs' holds, and the 20 GB floor is checked again before postinstall (12-02: nine installs
// each passed the floor at ~22 GB and C: fell to 14 GB). Exit 0 ok, 1 failed, 2 refused.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { freeAfterReservations, reservationDir, reserve } from "./lib/disk-reservations.mjs";
import { acquireLock, releaseLock, sleepSync } from "./lib/mkdir-lock.mjs";
import { MIN_FREE_GB } from "./lib/install-floor.mjs";

export { MIN_FREE_GB }; // the house floor (scripts/lib/install-floor.mjs)
export const FULL_INSTALL_GB = MIN_FREE_GB + 5; // a store build or plain npm ci writes ~2 GB more
// What one run holds in the machine-wide ledger (scripts/lib/disk-reservations.mjs) from its first floor check to its
// end, so concurrent runs see each other: linking plus postinstall and the first builds, or a full npm ci / store build.
export const RESERVE_LINK_GB = 2.5;
export const RESERVE_FULL_GB = 5;
export const FORMAT = 2;
export const MANIFEST = ".tree-install-store.json";
export const PLAN_FILE = ".tree-install-plan.json";
export const TREE_MARKER = ".tree-install.json";
export const ACE = "*S-1-1-0:(WD,AD)"; // Everyone: deny write-data + append (WA would block hardlinking)
export const ACE_SAMPLE = 64;
const RECOVER =
  "delete only the tree's node_modules (janitor --paths, logged, or a plain rm of that one folder; " +
  "never a recursive delete aimed at the store), then re-run";
// A module root <dir>/node_modules is linked as <dir>/.tree-install-partial/node_modules and renamed into place only
// once every file is linked (12-02: a run stopped mid-link left node_modules with 39% of its files, an empty .bin and
// no marker, and a sitting's `npx prisma` failed in it). A stopped run leaves no node_modules at all, and its leftover
// refuses the next run. The staged folder is still named node_modules, so .gitignore already hides it.
export const STAGE_DIR = ".tree-install-partial";
export const stagedRoot = (root) => root.replace(/node_modules$/, `${STAGE_DIR}/node_modules`);
const RECOVER_STAGED =
  `delete only those ${STAGE_DIR}/node_modules folders (janitor --paths, logged, or a plain rm of each one; ` +
  "never a recursive delete aimed at the store), then re-run";
// After postinstall the tree must run these (when the lockfile installs them): `npm exec --no -- <bin> --version`.
export const SMOKE_BINS = ["prisma", "jest"];
const IS_WIN = process.platform === "win32";
const SELF = fileURLToPath(import.meta.url);
// More libuv threads for the parallel link step (read when the pool first starts).
if (!process.env.UV_THREADPOOL_SIZE) process.env.UV_THREADPOOL_SIZE = "32";

export class Refusal extends Error {}

export const BUILD_WAIT_MIN = 120; // RF_TREE_INSTALL_BUILD_WAIT_MIN: the longest a second builder waits on the build lock
const BUILD_LOCK_LABEL = { prefix: "tree-install", holder: "another tree-install store build" };

const HOME_STORE = path.join(os.homedir(), ".routeflow", "install-store");
export const storeRootFor = (env = process.env) =>
  path.join(path.resolve(env.RF_INSTALL_STORE || HOME_STORE), `v${FORMAT}`);
export const lockSha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
export const moduleRoots = (ws) => ["node_modules", ...ws.map((w) => `${w}/node_modules`)];

/** Workspace folders ("apps/api", ...): the targets of the lockfile's `link: true` entries. */
export function workspaceDirs(lock) {
  const out = new Set();
  for (const [key, v] of Object.entries(lock?.packages ?? {})) {
    if (!key.startsWith("node_modules/") || !v?.link || typeof v.resolved !== "string") continue;
    const rel = v.resolved.replace(/\\/g, "/");
    if (!rel.startsWith("..") && !path.isAbsolute(rel) && !rel.includes("node_modules"))
      out.add(rel);
  }
  return [...out].sort();
}

/** By path inside one node_modules root: "skip" (tools write it per tree), "copy" (npm rewrites it), "link". */
export function classify(rel) {
  const first = rel.split("/")[0];
  if (first === ".cache" || first === ".prisma" || rel === TREE_MARKER) return "skip";
  return rel === ".package-lock.json" ? "copy" : "link";
}

/** Target in the tree for a store link; it must resolve inside the store (or the temp folder npm ran in). */
export function rebaseLink(raw, linkInStore, storeDir, treeDir, builtIn = null) {
  const clean = (p) => path.resolve(String(p).replace(/^\\\\\?\\/, ""));
  const abs = path.isAbsolute(raw) ? clean(raw) : path.resolve(path.dirname(linkInStore), raw);
  for (const base of builtIn ? [storeDir, builtIn] : [storeDir]) {
    const rel = path.relative(clean(base), abs);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) return path.join(treeDir, rel);
  }
  throw new Refusal(`store link ${linkInStore} points outside the store (${raw})`);
}

/** Walk the store's node_modules roots: { dirs, files: [rel, size][], copies, links: {rel, raw}[] }. */
export function planStore(storeDir, workspaces) {
  const plan = { dirs: [], files: [], copies: [], links: [] };
  for (const root of moduleRoots(workspaces)) {
    if (!fs.existsSync(path.join(storeDir, root))) continue;
    plan.dirs.push(root);
    const stack = [""];
    while (stack.length) {
      const sub = stack.pop();
      for (const d of fs.readdirSync(path.join(storeDir, root, sub), { withFileTypes: true })) {
        const inRoot = sub ? `${sub}/${d.name}` : d.name;
        const rel = `${root}/${inRoot}`;
        const kind = classify(inRoot);
        if (kind === "skip") continue;
        if (d.isSymbolicLink())
          plan.links.push({ rel, raw: fs.readlinkSync(path.join(storeDir, rel)) });
        else if (d.isDirectory()) (plan.dirs.push(rel), stack.push(inRoot));
        else if (kind === "copy") plan.copies.push(rel);
        else plan.files.push([rel, fs.lstatSync(path.join(storeDir, rel)).size]);
      }
    }
  }
  return plan;
}

/** Lockfile packages missing from the store or at another version (an optional one may be absent). */
export function lockfileMismatches(storeDir, lock) {
  const bad = [];
  for (const [key, v] of Object.entries(lock.packages ?? {})) {
    if (!key.includes("node_modules/") || v.link) continue;
    const pj = path.join(storeDir, key, "package.json");
    if (!fs.existsSync(pj)) {
      if (!v.optional) bad.push(`${key}: missing`);
    } else if (v.version && readJson(pj)?.version !== v.version)
      bad.push(`${key}: not ${v.version}`);
  }
  return bad;
}

/** One sha256 over every planned file's path and content. */
export function contentHash(storeDir, plan) {
  const h = crypto.createHash("sha256");
  for (const [rel] of plan.files)
    h.update(`${rel}\0`).update(fs.readFileSync(path.join(storeDir, rel)));
  return h.digest("hex");
}

/** Pre-link check: format and lockfile match, every file's size and mtime, the ACE on the root and a fixed sample.
 *  A cleared read-only flag alone is not a fault (tree deleters clear it; the ACE still holds). opts.readOnly, an
 *  array, collects the files that still carry the flag (B1582: the caller clears it where the ACE seals). */
export function checkStore(storeDir, manifest, plan, sha, opts = {}) {
  const { acl = winAcl, deep = false, offset = Date.now(), sample: size = ACE_SAMPLE } = opts;
  if (manifest?.format !== FORMAT || manifest.lockSha !== sha)
    return [`manifest is not format ${FORMAT} for this lockfile`];
  const bad = [];
  for (const [rel, size] of plan.files) {
    const st = fs.statSync(path.join(storeDir, rel), { throwIfNoEntry: false });
    if (!st) bad.push(`${rel}: missing`);
    else if (st.size !== size) bad.push(`${rel}: size ${st.size}, sealed ${size}`);
    else if (st.mtimeMs > manifest.sealedAtMs + 1000) bad.push(`${rel}: changed after the seal`);
    else if (opts.readOnly && !(st.mode & 0o200)) opts.readOnly.push(rel);
  }
  const step = Math.max(1, Math.ceil(plan.files.length / size)); // the start rotates run to run
  const sample = plan.files
    .filter((_, i) => i % step === offset % step)
    .map(([r]) => path.join(storeDir, r));
  const unsealed = acl.missing([storeDir, ...sample]);
  if (unsealed.length)
    bad.push(`deny ACE missing on ${unsealed.length} of ${sample.length + 1} sampled`);
  if (deep && !sameContent(storeDir, plan, manifest)) bad.push(CHANGED);
  return bad;
}
const CHANGED = "content hash differs from the seal";
const sameContent = (storeDir, plan, manifest) => {
  try {
    return contentHash(storeDir, plan) === manifest.contentSha;
  } catch {
    return false; // a missing or unreadable file: not the sealed content
  }
};

/**
 * The ONLY delete under the store root (lead ruling 2026-12-01): a link entry (unlinked, never followed) or a path
 * strictly inside this run's own build before its manifest is written. Anything else throws, so no path recurses
 * into a store; a quarantine is a rename. The self-test pins that tree-install.mjs has no other delete call.
 */
export function storeRemove(p, ownBuild = null) {
  const st = fs.lstatSync(p, { throwIfNoEntry: false });
  if (!st) return;
  if (st.isSymbolicLink()) {
    try {
      fs.unlinkSync(p);
    } catch {
      fs.rmdirSync(p); // a Windows junction: the entry goes, its target is untouched
    }
    return;
  }
  // Part B GC (lead 2026-12-02): this run's own renamed entry, directly in a store root (`v<N>`), after the GC checks.
  const gcOwn = new RegExp(`\\.gc-${process.pid}-\\d+$`).test(path.basename(p));
  if (gcOwn && /^v\d+$/.test(path.basename(path.dirname(p))) && st.isDirectory()) {
    fs.rmSync(p, { recursive: true, force: true });
    return;
  }
  const rel = ownBuild ? path.relative(ownBuild, p) : "";
  const own = !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
  const building = !!ownBuild && path.basename(ownBuild).includes(`.building-${process.pid}-`);
  if (!own || !building || fs.existsSync(path.join(ownBuild, MANIFEST)))
    throw new Error(
      `tree-install: refused to delete ${p} (store-root guard: link entries, own build and own GC entry only)`,
    );
  fs.rmSync(p, { recursive: true, force: true });
}

/** The store's link entries: the plan holds them and each tree gets its own; unlinked, never followed. */
function dropLinks(storeDir, plan) {
  for (const { rel } of plan.links) {
    const p = path.join(storeDir, rel);
    if (fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) storeRemove(p);
  }
}

/**
 * B1582: whether store files carry the read-only flag. A copy of a read-only file is read-only (Windows CopyFile keeps
 * the attribute but not the ACE), so a tool that copies a linked file and later copies it again fails with EPERM
 * (prisma generate: @prisma/client/runtime -> .prisma/client). Where the deny ACE refuses writes (acl.denyWrite) the
 * flag guards nothing more, so the store carries none; it stays only under a stand-in seal, its only guard.
 */
const wantReadOnly = (acl) => !acl?.denyWrite && !acl?.clone;
function setReadOnly(p, mode, readOnly) {
  if (readOnly && mode & 0o222) fs.chmodSync(p, mode & 0o555);
  else if (!readOnly && !(mode & 0o200)) fs.chmodSync(p, mode | 0o200);
}

/** After a full re-hash matched the seal: put back what a check can see (mtime, the read-only flag, the ACE). */
export function reseal(storeDir, plan, manifest, acl = winAcl) {
  const back = new Date(manifest.sealedAtMs - 1000);
  for (const [rel] of plan.files) {
    const p = path.join(storeDir, rel);
    const st = fs.statSync(p);
    if (st.mtimeMs > manifest.sealedAtMs + 1000) fs.utimesSync(p, back, back);
    setReadOnly(p, st.mode, wantReadOnly(acl));
  }
  dropLinks(storeDir, plan); // a store built by part A still has them, dangling
  acl.seal(storeDir);
}

const freeGbOf = (dir) => {
  const s = fs.statfsSync(dir);
  return (s.bavail * s.bsize) / 1e9;
};
const nearestExisting = (p) => (fs.existsSync(p) ? p : nearestExisting(path.dirname(p)));
const readJson = (p) => {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
};

const PS_MISSING =
  'foreach ($p in ($env:RF_ACE_PATHS -split "`n")) { if ($p) { $r = (Get-Acl -LiteralPath $p).GetAccessRules(' +
  "$true, $true, [Security.Principal.SecurityIdentifier]) | Where-Object { $_.AccessControlType -eq 'Deny' -and " +
  "$_.IdentityReference.Value -eq 'S-1-1-0' -and (([int]$_.FileSystemRights) -band 6) -eq 6 }; if (-not $r) { $p } } }";
// \\?\ lifts the 260-char MAX_PATH limit for icacls and Get-Acl; store paths pass it (a 64-hex sha dir, deep packages)
const LONG = "\\\\?\\";
const long = (p) => (p.startsWith(LONG) ? p : LONG + path.resolve(p));
/** The Windows seal. seal(dir): the deny ACE on dir and everything in it. missing(paths): the paths without it.
 *  denyWrite: the ACE itself refuses writes, so store files need no read-only flag (B1582). */
export const winAcl = {
  denyWrite: true,
  seal(dir) {
    const opts = { encoding: "utf8", windowsHide: true };
    const r = spawnSync("icacls", [long(dir), "/deny", ACE, "/T", "/C", "/Q"], opts);
    // /C exits 0 even when files failed; stdout ends "Successfully processed N files; Failed processing M files"
    const [ok, failed] = (String(r.stdout).match(/\d+/g) ?? []).slice(-2).map(Number);
    if (r.status !== 0 || failed !== 0)
      throw new Error(`icacls sealed ${ok} of ${ok + failed} paths in ${dir} (exit ${r.status})`);
  },
  missing(paths) {
    const env = { ...process.env, RF_ACE_PATHS: paths.map(long).join("\n") };
    const args = ["-NoProfile", "-NonInteractive", "-Command", PS_MISSING];
    const r = spawnSync("powershell", args, { env, encoding: "utf8", windowsHide: true });
    if (r.status !== 0) return paths;
    return r.stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((p) => p.slice(LONG.length));
  },
};

/**
 * darwin: APFS clones instead of a seal. A tree gets copy-on-write clones of the store's files (never hardlinks), so a
 * write in a tree changes only that tree's blocks and the store needs no ACE and no read-only flag (B1582). The store
 * is still checked (size and mtime of every planned file) before each tree is filled.
 */
export const cloneSeal = { clone: true, seal() {}, missing: () => [] };

/** The store seal for a host: Windows = the deny ACE (hardlinks), darwin = APFS clones, anything else = none. */
export const sealFor = (platform = process.platform) =>
  platform === "win32" ? winAcl : platform === "darwin" ? cloneSeal : null;

/** `cp -cR src dst`: clonefile(2) for a file or a whole folder (dst must not exist for a folder). Throws on failure. */
export function cpClone(src, dst) {
  const r = spawnSync("cp", ["-cR", src, dst], { encoding: "utf8" });
  if (r.status !== 0)
    throw new Error(`cp -c ${src} -> ${dst} exited ${r.status}: ${String(r.stderr).trim()}`);
}

export function runCmd(cmd, args, { cwd, env = process.env } = {}) {
  const shell = IS_WIN && !path.isAbsolute(cmd);
  return spawnSync(cmd, args, { cwd, env, stdio: "inherit", shell, windowsHide: true }).status ?? 1;
}

/** Inside the heavy slot: re-check the floor at grant time, then `npm ci --ignore-scripts` in `dir`. 2 = refused. */
export function storeStep(dir, { run = runCmd, freeGb = freeGbOf, log = console.log } = {}) {
  const free = freeGb(dir);
  if (!(free >= FULL_INSTALL_GB)) {
    log(
      `tree-install: refused at slot grant: ${free.toFixed(1)} GB free, needs ${FULL_INSTALL_GB} GB`,
    );
    return 2;
  }
  return run("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: dir });
}

/** `node scripts/heavy-slot.mjs run --label <label> -- node tree-install.mjs --store-step <dir>` */
function underSlot(tree, label, dir, run) {
  const step = ["run", "--label", label, "--", process.execPath, SELF, "--store-step", dir];
  return run(process.execPath, [path.join(tree, "scripts", "heavy-slot.mjs"), ...step], {
    cwd: dir,
    env: { ...process.env, RF_DISK_RESERVATION_OWNER: String(process.pid) }, // the slot step is part of this run
  });
}

function floorOrRefuse(where, freeGb, what, need = FULL_INSTALL_GB) {
  const free = freeGb(nearestExisting(where));
  if (!(free >= need))
    throw new Refusal(
      `${what} refused: ${free.toFixed(1)} GB free, needs ${need} GB${freeGb.note ?? ""}`,
    );
}

/** Build, check and seal the store for `tree`'s lockfile (temp folder, then rename). Returns the manifest. */
/**
 * Take `<storeRoot>/<sha>.build-lock`. Returns the lock path, or null when the holder sealed the store while this run
 * waited (use it). Past the wait bound: Refusal (exit 2).
 */
function takeBuildLock(storeRoot, sha, { log, pollMs, waitMs }) {
  const p = path.join(storeRoot, `${sha}.build-lock`);
  const sealed = path.join(storeRoot, sha, MANIFEST);
  const busy = new Error("busy");
  const once = () => {
    try {
      acquireLock(p, `store ${sha.slice(0, 12)}`, p, () => { throw busy; }, 0, BUILD_LOCK_LABEL); // prettier-ignore
      return true;
    } catch (e) {
      if (e === busy) return false;
      throw e;
    }
  };
  const start = Date.now();
  let said = false;
  while (!once()) {
    if (fs.existsSync(sealed)) return null;
    if (!said) {
      const pid = readJson(path.join(p, "owner.json"))?.pid ?? "?";
      log(
        `tree-install: pid ${pid} is building store ${sha.slice(0, 12)}; waiting for it (up to ${Math.round(waitMs / 60_000)} min), then using it`,
      );
      said = true;
    }
    if (Date.now() - start >= waitMs)
      throw new Refusal(
        `waited ${Math.round((Date.now() - start) / 60_000)} min on ${p} (another run's store build); nothing was installed`,
      );
    sleepSync(pollMs);
  }
  return p;
}

/** One build per lockfile at a time: wait on the build lock, then build (or use what the holder sealed). */
export function buildStore(tree, storeRoot, sha, deps = {}) {
  const { env = process.env, log = console.log, lockPollMs = 2000, freeGb = freeGbOf } = deps;
  floorOrRefuse(storeRoot, freeGb, "store build"); // before any write; re-checked once the lock is held
  const n = Number(env.RF_TREE_INSTALL_BUILD_WAIT_MIN);
  const waitMs = (Number.isFinite(n) && n > 0 ? n : BUILD_WAIT_MIN) * 60_000;
  fs.mkdirSync(storeRoot, { recursive: true });
  const held = takeBuildLock(storeRoot, sha, { log, pollMs: lockPollMs, waitMs });
  const sealed = () => readJson(path.join(storeRoot, sha, MANIFEST));
  if (!held) {
    log(`tree-install: another run sealed ${sha.slice(0, 12)} while this one waited; using it`);
    return sealed();
  }
  try {
    const other = sealed(); // sealed between the caller's look and this lock
    if (other) {
      log(`tree-install: another run sealed ${sha.slice(0, 12)} first; using it`);
      return other;
    }
    return buildStoreHeld(tree, storeRoot, sha, deps);
  } finally {
    releaseLock(held, undefined, BUILD_LOCK_LABEL);
  }
}

function buildStoreHeld(tree, storeRoot, sha, deps) {
  const { run = runCmd, freeGb = freeGbOf, log = console.log, now = Date.now, acl = winAcl } = deps;
  floorOrRefuse(storeRoot, freeGb, "store build");
  fs.mkdirSync(storeRoot, { recursive: true });
  for (const d of fs.readdirSync(storeRoot)) {
    const pid = Number(/\.building-(\d+)-/.exec(d)?.[1]);
    if (pid && !alive(pid)) log(`tree-install: ${d} is an ended run's build; left for part B's GC`);
  }
  const tmp = path.join(storeRoot, `${sha}.building-${process.pid}-${now()}`);
  const lock = JSON.parse(fs.readFileSync(path.join(tree, "package-lock.json"), "utf8"));
  const workspaces = workspaceDirs(lock);
  const skeleton = ["package.json", "package-lock.json", ".npmrc"];
  skeleton.push(...workspaces.map((w) => `${w}/package.json`));
  for (const f of skeleton.filter((s) => fs.existsSync(path.join(tree, s)))) {
    fs.mkdirSync(path.dirname(path.join(tmp, f)), { recursive: true });
    fs.copyFileSync(path.join(tree, f), path.join(tmp, f));
  }
  log(`tree-install: building store ${sha.slice(0, 12)} under the heavy slot`);
  const status = underSlot(tree, "tree-install-store", tmp, run);
  if (status === 2) throw new Refusal(`store build refused at slot grant (disk floor): ${tmp}`);
  if (status !== 0) throw new Error(`store build: npm ci exited ${status}; left at ${tmp}`);
  for (const root of moduleRoots(workspaces))
    for (const gen of [".cache", ".prisma"]) storeRemove(path.join(tmp, root, gen), tmp);
  const bad = lockfileMismatches(tmp, lock);
  if (bad.length)
    throw new Error(
      `store build: ${bad.length} lockfile packages wrong: ${bad.slice(0, 3).join("; ")}`,
    );
  const plan = planStore(tmp, workspaces);
  const contentSha = contentHash(tmp, plan);
  const planJson = JSON.stringify(plan);
  const planSha = lockSha(Buffer.from(planJson));
  const manifest = { format: FORMAT, lockSha: sha, workspaces, builtIn: tmp, contentSha, planSha };
  fs.writeFileSync(path.join(tmp, PLAN_FILE), planJson);
  dropLinks(tmp, plan);
  for (const [rel] of plan.files)
    setReadOnly(path.join(tmp, rel), fs.statSync(path.join(tmp, rel)).mode, wantReadOnly(acl));
  manifest.sealedAtMs = now();
  fs.writeFileSync(path.join(tmp, MANIFEST), JSON.stringify(manifest, null, 2));
  for (const f of [PLAN_FILE, MANIFEST]) fs.chmodSync(path.join(tmp, f), 0o444);
  acl.seal(tmp);
  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(tmp, path.join(storeRoot, sha));
      return manifest;
    } catch (e) {
      const other = readJson(path.join(storeRoot, sha, MANIFEST));
      if (other) {
        log(`tree-install: another run sealed ${sha.slice(0, 12)} first; using it (left ${tmp})`);
        return other;
      }
      if (attempt === 5 || !["EPERM", "EBUSY", "EACCES"].includes(e.code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000 * attempt); // scanner lock
    }
  }
}

const alive = (pid) => {
  try {
    return process.kill(pid, 0) || true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

/** Where `rel` is written while a run is in progress: under its module root's staged folder. */
export function stagedRel(rel, roots) {
  const root = roots
    .filter((r) => rel === r || rel.startsWith(`${r}/`))
    .sort((a, b) => b.length - a.length)[0];
  return root ? `${stagedRoot(root)}${rel.slice(root.length)}` : rel;
}

/** A folder rename, retried on the transient Windows locks (antivirus, indexer) that a fresh tree attracts. */
function renameDir(from, to, tries = 10) {
  for (let i = 1; ; i++) {
    try {
      return fs.renameSync(from, to);
    } catch (e) {
      if (i >= tries || !["EPERM", "EBUSY", "EACCES"].includes(e.code)) throw e;
      sleepSync(200 * i);
    }
  }
}

/** Run `fn` over `items`, 64 at a time. */
async function pool(items, fn, n = 64) {
  let i = 0;
  const worker = async () => {
    while (i < items.length) await fn(items[i++]);
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
}

/** Where each store link goes in the tree: a workspace folder that exists in the tree, or (macOS/Linux, where npm
 *  writes each .bin entry as a symlink) a package path the plan itself holds under a module root. Anything else is
 *  refused here, before the first write. */
export function linkTargets(storeDir, tree, plan, workspaces, builtIn = null) {
  const roots = moduleRoots(workspaces);
  const held = new Set([
    ...plan.dirs,
    ...plan.files.map(([r]) => r),
    ...plan.copies,
    ...plan.links.map((l) => l.rel),
  ]);
  return plan.links.map(({ rel, raw }) => {
    const target = rebaseLink(raw, path.join(storeDir, rel), storeDir, tree, builtIn);
    const to = path.relative(tree, target).split(path.sep).join("/");
    if (roots.some((r) => to.startsWith(`${r}/`))) {
      if (!held.has(to)) throw new Refusal(`link ${rel} -> ${to}: not in the store plan`);
      return { rel, at: path.join(tree, rel), target, inPackage: true };
    }
    if (!workspaces.includes(to)) throw new Refusal(`link ${rel} -> ${to}: not a workspace folder`);
    if (!fs.statSync(target, { throwIfNoEntry: false })?.isDirectory())
      throw new Refusal(`link ${rel} needs the workspace folder ${to} in the tree`);
    return { rel, at: path.join(tree, rel), target };
  });
}

/** Every entry under the module roots, as plan-relative paths: { dirs, files } (links listed as files). `at` maps a
 *  plan path to where it is on disk (its staged folder while a run is in progress). */
function treeEntries(roots, at) {
  const dirs = [];
  const files = [];
  for (const root of roots) {
    if (!fs.existsSync(at(root))) continue;
    dirs.push(root);
    const stack = [root];
    while (stack.length) {
      const rel = stack.pop();
      for (const d of fs.readdirSync(at(rel), { withFileTypes: true })) {
        const child = `${rel}/${d.name}`;
        if (d.isDirectory()) (dirs.push(child), stack.push(child));
        else files.push(child);
      }
    }
  }
  return { dirs: dirs.sort(), files: files.sort() };
}

/** darwin: clone each module root whole into its staged folder, then require it to hold exactly the plan's entries. */
function cloneRoots(storeDir, plan, roots, clone, at) {
  for (const root of roots) {
    fs.mkdirSync(path.dirname(at(root)), { recursive: true });
    clone(path.join(storeDir, root), at(root));
  }
  for (const rel of plan.copies) fs.chmodSync(at(rel), 0o644);
  const got = treeEntries(roots, at);
  const want = {
    dirs: [...plan.dirs].sort(),
    files: [...plan.files.map(([rel]) => rel), ...plan.copies].sort(),
  };
  const planned = new Set(want.files);
  const extra = got.files.filter((f) => !planned.has(f));
  if (JSON.stringify(got) !== JSON.stringify(want))
    throw new Error(
      `cloned tree differs from the store plan (${got.files.length} files, plan ${want.files.length}` +
        `${extra.length ? `; not in the plan: ${extra.slice(0, 3).join(", ")}` : ""})`,
    );
}

/** Hardlink (or, darwin, clone) / copy / re-link the plan into the tree. Every link target is judged before the first
 *  write. Each module root is built as <dir>/.tree-install-partial/node_modules and renamed into place only when
 *  complete, the root node_modules (with `marker`) last, so a run that stops part-way never leaves a node_modules that
 *  looks installed. */
export async function materialize(
  storeDir,
  tree,
  plan,
  {
    builtIn = null,
    workspaces = [],
    marker = null,
    clone = null,
    link = (a, b) => fs.promises.link(a, b),
  } = {},
) {
  const targets = linkTargets(storeDir, tree, plan, workspaces, builtIn);
  const roots = moduleRoots(workspaces).filter((r) => plan.dirs.includes(r));
  const at = (rel) => path.join(tree, stagedRel(rel, roots));
  if (clone) cloneRoots(storeDir, plan, roots, clone, at);
  else {
    const levels = new Map(); // parents before children; each level in parallel
    for (const d of plan.dirs) {
      const depth = d.split("/").length;
      levels.set(depth, [...(levels.get(depth) ?? []), d]);
    }
    for (const depth of [...levels.keys()].sort((a, b) => a - b))
      await pool(levels.get(depth), (d) => fs.promises.mkdir(at(d), { recursive: true }));
    await pool(plan.files, ([rel]) => link(path.join(storeDir, rel), at(rel)));
    for (const rel of plan.copies) {
      fs.copyFileSync(path.join(storeDir, rel), at(rel));
      fs.chmodSync(at(rel), 0o644);
    }
  }
  for (const { rel, at: final, target, inPackage } of targets) {
    // A staged root is one level deeper than the final one: each relative link is computed from its final path and is
    // only read after the rename puts it there.
    if (IS_WIN && !inPackage) fs.symlinkSync(target, at(rel), "junction");
    else
      fs.symlinkSync(
        path.relative(path.dirname(final), target),
        at(rel),
        inPackage ? "file" : "dir",
      );
  }
  if (marker && roots.includes("node_modules"))
    fs.writeFileSync(path.join(at("node_modules"), TREE_MARKER), JSON.stringify(marker));
  // The emptied .tree-install-partial folders stay (git shows no empty folder; tree-install deletes nothing but
  // through storeRemove).
  for (const r of [...roots].reverse()) renameDir(at(r), path.join(tree, r));
}

/** The installed tree must run its own tools: `npm exec --no -- <bin> --version` for each SMOKE_BINS entry the
 *  lockfile installs. On a failure every module root goes back to its .tree-install-partial folder (the next run
 *  refuses with the recovery steps) and the install fails: never a tree that looks installed and is not. */
export function smokeTree(tree, plan, workspaces, { run, log, bins = SMOKE_BINS }) {
  const have = new Set(plan.files.map(([rel]) => rel));
  const ran = [];
  for (const bin of bins) {
    if (!have.has(`node_modules/.bin/${bin}`)) continue; // this lockfile does not install it
    const args = ["exec", "--no", "--", bin, "--version"];
    const code = run("npm", args, { cwd: tree });
    if (code === 0) {
      ran.push(bin);
      continue;
    }
    const moved = [];
    for (const r of moduleRoots(workspaces))
      if (fs.lstatSync(path.join(tree, r), { throwIfNoEntry: false })) {
        fs.mkdirSync(path.join(tree, path.dirname(stagedRoot(r))), { recursive: true });
        renameDir(path.join(tree, r), path.join(tree, stagedRoot(r)));
        moved.push(r);
      }
    log(
      `tree-install: SMOKE FAILED: npm ${args.join(" ")} exited ${code} in ${tree}. The tree is NOT installed: ` +
        `${moved.join(", ")} moved under ${STAGE_DIR}; ${RECOVER_STAGED}.`,
    );
    return 1;
  }
  if (ran.length) log(`tree-install: smoke ok: ${ran.join(", ")} --version`);
  return 0;
}

/** B1609: `prisma generate` copies runtime files out of the store-linked @prisma/client, and a copy keeps the
 *  read-only flag (B1582). When the store carried that flag (store code from before B1582 puts it back), the tree's
 *  generated copies came out read-only and the next generate after a schema change failed with EPERM. After
 *  postinstall, every private (single-link) read-only file under each module root's .prisma is made writable; a
 *  file with more than one link is a store link and is never touched. Attribute only: no content changes. A non-zero
 *  count means the store was read-only when generate ran. Returns the count. */
export function clearPrivateReadOnly(tree, workspaces, { log }) {
  let n = 0;
  const walk = (dir) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        const st = fs.statSync(p);
        if (st.nlink === 1 && !(st.mode & 0o200)) {
          fs.chmodSync(p, st.mode | 0o200);
          n++;
        }
      }
    }
  };
  for (const r of moduleRoots(workspaces)) walk(path.join(tree, r, ".prisma"));
  if (n)
    log(
      `tree-install: cleared the read-only flag on ${n} private file${n === 1 ? "" : "s"} under .prisma ` +
        "(B1609: the store was read-only when prisma generate copied them)",
    );
  return n;
}

/** What `npm ci` would run after install, minus husky: root and workspace postinstall, then the git hooks. */
/** W-1959: the generated prisma client after postinstall. Checked as files (a createRequire from apps/api would walk up
 *  into a parent's node_modules and call a bare tree installed): `.prisma/client/default.js` under a module root. Only
 *  where apps/api's postinstall is `prisma generate`; a tree whose lockfile has no prisma has nothing to assert. */
export function prismaClientPresent(tree, workspaces) {
  const generates = readJson(path.join(tree, "apps", "api", "package.json"))?.scripts?.postinstall;
  if (!/prisma generate/.test(generates ?? "")) return true;
  return moduleRoots(workspaces).some((r) =>
    fs.existsSync(path.join(tree, r, ".prisma", "client", "default.js")),
  );
}

async function afterInstall(
  tree,
  workspaces,
  { run, log, ensureHooks, freeGb, checkClient = prismaClientPresent },
) {
  // Postinstall (package builds, prisma generate) writes after the link-time check: re-check, net of other runs.
  try {
    floorOrRefuse(tree, freeGb, "postinstall", MIN_FREE_GB);
  } catch (e) {
    e.message +=
      ". The tree is linked; once there is room, run `npm run postinstall` at the root and in apps/api, then ensure-git-hooks";
    throw e;
  }
  const steps = [[tree, ["run", "postinstall", "--if-present"]]];
  for (const w of workspaces)
    if (readJson(path.join(tree, w, "package.json"))?.scripts?.postinstall)
      steps.push([path.join(tree, w), ["run", "postinstall"]]);
  for (const [cwd, args] of steps) {
    log(`tree-install: ${path.relative(tree, cwd) || "."}: npm ${args.join(" ")}`);
    if (run("npm", args, { cwd }) !== 0) {
      log(`tree-install: FAILED in ${cwd}`);
      return 1;
    }
  }
  if (!checkClient(tree, workspaces)) {
    log(
      "tree-install: the prisma client was not generated (.prisma/client/default missing) and the tree is NOT usable: " +
        "run `cd apps/api && npx prisma generate`",
    );
    return 1;
  }
  await ensureHooks(tree, log);
  return 0;
}

// ---- Part B GC (lead ruling 2026-12-02; the owner's 12-01 bar: "GC removes only unreferenced entries") ----------
// `tree-install --gc` reports; `--gc --apply [--only <entry>]` removes. An entry under the store root goes only if it
// is not the current lockfile's store, no tree marker names it, every file in it has one link (no tree shares its
// data), and, for a .building leftover or a killed GC's folder, its pid is dead. Removal: take that sha's build lock,
// rename to <entry>.gc-<pid>-<ts>, re-check the links on the renamed folder (a tree may have linked meanwhile: rename
// back and keep it), then delete through storeRemove's one GC case.
const GC_WHY = {
  current: "the current lockfile's store",
  marker: "a tree marker names it",
  links: "a file in it has more than one link",
  live: "its build is still running",
  gcLive: "a running GC owns it",
  lock: "a build lock",
  other: "not a store entry",
  locked: "a build of that lockfile holds its lock",
};

export function gcEntryKind(name) {
  if (/^[0-9a-f]{64}\.build-lock$/.test(name)) return { kind: "lock" };
  const gc = /^([0-9a-f]{64}).*\.gc-(\d+)-\d+$/.exec(name);
  if (gc) return { kind: "gc", sha: gc[1], pid: Number(gc[2]) };
  if (/^[0-9a-f]{64}$/.test(name)) return { kind: "store", sha: name };
  const b = /^([0-9a-f]{64})\.building-(\d+)-\d+$/.exec(name);
  if (b) return { kind: "building", sha: b[1], pid: Number(b[2]) };
  const q = /^([0-9a-f]{64})\.quarantine-\d+$/.exec(name);
  if (q) return { kind: "quarantine", sha: q[1] };
  return { kind: "other" };
}

/** Files under dir; stops at the first with more than one link when `stopAtLink` (returns -1 then). */
function walkLinks(dir, stopAtLink) {
  let files = 0;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile()) {
        files++;
        if (stopAtLink && fs.lstatSync(p).nlink > 1) return -1;
      }
    }
  }
  return files;
}

const samePath = (a, b) =>
  IS_WIN
    ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
    : path.resolve(a) === path.resolve(b);

/** One entry's verdict: { remove, why, files }. */
function gcJudge(storeRoot, name, { markers, keepShas, isAlive }) {
  const k = gcEntryKind(name);
  const p = path.join(storeRoot, name);
  if (k.kind === "lock") return { ...k, remove: false, why: GC_WHY.lock };
  if (k.kind === "other" || !fs.lstatSync(p).isDirectory())
    return { kind: "other", remove: false, why: GC_WHY.other };
  if (k.kind === "store" && keepShas.includes(k.sha))
    return { ...k, remove: false, why: GC_WHY.current };
  if (k.kind === "building" && isAlive(k.pid)) return { ...k, remove: false, why: GC_WHY.live };
  if (k.kind === "gc" && isAlive(k.pid)) return { ...k, remove: false, why: GC_WHY.gcLive };
  if (markers.some((m) => samePath(m, p))) return { ...k, remove: false, why: GC_WHY.marker };
  const files = walkLinks(p, true);
  if (files < 0) return { ...k, remove: false, why: GC_WHY.links };
  return { ...k, remove: true, files };
}

const treeMarkers = (trees) =>
  trees.map((t) => readJson(path.join(t, "node_modules", TREE_MARKER))?.store).filter(Boolean);

/** The GC report: every entry under the store root, sorted, each `remove` or kept with a reason. */
export function gcPlan(storeRoot, { trees = [], keepShas = [], isAlive = alive } = {}) {
  if (!fs.existsSync(storeRoot)) return [];
  const markers = treeMarkers(trees);
  return fs
    .readdirSync(storeRoot)
    .sort()
    .map((name) => ({ name, ...gcJudge(storeRoot, name, { markers, keepShas, isAlive }) }));
}

function gcApply(storeRoot, plan, o) {
  const { only, log, now, afterRename = () => {}, trees, keepShas, isAlive } = o;
  for (const e of plan.filter((x) => x.remove && (!only || x.name === only))) {
    const lock = path.join(storeRoot, `${e.sha}.build-lock`);
    try {
      acquireLock(lock, `gc ${e.sha.slice(0, 12)}`, lock, () => { throw new Refusal("busy"); }, 0, BUILD_LOCK_LABEL); // prettier-ignore
    } catch (err) {
      if (!(err instanceof Refusal)) throw err;
      log(`tree-install: gc keep ${e.name} (${GC_WHY.locked})`);
      continue;
    }
    try {
      const again = gcJudge(storeRoot, e.name, { markers: treeMarkers(trees), keepShas, isAlive });
      if (!again.remove) {
        log(`tree-install: gc keep ${e.name} (${again.why}, seen under the lock)`);
        continue;
      }
      const from = path.join(storeRoot, e.name);
      const to = path.join(
        storeRoot,
        `${e.name.replace(/\.gc-\d+-\d+$/, "")}.gc-${process.pid}-${now()}`,
      );
      fs.renameSync(from, to);
      afterRename(to);
      if (walkLinks(to, true) < 0) {
        fs.renameSync(to, from);
        log(`tree-install: gc keep ${e.name} (a link appeared during GC; put back)`);
        continue;
      }
      storeRemove(to);
      log(`tree-install: gc removed ${e.name} (${e.kind}, ${e.files} files)`);
    } finally {
      releaseLock(lock, undefined, BUILD_LOCK_LABEL);
    }
  }
}

/** Trees that may name a store: this repo's worktrees and every folder in the wt root beside the main checkout. */
function defaultGcTrees(cwd) {
  const git = (args) =>
    spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).stdout?.trim() ?? "";
  const listed = git(["worktree", "list", "--porcelain"])
    .split(/\r?\n/)
    .filter((l) => l.startsWith("worktree "))
    .map((l) => l.slice("worktree ".length));
  const common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const wt = common ? path.join(path.dirname(path.dirname(common)), "wt") : null;
  const inWt = wt && fs.existsSync(wt) ? fs.readdirSync(wt).map((n) => path.join(wt, n)) : [];
  return [...new Set([...listed, ...inWt].map((p) => path.resolve(p)))];
}

/** The shas GC never removes: the lockfile of origin/master and of the tree it runs in. No origin lockfile: refuse. */
function defaultKeepShas(cwd) {
  const r = spawnSync("git", ["show", "origin/master:package-lock.json"], {
    cwd,
    maxBuffer: 256 * 1024 * 1024,
    windowsHide: true,
  });
  if (r.status !== 0) throw new Refusal("cannot read origin/master's package-lock.json; GC needs it to keep the current store"); // prettier-ignore
  const shas = [lockSha(r.stdout)];
  const own = path.join(cwd, "package-lock.json");
  if (fs.existsSync(own)) shas.push(lockSha(fs.readFileSync(own)));
  return shas;
}

async function gcMain(o, deps) {
  const { env = process.env, log = console.log, now = Date.now } = deps;
  const storeRoot = storeRootFor(env);
  const trees = deps.gcTrees ?? defaultGcTrees(o.tree);
  const keepShas = deps.keepShas ?? defaultKeepShas(o.tree);
  const isAlive = deps.isAlive ?? alive;
  const plan = gcPlan(storeRoot, { trees, keepShas, isAlive });
  if (o.only) {
    const e = plan.find((x) => x.name === o.only);
    if (!e) throw new Refusal(`no entry ${o.only} under ${storeRoot}`);
    if (!e.remove) throw new Refusal(`${o.only} is kept: ${e.why}`);
  }
  for (const e of plan) {
    if (!e.remove) log(`tree-install: gc keep ${e.name} (${e.why})`);
    else if (!o.apply || (o.only && e.name !== o.only))
      log(`tree-install: gc would remove ${e.name} (${e.kind}, ${e.files} files)`);
  }
  if (o.apply)
    gcApply(storeRoot, plan, { only: o.only, log, now, afterRename: deps.gcAfterRename, trees, keepShas, isAlive }); // prettier-ignore
  else log("tree-install: gc report only; add --apply to remove (--only <entry> for one)");
  return 0;
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const { env = process.env, run = runCmd, log = console.log, now = Date.now } = deps;
  const owner = Number(env.RF_DISK_RESERVATION_OWNER) || null;
  const ledger = { dir: reservationDir(env), owner };
  const freeGb = freeAfterReservations(deps.freeGb ?? freeGbOf, ledger);
  const ensureHooks = deps.ensureHooks ?? defaultEnsureHooks;
  const warn = deps.warn ?? ((m) => console.error(m));
  const acl = "acl" in deps ? deps.acl : sealFor(process.platform);
  const clone = acl?.clone ? (deps.clone ?? cpClone) : null; // darwin: APFS clones, never hardlinks
  const o = { tree: process.cwd() };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--tree" && argv[i + 1]) o.tree = argv[++i];
    else if (argv[i] === "--store-step" && argv[i + 1]) o.storeStep = argv[++i];
    else if (argv[i] === "--gc") o.gc = true;
    else if (argv[i] === "--apply") o.apply = true;
    else if (argv[i] === "--only" && argv[i + 1]) o.only = argv[++i];
    else throw new Refusal(`unknown argument ${JSON.stringify(argv[i])}; use --tree <dir>`);
  }
  if ((o.apply || o.only) && !o.gc) throw new Refusal("--apply and --only go with --gc");
  if (o.gc) return gcMain(o, deps);
  if (o.storeStep) return storeStep(path.resolve(o.storeStep), { run, freeGb, log });
  const tree = path.resolve(o.tree);
  const lockPath = path.join(tree, "package-lock.json");
  if (!fs.existsSync(lockPath)) throw new Refusal(`${tree} has no package-lock.json`);
  const sha = lockSha(fs.readFileSync(lockPath));
  const workspaces = workspaceDirs(JSON.parse(fs.readFileSync(lockPath, "utf8")));
  const refuseIfModules = (when) => {
    const has = (r) => fs.lstatSync(path.join(tree, r), { throwIfNoEntry: false });
    const staged = moduleRoots(workspaces).map(stagedRoot).filter(has);
    if (staged.length)
      throw new Refusal(
        `${tree} ${when} has ${staged.join(", ")}: a tree-install run stopped part-way or failed its smoke ` +
          `check; not linked; ${RECOVER_STAGED}`,
      );
    const present = moduleRoots(workspaces).filter(has);
    if (!present.length) return;
    const done = when === "now" || fs.existsSync(path.join(tree, "node_modules", TREE_MARKER));
    const hint = done ? "" : `; a run may have stopped part-way: ${RECOVER}`;
    throw new Refusal(`${tree} ${when} has ${present.join(", ")}; not linked${hint}`);
  };
  refuseIfModules("already");
  const storeRoot = storeRootFor(env);
  const storeDir = path.join(storeRoot, sha);
  let manifest = readJson(path.join(storeDir, MANIFEST));
  const linking = !!manifest && env.RF_TREE_INSTALL !== "off" && !!acl;
  const held = reserve(linking ? RESERVE_LINK_GB : RESERVE_FULL_GB, { dir: ledger.dir, tree });
  try {
    return await install();
  } finally {
    held.release();
  }
  async function install() {
    const fallback = async (why, dead = false) => {
      if (dead)
        warn(`WARNING tree-install: store ${sha.slice(0, 12)} unusable (${why}); npm ci instead`);
      log(`tree-install: ${why}; falling back to a plain npm ci --ignore-scripts in the tree`);
      floorOrRefuse(tree, freeGb, "npm ci");
      const s = underSlot(tree, "tree-install-fallback", tree, run);
      if (s !== 0) return (log(`tree-install: npm ci exited ${s}`), s === 2 ? 2 : 1);
      return afterInstall(tree, workspaces, {
        run,
        log,
        ensureHooks,
        freeGb,
        checkClient: deps.checkClient,
      });
    };
    if (env.RF_TREE_INSTALL === "off") return fallback("RF_TREE_INSTALL=off (kill switch)");
    if (!acl) return fallback("no store on this OS (Windows hardlinks, darwin clones)");
    if (fs.statSync(nearestExisting(storeRoot)).dev !== fs.statSync(tree).dev)
      return fallback(
        `store ${storeRoot} is on another volume (no ${clone ? "clones" : "hardlinks"})`,
      );
    if (clone) {
      // One small clone (overwritten each run, never deleted) proves this volume clones before any store or tree write.
      fs.mkdirSync(storeRoot, { recursive: true });
      try {
        clone(lockPath, path.join(storeRoot, ".clone-probe"));
      } catch (e) {
        return fallback(`this volume cannot clone files (${e instanceof Error ? e.message : e})`);
      }
    }
    const t0 = now();
    if (!manifest) manifest = buildStore(tree, storeRoot, sha, { env, run, freeGb, log, now, acl });
    const readPlan = () => {
      let buf = null;
      try {
        buf = fs.readFileSync(path.join(storeDir, PLAN_FILE));
      } catch {} // a missing plan fails the seal check
      return buf && lockSha(buf) === manifest.planSha ? JSON.parse(String(buf)) : null;
    };
    const readOnly = []; // store files still carrying the read-only flag, from the last check
    const check = (o) => {
      readOnly.length = 0;
      return plan ? checkStore(storeDir, manifest, plan, sha, { acl, readOnly, ...o }) : ["plan"];
    };
    let plan = readPlan();
    const deep = env.RF_TREE_INSTALL_DEEP === "1";
    let bad = check({ deep });
    if (bad.length) {
      log(
        `tree-install: store check failed (${bad.slice(0, 3).join("; ")}); re-hashing every file`,
      );
      const same =
        !bad.includes(CHANGED) && !!plan && (deep || sameContent(storeDir, plan, manifest));
      if (same && manifest.format === FORMAT && manifest.lockSha === sha) {
        reseal(storeDir, plan, manifest, acl);
        log("tree-install: content matches the seal; re-sealed");
      } else {
        const q = `${storeDir}.quarantine-${now()}`;
        fs.renameSync(storeDir, q);
        log(`tree-install: content differs from the seal; store moved to ${q}, rebuilding`);
        manifest = buildStore(tree, storeRoot, sha, { env, run, freeGb, log, now, acl });
        plan = readPlan();
      }
      bad = check({});
      if (bad.length)
        return fallback(`store still fails its check: ${bad.slice(0, 3).join("; ")}`, true);
    }
    // B1582: a store sealed before this change carries the read-only flag, and every copy a tool makes of a linked file
    // inherits it. Clearing it changes attributes only (the ACE refuses write-data, not write-attributes): content,
    // size and mtime stay as sealed.
    if (!wantReadOnly(acl) && readOnly.length) {
      for (const rel of readOnly) {
        const p = path.join(storeDir, rel);
        setReadOnly(p, fs.statSync(p).mode, false);
      }
      const n = readOnly.length;
      log(
        `tree-install: cleared the read-only flag on ${n} store file${n === 1 ? "" : "s"} (B1582)`,
      );
    }
    floorOrRefuse(tree, freeGb, "tree link", MIN_FREE_GB);
    refuseIfModules("now"); // something may have installed while the store was built
    const marker = { lockSha: sha, store: storeDir, mode: clone ? "clone" : "link" };
    const t1 = now();
    try {
      await materialize(storeDir, tree, plan, {
        builtIn: manifest.builtIn,
        workspaces,
        marker,
        clone,
        ...(deps.link ? { link: deps.link } : {}),
      });
    } catch (e) {
      e.message +=
        `. Linking stopped part-way; nothing was put in place as node_modules (the partial links are under ` +
        `${STAGE_DIR}): ${RECOVER_STAGED}.`;
      throw e;
    }
    const secs = (ms) => `${(ms / 1000).toFixed(1)} s`;
    log(
      `tree-install: store check ${secs(t1 - t0)}; ${plan.files.length} files ${marker.mode === "clone" ? "cloned" : "linked"} in ${secs(now() - t1)}`,
    );
    const after = await afterInstall(tree, workspaces, {
      run,
      log,
      ensureHooks,
      freeGb,
      checkClient: deps.checkClient,
    });
    if (after !== 0) return after;
    clearPrivateReadOnly(tree, workspaces, { log });
    return smokeTree(tree, plan, workspaces, { run, log, bins: deps.smokeBins ?? SMOKE_BINS });
  }
}

async function defaultEnsureHooks(tree, log) {
  try {
    const { ensureGitHooks } = await import("./lib/check-git-hooks.mjs");
    log(`tree-install: ${ensureGitHooks({ cwd: tree }).message}`);
  } catch (e) {
    log(`tree-install: could not ensure git hooks: ${e instanceof Error ? e.message : e}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) {
  try {
    process.exit(await main());
  } catch (e) {
    console.error(`tree-install: ${e instanceof Error ? e.message : e}`);
    process.exit(e instanceof Refusal ? 2 : 1);
  }
}
