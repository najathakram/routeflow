#!/usr/bin/env node
// Self-test for scripts/tree-install.mjs (part A): temp dirs only; the heavy-slot `npm ci` is a fake runner that
// writes a node_modules. Proves: hardlinks share data; generated folders are left out; npm's hidden lockfile is a
// per-tree copy; workspace links point into the TREE and nothing else is linked; the store is sealed (on Windows the
// real deny ACE and no read-only flag, B1582; read-only plus a stand-in elsewhere) and checked before linking (size, mtime, ACE sample); a failed
// check, a non-Windows host or the kill switch falls back to a plain npm ci; the disk floors refuse, net of other runs' disk reservations (a second start at 22 GB is refused, a dead pid's hold is ignored, postinstall re-checks); a node_modules
// present at start or made during the store build is refused; tree B is byte-for-byte unchanged after tree A runs its
// tools; on Windows, npm rebuild running a package's in-place-writing install script cannot change the store, and 7
// tree deleters each remove a linked tree while the store keeps refusing writes and the next tree still links.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { RESERVATION_MAX_AGE_MS, reserve, reservedByOthers } from "./lib/disk-reservations.mjs";
import { scrubbedGitEnv } from "./lib/check-git-hooks.mjs";
import {
  ACE,
  FORMAT,
  FULL_INSTALL_GB,
  MIN_FREE_GB,
  MANIFEST,
  PLAN_FILE,
  Refusal,
  STAGE_DIR,
  TREE_MARKER,
  buildStore,
  checkStore,
  gcPlan,
  classify,
  clearPrivateReadOnly,
  linkTargets,
  lockSha,
  materialize,
  lockfileMismatches,
  main,
  moduleRoots,
  rebaseLink,
  stagedRel,
  stagedRoot,
  storeRemove,
  storeStep,
  winAcl,
  workspaceDirs,
} from "./tree-install.mjs";
import * as treeInstall from "./tree-install.mjs"; // darwin clone names, read per check so a missing one reads as red

let failures = 0;
let passed = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) passed++;
  else failures++;
  console.log(
    `${ok ? "  ok  " : "  FAIL"} ${name}${ok ? "" : `\n        got  ${JSON.stringify(got)}\n        want ${JSON.stringify(want)}`}`,
  );
};
const outcome = async (fn) => {
  try {
    await fn();
    return "no throw";
  } catch (e) {
    return e instanceof Refusal ? "refused" : `threw ${e.message}`;
  }
};
const write = (p, s) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, s);
};
const IS_WIN = process.platform === "win32";
const ROOT = process.getuid?.() === 0; // root ignores the read-only bit; the guard is for lane users
const mkLink = (target, at) => {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  if (IS_WIN) fs.symlinkSync(target, at, "junction");
  else fs.symlinkSync(path.relative(path.dirname(at), target), at, "dir");
};
/** sha256 of every regular file under dir (paths + content), links not followed. */
const treeHash = (dir) => {
  const h = crypto.createHash("sha256");
  const walk = (d) => {
    for (const e of fs
      .readdirSync(d, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = path.join(d, e.name);
      if (e.isSymbolicLink()) h.update(`L${path.relative(dir, p)}`);
      else if (e.isDirectory()) walk(p);
      else h.update(`F${path.relative(dir, p)}\0`).update(fs.readFileSync(p));
    }
  };
  walk(dir);
  return h.digest("hex");
};

const LOCK = {
  name: "acme",
  lockfileVersion: 3,
  packages: {
    "": { name: "acme", workspaces: ["apps/*", "packages/*"], dependencies: { writer: "1.0.0" } },
    "apps/api": { name: "@acme/api" },
    "packages/pricing": { name: "@acme/pricing" },
    "node_modules/@acme/api": { resolved: "apps/api", link: true },
    "node_modules/@acme/pricing": { resolved: "packages/pricing", link: true },
    "node_modules/left-pad": { version: "1.0.0" },
    "node_modules/writer": { version: "1.0.0", hasInstallScript: true },
    "node_modules/fsevents": { version: "2.3.3", optional: true },
    "apps/api/node_modules/only-api": { version: "2.0.0" },
  },
};

// ── pure helpers ──
check("workspaceDirs: link targets inside the repo", workspaceDirs(LOCK), [
  "apps/api",
  "packages/pricing",
]);
check("lockSha is sha256 hex", lockSha(Buffer.from("x")).length, 64);
check(
  "classify .cache / .prisma -> skip",
  [classify(".cache/a"), classify(".prisma/client/i.js")],
  ["skip", "skip"],
);
check("classify hidden lockfile -> copy", classify(".package-lock.json"), "copy");
check("classify nested .package-lock.json -> link", classify("foo/.package-lock.json"), "link");
check("classify package file -> link", classify("left-pad/index.js"), "link");
const sRoot = path.resolve("/s/store");
const tRoot = path.resolve("/t/tree");
const inStore = path.join(sRoot, "node_modules", "@acme", "pricing");
check(
  "rebaseLink: absolute",
  rebaseLink(path.join(sRoot, "packages", "pricing"), inStore, sRoot, tRoot),
  path.join(tRoot, "packages", "pricing"),
);
check(
  "rebaseLink: relative",
  rebaseLink("../../packages/pricing", inStore, sRoot, tRoot),
  path.join(tRoot, "packages", "pricing"),
);
check(
  "rebaseLink: a junction naming the temp build folder",
  rebaseLink(path.join(`${sRoot}.b`, "apps", "api"), inStore, sRoot, tRoot, `${sRoot}.b`),
  path.join(tRoot, "apps", "api"),
);
check(
  "rebaseLink: outside the store is refused",
  await outcome(() => rebaseLink(path.resolve("/other/tree/packages/x"), inStore, sRoot, tRoot)),
  "refused",
);

// ── fixture ──
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tree-install-"));
const storeBase = path.join(tmp, "store");
const mkTree = (name) => {
  const t = path.join(tmp, name);
  write(
    path.join(t, "package.json"),
    JSON.stringify({
      name: "acme",
      dependencies: { writer: "1.0.0" },
      scripts: { postinstall: "build" },
    }),
  );
  write(path.join(t, "package-lock.json"), JSON.stringify(LOCK, null, 2));
  write(
    path.join(t, "apps", "api", "package.json"),
    JSON.stringify({ scripts: { postinstall: "prisma generate" } }),
  );
  write(path.join(t, "packages", "pricing", "package.json"), "{}");
  return t;
};
/** Fake runner: the slot's `--store-step <dir>` "runs npm ci" by writing a node_modules into <dir>. */
const fakeRun = (calls) => (cmd, args, opts) => {
  calls.push({ args, cwd: opts.cwd });
  if (args.at(-2) !== "--store-step") return 0;
  const d = args.at(-1);
  write(path.join(d, "node_modules", "left-pad", "index.js"), "module.exports = 1;\n");
  write(path.join(d, "node_modules", "left-pad", "package.json"), '{"version":"1.0.0"}');
  write(path.join(d, "node_modules", ".package-lock.json"), "{}\n");
  write(path.join(d, "node_modules", ".cache", "x.json"), "{}\n");
  write(path.join(d, "node_modules", ".prisma", "client", "index.js"), "stale\n");
  write(
    path.join(d, "apps", "api", "node_modules", "only-api", "package.json"),
    '{"version":"2.0.0"}',
  );
  mkLink(path.join(d, "packages", "pricing"), path.join(d, "node_modules", "@acme", "pricing"));
  mkLink(path.join(d, "apps", "api"), path.join(d, "node_modules", "@acme", "api"));
  if (!IS_WIN) {
    // npm on macOS/Linux writes each .bin entry as a symlink into its package (Windows writes .cmd shims instead)
    fs.mkdirSync(path.join(d, "node_modules", ".bin"), { recursive: true });
    fs.symlinkSync("../left-pad/index.js", path.join(d, "node_modules", ".bin", "lp"));
  }
  write(path.join(d, "node_modules", "writer", "index.js"), "original\n");
  const script = "node -e \"require('fs').writeFileSync('index.js','changed')\"";
  write(
    path.join(d, "node_modules", "writer", "package.json"),
    JSON.stringify({ name: "writer", version: "1.0.0", scripts: { install: script } }),
  );
  return 0;
};
const fakeAcl = {
  stripped: new Set(),
  // Like `icacls <dir> /deny ... /T`: sealing a folder puts the ACE back on everything under it (the heal re-seals).
  seal(dir) {
    for (const p of [...fakeAcl.stripped])
      if (p === dir || p.startsWith(dir + path.sep)) fakeAcl.stripped.delete(p);
  },
  missing: (ps) => ps.filter((p) => fakeAcl.stripped.has(p)),
};
const testAcl = IS_WIN ? winAcl : fakeAcl;
const icacls = (...a) => spawnSync("icacls", a, { windowsHide: true }).status;
const unseal = (p) => (IS_WIN ? icacls(p, "/remove:d", "*S-1-1-0") : fakeAcl.stripped.add(p));
const reseal = (p) => (IS_WIN ? icacls(p, "/deny", ACE) : fakeAcl.stripped.delete(p));
const tryWrite = (p) => {
  try {
    fs.writeFileSync(p, "tampered");
    return "wrote";
  } catch (e) {
    return ["EPERM", "EACCES"].includes(e.code) ? "refused" : e.code;
  }
};
const resvDir = path.join(tmp, "reservations");
const env = { RF_INSTALL_STORE: storeBase, RF_DISK_RESERVATIONS: resvDir };
const deps = (calls, extra = {}) => ({
  env,
  run: fakeRun(calls),
  log: () => {},
  freeGb: () => 50,
  ensureHooks: () => {},
  checkClient: () => true, // W-1959: fixture trees run no real `prisma generate`; the cases below use the real check
  acl: testAcl,
  ...extra,
});
const treeA = mkTree("treeA");
const sha = lockSha(fs.readFileSync(path.join(treeA, "package-lock.json")));
const storeDir = path.join(storeBase, `v${FORMAT}`, sha);

// floors
check(
  "floors: 20 GB to link, 25 GB for a full install (floor + its ~2 GB write)",
  [MIN_FREE_GB, FULL_INSTALL_GB],
  [20, 25],
);
check(
  "store build under 25 GB is refused before queueing",
  await outcome(() =>
    buildStore(treeA, path.join(storeBase, "v2"), sha, deps([], { freeGb: () => 24.9 })),
  ),
  "refused",
);
check("refused build wrote nothing", fs.existsSync(storeBase), false);
const stepCalls = [];
const stepRun = (c, args) => (stepCalls.push(`${c} ${args.join(" ")}`), 0);
check(
  "slot step under the floor at grant: 2, npm not run",
  [storeStep(tmp, { run: stepRun, freeGb: () => 24.9, log: () => {} }), stepCalls.length],
  [2, 0],
);
check(
  "slot step runs npm ci --ignore-scripts",
  [storeStep(tmp, { run: stepRun, freeGb: () => 25.1, log: () => {} }), stepCalls],
  [0, ["npm ci --ignore-scripts --no-audit --no-fund"]],
);

// lockfile conformance
const conf = path.join(tmp, "conf");
write(path.join(conf, "node_modules", "left-pad", "package.json"), '{"version":"0.9.0"}');
check(
  "lockfileMismatches: wrong version and missing non-optional; optional may be absent",
  lockfileMismatches(conf, LOCK),
  [
    "node_modules/left-pad: not 1.0.0",
    "node_modules/writer: missing",
    "apps/api/node_modules/only-api: missing",
  ],
);

// install tree A (builds the store)
const callsA = [];
check("tree A installs", await main(["--tree", treeA], deps(callsA)), 0);
check(
  "store build went through the slot as --store-step",
  [callsA[0].args.slice(1, 4), callsA[0].args.at(-2)],
  [["run", "--label", "tree-install-store"], "--store-step"],
);
let manifest = JSON.parse(fs.readFileSync(path.join(storeDir, MANIFEST), "utf8"));
let plan = JSON.parse(fs.readFileSync(path.join(storeDir, PLAN_FILE), "utf8"));
check(
  "manifest: format, lockfile, content sha",
  [manifest.format, manifest.lockSha, manifest.contentSha.length],
  [FORMAT, sha, 64],
);
check(
  "store left out .cache and .prisma",
  [".cache", ".prisma"].map((g) => fs.existsSync(path.join(storeDir, "node_modules", g))),
  [false, false],
);
const sf = path.join(storeDir, "node_modules", "left-pad", "index.js");
const tf = path.join(treeA, "node_modules", "left-pad", "index.js");
// B1582: a copy of a read-only file is read-only (Windows CopyFile keeps the attribute; the ACE is not copied), so a
// tool that copies a linked store file and later copies it again hit EPERM on the second run (prisma generate:
// @prisma/client/runtime -> .prisma/client). Where the ACE seals the store it carries no read-only flag; elsewhere
// (a stand-in seal, no store in production) the flag is still the only guard.
check(
  "store files carry the read-only flag only where no ACE seals them",
  Boolean(fs.statSync(sf).mode & 0o222),
  IS_WIN,
);
if (IS_WIN) {
  const gen = path.join(treeA, "copied-runtime.js");
  const copyTwice = () => {
    try {
      fs.copyFileSync(tf, gen);
      fs.copyFileSync(tf, gen);
      return "ok";
    } catch (e) {
      return e.code;
    }
  };
  check("B1582: a tool's copy of a linked store file can be copied over again", copyTwice(), "ok");
  fs.rmSync(gen, { force: true });
  fs.chmodSync(sf, 0o444); // a store sealed before B1582
  const logRO = [];
  check(
    "B1582: an older store's read-only flags are cleared before the next link; the ACE still refuses a write",
    [
      await main(["--tree", mkTree("treeRO")], deps([], { log: (m) => logRO.push(m) })),
      Boolean(fs.statSync(sf).mode & 0o222),
      logRO.some((m) => /cleared the read-only flag on 1 store file\b/.test(m)),
      tryWrite(sf),
    ],
    [0, true, true, "refused"],
  );
}
check(
  "tree file is a hardlink of the store file",
  fs.statSync(tf).ino === fs.statSync(sf).ino && fs.statSync(tf).nlink >= 2,
  true,
);
check(
  "workspace-only dep linked",
  fs.existsSync(path.join(treeA, "apps", "api", "node_modules", "only-api", "package.json")),
  true,
);
check(
  "tree node_modules is a real directory",
  fs.lstatSync(path.join(treeA, "node_modules")).isSymbolicLink(),
  false,
);
const hidden = path.join(treeA, "node_modules", ".package-lock.json");
check(
  "hidden lockfile is a writable per-tree copy",
  [fs.statSync(hidden).nlink, Boolean(fs.statSync(hidden).mode & 0o200)],
  [1, true],
);
check(
  "no .cache/.prisma taken from the store",
  [".cache", ".prisma"].map((g) => fs.existsSync(path.join(treeA, "node_modules", g))),
  [false, false],
);
check(
  "workspace link resolves into tree A",
  fs.realpathSync(path.join(treeA, "node_modules", "@acme", "pricing")),
  fs.realpathSync(path.join(treeA, "packages", "pricing")),
);
check(
  "marker names the store",
  JSON.parse(fs.readFileSync(path.join(treeA, "node_modules", TREE_MARKER), "utf8")).lockSha,
  sha,
);
check(
  "postinstall ran at the root and in apps/api",
  callsA.slice(1).map((c) => `${path.relative(treeA, c.cwd) || "."}:${c.args.join(" ")}`),
  [".:run postinstall --if-present", `${path.join("apps", "api")}:run postinstall`],
);

// tree B reuses the store; then tree A's tools run; tree B must be byte-for-byte unchanged
const treeB = mkTree("treeB");
const callsB = [];
check(
  "tree B installs without npm ci",
  [
    await main(["--tree", treeB], deps(callsB)),
    callsB.some((c) => c.args.includes("--store-step")),
  ],
  [0, false],
);
check(
  "tree B's workspace link resolves into tree B",
  fs.realpathSync(path.join(treeB, "node_modules", "@acme", "pricing")),
  fs.realpathSync(path.join(treeB, "packages", "pricing")),
);
const before = treeHash(path.join(treeB, "node_modules"));
write(path.join(treeA, "node_modules", ".prisma", "client", "index.js"), "generated\n"); // prisma generate
write(path.join(treeA, "node_modules", ".cache", "jest", "x"), "cache\n"); // tool caches
fs.appendFileSync(hidden, "\n"); // npm rewrites its hidden lockfile
check("an in-place write to a linked file is refused", ROOT ? "refused" : tryWrite(tf), "refused");
if (IS_WIN) {
  const ps = ["-NoProfile", "-Command", `Set-Content -LiteralPath '${tf}' -Value x`];
  const st = spawnSync("powershell", ps, { windowsHide: true }).status;
  check(
    "PowerShell Set-Content on a linked file is refused",
    [st !== 0, fs.readFileSync(sf, "utf8")],
    [true, "module.exports = 1;\n"],
  );
}
const pj = path.join(treeA, "node_modules", "left-pad", "package.json");
fs.unlinkSync(pj); // replace = unlink + create
fs.writeFileSync(pj, '{"version":"9.9.9"}');
fs.unlinkSync(path.join(treeA, "apps", "api", "node_modules", "only-api", "package.json")); // delete
check(
  "tree B unchanged after tree A ran its tools",
  treeHash(path.join(treeB, "node_modules")),
  before,
);
if (IS_WIN) {
  fs.unlinkSync(path.join(treeB, "node_modules", ".package-lock.json")); // the fixture's is empty: npm would trust it
  const r = spawnSync("npm rebuild writer --foreground-scripts", {
    cwd: treeB,
    shell: true,
    encoding: "utf8",
    windowsHide: true,
  });
  check(
    "npm rebuild in a linked tree: the install script's in-place write is refused, store unchanged",
    [
      r.status !== 0 && /EPERM|EACCES/.test(r.stdout + r.stderr),
      fs.readFileSync(path.join(storeDir, "node_modules", "writer", "index.js"), "utf8"),
    ],
    [true, "original\n"],
  );
}
check(
  "store passes its check after tree A ran its tools",
  checkStore(storeDir, manifest, plan, sha, { acl: testAcl }),
  [],
);

const linkAt = (l) => fs.lstatSync(path.join(storeDir, l.rel), { throwIfNoEntry: false });
check(
  "the sealed store keeps no link entries (the plan has them; their targets dangle after the rename)",
  [plan.links.length > 0, plan.links.filter(linkAt).length],
  [true, 0],
);
const seen = [];
const recAcl = { seal() {}, missing: (ps) => (seen.push(ps.slice(1).join("|")), []) };
for (const offset of [0, 1])
  checkStore(storeDir, manifest, plan, sha, { acl: recAcl, offset, sample: 2 });
check(
  "the ACE sample rotates with the offset (same size, other files)",
  [seen[0].split("|").length === seen[1].split("|").length, seen[0] !== seen[1]],
  [true, true],
);

// the seal: a cleared read-only flag is not a fault (tree deleters clear it); a missing ACE is
fs.chmodSync(sf, 0o644);
check(
  "a cleared read-only flag alone is not a fault",
  checkStore(storeDir, manifest, plan, sha, { acl: testAcl }),
  [],
);
if (IS_WIN)
  check("the ACE still refuses a write once the flag is cleared", tryWrite(sf), "refused");
unseal(sf);
check(
  "checkStore: a store file without the ACE is caught",
  checkStore(storeDir, manifest, plan, sha, { acl: testAcl }).map((b) => b.replace(/ of \d+/, "")),
  ["deny ACE missing on 1 sampled"],
);
const reload = () => {
  manifest = JSON.parse(fs.readFileSync(path.join(storeDir, MANIFEST), "utf8"));
  plan = JSON.parse(fs.readFileSync(path.join(storeDir, PLAN_FILE), "utf8"));
};
const quarantined = () =>
  fs.readdirSync(path.dirname(storeDir)).filter((d) => d.includes(".quarantine-"));
const lk = path.join(storeDir, plan.links[0].rel); // part A's layout: the link stays in the store
unseal(path.dirname(lk));
fs.symlinkSync(path.join(tmp, "gone", "apps", "api"), lk, "junction"); // its target is gone
reseal(path.dirname(lk));
const treeC = mkTree("treeC");
const callsC = [];
const logC = [];
check(
  "missing ACE: full re-hash matches the seal, store re-sealed, tree C links (no npm ci, no rebuild)",
  [
    await main(["--tree", treeC], deps(callsC, { log: (m) => logC.push(m) })),
    callsC.length,
    logC.some((m) => m.includes("re-sealed")),
    testAcl.missing([sf]),
    Boolean(fs.statSync(sf).mode & 0o222) === IS_WIN, // B1582: read-only only without the ACE
    fs.existsSync(path.join(treeC, "node_modules", TREE_MARKER)),
    Boolean(fs.lstatSync(lk, { throwIfNoEntry: false })),
  ],
  [0, 2, true, [], true, true, false],
);
if (IS_WIN) {
  // pinned, not fixed: icacls /deny appends, so each heal adds one deny ACE to every path. Skipping paths that
  // already have it needs an ACL read of every file (minutes); remove-then-deny leaves an unsealed window.
  const other = path.join(storeDir, plan.files.find(([r]) => !r.includes("left-pad"))[0]);
  const denies = spawnSync("icacls", [other], { encoding: "utf8" }).stdout.match(/\(DENY\)/g);
  check(
    "one heal adds one deny ACE to an untouched file (2 after build + 1 heal)",
    denies?.length,
    2,
  );
}
const late = new Date(manifest.sealedAtMs + 60_000);
unseal(sf);
fs.utimesSync(sf, late, late); // a touch: mtime after the seal, content the same
reseal(sf);
check(
  "an mtime after the seal with the same content: re-sealed (mtime put back), tree links",
  [
    checkStore(storeDir, manifest, plan, sha, { acl: testAcl }).length,
    await main(["--tree", mkTree("treeM")], deps([])),
    checkStore(storeDir, manifest, plan, sha, { acl: testAcl }),
    quarantined(),
  ],
  [1, 0, [], []],
);
unseal(sf);
fs.chmodSync(sf, 0o644);
fs.writeFileSync(sf, "module.exports = 2;\n"); // same size, new content, old mtime, ACE back
const old = new Date(manifest.sealedAtMs - 5000);
fs.utimesSync(sf, old, old);
reseal(sf);
check(
  "a same-size rewrite with an old mtime and the ACE back passes the stat check",
  checkStore(storeDir, manifest, plan, sha, { acl: testAcl }),
  [],
);
unseal(sf);
check(
  "DEEP re-hashes even with another fault: both the missing ACE and the content change are reported",
  checkStore(storeDir, manifest, plan, sha, { acl: testAcl, deep: true }).map((b) =>
    b.replace(/ of \d+/, ""),
  ),
  ["deny ACE missing on 1 sampled", "content hash differs from the seal"],
);
reseal(sf);
const treeQ = mkTree("treeQ");
const callsQ = [];
check(
  "RF_TREE_INSTALL_DEEP=1 catches it: store quarantined (kept), rebuilt under the slot, tree links",
  [
    await main(["--tree", treeQ], deps(callsQ, { env: { ...env, RF_TREE_INSTALL_DEEP: "1" } })),
    callsQ[0].args[3],
    quarantined().length,
    fs.readFileSync(
      path.join(path.dirname(storeDir), quarantined()[0], "node_modules", "left-pad", "index.js"),
      "utf8",
    ),
    fs.readFileSync(sf, "utf8"),
    fs.existsSync(path.join(treeQ, "node_modules", TREE_MARKER)),
  ],
  [0, "tree-install-store", 1, "module.exports = 2;\n", "module.exports = 1;\n", true],
);
reload();
unseal(sf);
fs.chmodSync(sf, 0o644);
fs.writeFileSync(sf, "module.exports = 3;\n"); // a write while the ACE is gone: mtime moves on
const treeR = mkTree("treeR");
const callsR = [];
check(
  "a missing ACE with changed content: re-hash differs, quarantined, rebuilt, tree links",
  [
    await main(["--tree", treeR], deps(callsR)),
    callsR[0].args[3],
    quarantined().length,
    fs.readFileSync(sf, "utf8"),
  ],
  [0, "tree-install-store", 2, "module.exports = 1;\n"],
);
reload();
const warns = [];
const deadAcl = { seal() {}, missing: (ps) => ps }; // the ACE never shows: the heal cannot fix it
const callsDead = [];
check(
  "a store still failing after the heal: npm ci fallback, a stderr WARNING each run",
  [
    await main(
      ["--tree", mkTree("treeDead")],
      deps(callsDead, { acl: deadAcl, warn: (m) => warns.push(m) }),
    ),
    callsDead[0].args[3],
    warns.length,
    /^WARNING tree-install: store \w{12} unusable/.test(warns[0]),
  ],
  [0, "tree-install-fallback", 1, true],
);
check(
  "the kill switch falls back without a warning",
  [
    await main(
      ["--tree", mkTree("treeK2")],
      deps([], {
        env: { ...env, RF_TREE_INSTALL: "off" },
        warn: (m) => warns.push(m),
      }),
    ),
    warns.length,
  ],
  [0, 1],
);
const treeN = mkTree("treeN");
const callsN = [];
check(
  "a host with no seal (non-Windows): plain npm ci",
  [await main(["--tree", treeN], deps(callsN, { acl: null })), callsN[0].args[3]],
  [0, "tree-install-fallback"],
);

// kill switch, floor on the fallback, existing node_modules
const treeD = mkTree("treeD");
const callsD = [];
check(
  "RF_TREE_INSTALL=off: plain npm ci, no links",
  [
    await main(["--tree", treeD], deps(callsD, { env: { ...env, RF_TREE_INSTALL: "off" } })),
    callsD[0].args[3],
    fs.existsSync(path.join(treeD, "node_modules", TREE_MARKER)),
  ],
  [0, "tree-install-fallback", false],
);
const treeE = mkTree("treeE");
check(
  "kill switch under 25 GB is refused",
  await outcome(() =>
    main(
      ["--tree", treeE],
      deps([], { env: { ...env, RF_TREE_INSTALL: "off" }, freeGb: () => 22 }),
    ),
  ),
  "refused",
);
const callsE = [];
check(
  "linking from a sealed store under 20 GB is refused, nothing written",
  [
    await outcome(() => main(["--tree", treeE], deps(callsE, { freeGb: () => 19.9 }))),
    callsE.length,
    fs.existsSync(path.join(treeE, "node_modules")),
  ],
  ["refused", 0, false],
);
check(
  "linking needs only the 20 GB floor",
  await main(["--tree", treeE], deps([], { freeGb: () => 20.5 })),
  0,
);
// disk-reservation ledger (12-02: nine installs each passed the 20 GB floor at ~22 GB and C: fell to 14 GB)
{
  const libUrl = pathToFileURL(path.resolve("scripts/lib/disk-reservations.mjs")).href;
  /** Another install, as a live process holding `gb` in the ledger until killed. */
  const holder = (gb) =>
    new Promise((resolve, reject) => {
      const code = `const m = await import(${JSON.stringify(libUrl)}); m.reserve(${gb}, { dir: ${JSON.stringify(resvDir)}, tree: "holder" }); console.log("ready"); setInterval(() => {}, 1000);`;
      const c = spawn(process.execPath, ["--input-type=module", "-e", code], {
        stdio: ["ignore", "pipe", "inherit"],
        windowsHide: true,
      });
      c.stdout.on("data", (d) => String(d).includes("ready") && resolve(c));
      c.on("exit", (n) => reject(new Error(`holder exited ${n}`)));
    });
  const stop = (c) =>
    new Promise((resolve) => {
      c.removeAllListeners("exit");
      c.on("exit", () => resolve());
      c.kill();
    });
  const ledger = () => (fs.existsSync(resvDir) ? fs.readdirSync(resvDir).sort() : []);
  const own = path.join(resvDir, `${process.pid}.json`);

  // the lib: an entry is {pid, gb, startedAt, tree}, created wx; release drops only its own entry
  const r = reserve(2.5, { dir: resvDir, tree: "t" });
  const e = JSON.parse(fs.readFileSync(r.file, "utf8"));
  check(
    "ledger entry: <pid>.json with pid, gb, startedAt, tree",
    [path.basename(r.file), e.pid, e.gb, e.tree, !Number.isNaN(Date.parse(e.startedAt))],
    [`${process.pid}.json`, process.pid, 2.5, "t", true],
  );
  const r2 = reserve(1, { dir: resvDir, tree: "t2", now: () => Date.now() + 5 });
  r.release(); // stale handle: the file is r2's now
  check("a stale release leaves the newer entry", fs.existsSync(r2.file), true);
  r2.release();
  check("release removes its own entry", ledger(), []);
  check(
    "own pid never counts against itself",
    (reserve(3, { dir: resvDir }), reservedByOthers({ dir: resvDir }).gb),
    0,
  );
  fs.unlinkSync(own);

  // red test 1: two concurrent starts at 22 GB, 2.5 GB each: the second is refused
  const first = await holder(2.5);
  const treeR1 = mkTree("treeR1");
  const callsR1 = [];
  let msgR1 = "";
  try {
    await main(["--tree", treeR1], deps(callsR1, { freeGb: () => 22 }));
  } catch (err) {
    msgR1 = err instanceof Refusal ? err.message : `threw ${err.message}`;
  }
  check(
    "second start at 22 GB while another install holds 2.5 GB: refused, nothing linked or run",
    [
      /refused: 19\.5 GB free, needs 20 GB/.test(msgR1),
      callsR1.length,
      fs.existsSync(path.join(treeR1, "node_modules")),
    ],
    [true, 0, false],
  );
  check(
    "the refusal names the other install's reservation",
    /reserved by 1 other install: pid \d+/.test(msgR1),
    true,
  );
  check("a refused start leaves no reservation of its own", fs.existsSync(own), false);

  // the first start holds its own reservation while it runs and drops it at the end
  await stop(first);
  const treeR2 = mkTree("treeR2");
  let seenR2 = null;
  const runR2 = (cmd, args, opts) => {
    if (args[0] === "run" && args[1] === "postinstall" && !seenR2)
      seenR2 = fs.existsSync(own) ? JSON.parse(fs.readFileSync(own, "utf8")) : "none";
    return fakeRun([])(cmd, args, opts);
  };
  check(
    "red test 2: a dead pid's reservation is ignored (the holder was killed): 22 GB links",
    await main(["--tree", treeR2], deps([], { run: runR2, freeGb: () => 22 })),
    0,
  );
  check("the dead pid's entry was swept", ledger(), []);
  check(
    "a linking start reserves 2.5 GB for its tree while it runs",
    [seenR2?.gb, seenR2?.tree],
    [2.5, treeR2],
  );

  // an entry older than 2 h is swept even if its pid is alive
  write(
    path.join(resvDir, `${process.ppid}.json`),
    JSON.stringify({
      pid: process.ppid,
      gb: 9,
      startedAt: new Date(Date.now() - RESERVATION_MAX_AGE_MS - 1000).toISOString(),
      tree: "old",
    }),
  );
  check(
    "an entry older than 2 h does not count and is swept",
    [reservedByOthers({ dir: resvDir }).gb, ledger()],
    [0, []],
  );

  // red test 3: the floor is re-checked before postinstall
  const treeR3 = mkTree("treeR3");
  const callsR3 = [];
  const marker = path.join(treeR3, "node_modules", TREE_MARKER);
  let msgR3 = "";
  try {
    await main(
      ["--tree", treeR3],
      deps(callsR3, { freeGb: () => (fs.existsSync(marker) ? 19.9 : 22) }),
    );
  } catch (err) {
    msgR3 = err instanceof Refusal ? err.message : `threw ${err.message}`;
  }
  check(
    "at the floor after linking: postinstall refused, not run, reservation dropped",
    [
      /postinstall refused: 19\.9 GB free, needs 20 GB/.test(msgR3),
      callsR3.length,
      fs.existsSync(own),
    ],
    [true, 0, false],
  );
  check("the postinstall refusal says how to finish", /npm run postinstall/.test(msgR3), true);

  // the heavy-slot child (--store-step) is part of its parent's install: the parent's reservation is not "other"
  const parent = await holder(2.5);
  const slotDir = path.join(tmp, "slot-step");
  fs.mkdirSync(slotDir, { recursive: true });
  const slotRuns = [];
  const slotRun = (c, a) => (slotRuns.push(a.join(" ")), 0);
  const base = { run: slotRun, log: () => {}, freeGb: () => 26 };
  check(
    "store step at 26 GB with an unrelated 2.5 GB reservation: refused (23.5 < 25)",
    await main(["--store-step", slotDir], { ...base, env: { ...env } }),
    2,
  );
  check(
    "store step whose parent holds the reservation: runs",
    await main(["--store-step", slotDir], {
      ...base,
      env: { ...env, RF_DISK_RESERVATION_OWNER: String(parent.pid) },
    }),
    0,
  );
  await stop(parent);
  // and the parent hands its pid to the slot
  const treeR4 = mkTree("treeR4");
  const ownerSeen = [];
  let gbR4 = null;
  const runR4 = (cmd, args, opts) => {
    if (args.includes("--store-step")) {
      ownerSeen.push(opts?.env?.RF_DISK_RESERVATION_OWNER);
      gbR4 = fs.existsSync(own) ? JSON.parse(fs.readFileSync(own, "utf8")).gb : null;
    }
    return fakeRun([])(cmd, args, opts);
  };
  await main(["--tree", treeR4], deps([], { run: runR4, env: { ...env, RF_TREE_INSTALL: "off" } }));
  check("the slot step is told its owner pid", ownerSeen, [String(process.pid)]);
  check(
    "a kill-switch (npm ci) start reserves 5 GB, dropped at the end",
    [gbR4, fs.existsSync(own)],
    [5, false],
  );
}
check(
  "an existing node_modules is refused",
  await outcome(() => main(["--tree", treeA], deps([]))),
  "refused",
);
check("unknown argument is refused", await outcome(() => main(["--dry-run"], deps([]))), "refused");

// fix 2: a node_modules that appears while the store builds (slot wait) is refused before any link
const treeF = mkTree("treeF");
const storeBase2 = path.join(tmp, "store2");
const callsF = [];
const v2b = path.join(storeBase2, `v${FORMAT}`);
fs.mkdirSync(path.join(v2b, "x.building-999999999-1"), { recursive: true });
fs.mkdirSync(path.join(v2b, `y.building-${process.pid}-1`), { recursive: true });
const racing = (cmd, args, opts) => {
  const r = fakeRun(callsF)(cmd, args, opts);
  if (args.at(-2) === "--store-step") write(path.join(treeF, "node_modules", "other", "x.js"), "x");
  return r;
};
check(
  "node_modules made during the store build: refused, nothing linked",
  [
    await outcome(() =>
      main(["--tree", treeF], deps(callsF, { env: { RF_INSTALL_STORE: storeBase2 }, run: racing })),
    ),
    fs.readdirSync(path.join(treeF, "node_modules")),
    fs.existsSync(path.join(storeBase2, `v${FORMAT}`, sha, MANIFEST)),
  ],
  ["refused", ["other"], true],
);
check(
  "the next build deletes no other run's .building folder, ended or live (part B's GC removes them)",
  fs.readdirSync(v2b).filter((d) => d.includes(".building-")),
  ["x.building-999999999-1", `y.building-${process.pid}-1`],
);
// R-725 LOW: an ended run's build that cannot be deleted (Windows: a deny-delete ACE; elsewhere a read-only parent)
// must not stop the next build: nothing deletes it, so the store builds and the tree links with no fallback
const storeStuck = path.join(tmp, "store-stuck");
const stuck = path.join(storeStuck, `v${FORMAT}`, "z.building-999999999-1");
write(path.join(stuck, "locked", "f.js"), "x");
const lockStuck = (on) =>
  IS_WIN
    ? spawnSync(
        "icacls",
        on
          ? [stuck, "/deny", "*S-1-1-0:(OI)(CI)(DE,DC)", "/T", "/Q"]
          : [stuck, "/remove:d", "*S-1-1-0", "/T", "/Q"],
      )
    : fs.chmodSync(path.join(stuck, "locked"), on ? 0o555 : 0o755);
lockStuck(true);
const callsZ = [];
let codeZ;
const outZ = await outcome(async () => {
  codeZ = await main(
    ["--tree", mkTree("treeZ")],
    deps(callsZ, { env: { RF_INSTALL_STORE: storeStuck } }),
  );
});
lockStuck(false);
check(
  "an ended run's build that cannot be deleted does not stop the next build: built, linked, no fallback",
  [
    outZ,
    codeZ,
    callsZ[0]?.args[3],
    callsZ.filter((c) => c.args[3] === "tree-install-fallback").length,
    fs.existsSync(path.join(stuck, "locked", "f.js")),
  ],
  ["no throw", 0, "tree-install-store", 0, true],
);

// fix 3: every link target is judged before the first write
const treeG = mkTree("treeG");
fs.mkdirSync(path.join(treeG, "scripts"));
const one = {
  dirs: ["node_modules"],
  files: [plan.files.find(([r]) => r.endsWith("index.js"))],
  copies: [],
};
const evil = { ...one, links: [{ rel: "node_modules/evil", raw: path.join(storeDir, "scripts") }] };
check(
  "a link to a tree folder that is not a workspace: refused, tree untouched",
  [
    await outcome(() => materialize(storeDir, treeG, evil, { workspaces: workspaceDirs(LOCK) })),
    fs.existsSync(path.join(treeG, "node_modules")),
  ],
  ["refused", false],
);
const wsFile = {
  ...one,
  links: [
    { rel: "node_modules/f", raw: path.join(storeDir, "packages", "pricing", "package.json") },
  ],
};
check(
  "a link to a file inside a workspace: refused, tree untouched",
  [
    await outcome(() => materialize(storeDir, treeG, wsFile, { workspaces: workspaceDirs(LOCK) })),
    fs.existsSync(path.join(treeG, "node_modules")),
  ],
  ["refused", false],
);
const bin = {
  ...one,
  files: [plan.files.find(([r]) => r === "node_modules/left-pad/index.js")],
  links: [{ rel: "node_modules/.bin/lp", raw: "../left-pad/index.js" }],
};
check(
  "a package's own link (.bin -> a file in the plan): kept, pointing at the tree's copy of that file",
  (() => {
    try {
      return linkTargets(storeDir, treeG, bin, workspaceDirs(LOCK)).map(({ at, target }) => [
        path.relative(treeG, at).split(path.sep).join("/"),
        path.relative(treeG, target).split(path.sep).join("/"),
      ]);
    } catch (e) {
      return e instanceof Refusal ? "refused" : `threw ${e.message}`;
    }
  })(),
  [["node_modules/.bin/lp", "node_modules/left-pad/index.js"]],
);
const binOut = { ...one, links: [{ rel: "node_modules/.bin/lp", raw: "../not-in-plan/x.js" }] };
check(
  "a link into node_modules to a path the plan does not hold: refused",
  await outcome(() => linkTargets(storeDir, treeG, binOut, workspaceDirs(LOCK))),
  "refused",
);

// LOW: the plan file is sealed by its hash
const planPath = path.join(storeDir, PLAN_FILE);
unseal(planPath);
fs.chmodSync(planPath, 0o644);
fs.writeFileSync(planPath, JSON.stringify({ ...plan, files: plan.files.slice(1) }));
const treeH = mkTree("treeH");
const callsH = [];
const qBefore = quarantined().length;
check(
  "a changed plan file: quarantined and rebuilt, tree links",
  [
    await main(["--tree", treeH], deps(callsH)),
    callsH[0].args[3],
    quarantined().length - qBefore,
    fs.existsSync(path.join(treeH, "node_modules", TREE_MARKER)),
  ],
  [0, "tree-install-store", 1, true],
);
reload();

// a stopped run's rerun: node_modules with no tree-install marker gets the recovery hint
const message = async (fn) => {
  try {
    await fn();
    return "no throw";
  } catch (e) {
    return e.message;
  }
};
const treeK = mkTree("treeK");
write(path.join(treeK, "node_modules", "left-pad", "index.js"), "half\n");
check(
  "node_modules with no marker (a stopped run): refused with the recovery hint",
  /stopped part-way.*delete/.test(await message(() => main(["--tree", treeK], deps([])))),
  true,
);
check(
  "node_modules with the marker (a finished install): plain refusal, no hint",
  /stopped part-way/.test(await message(() => main(["--tree", treeA], deps([])))),
  false,
);

// A run that stops mid-link (12-02: a killed run left sitting trees with 39% of the files, an empty .bin and
// @prisma/config without package.json; `npx prisma` failed) must never leave a node_modules that looks installed.
const staged = (t, r = "node_modules") => path.join(t, stagedRoot(r));
const treeStop = mkTree("treeStop");
let linkedP = 0;
const stopLink = async (a, b) => {
  if (linkedP++ >= 1)
    throw Object.assign(new Error("EIO: link stopped (injected)"), { code: "EIO" });
  return fs.promises.link(a, b);
};
const stopMsg = await message(() => main(["--tree", treeStop], deps([], { link: stopLink })));
check(
  "a run stopped mid-link fails and says the partial links are under .tree-install-partial",
  [/Linking stopped part-way/.test(stopMsg), stopMsg.includes(STAGE_DIR)],
  [true, true],
);
check(
  "a run stopped mid-link leaves NO node_modules in the tree (root or workspace), only the staged folders",
  [
    fs.existsSync(path.join(treeStop, "node_modules")),
    fs.existsSync(path.join(treeStop, "apps", "api", "node_modules")),
    fs.existsSync(staged(treeStop)),
    fs.existsSync(path.join(staged(treeStop), TREE_MARKER)),
  ],
  [false, false, true, false],
);
const rerunStop = await message(() => main(["--tree", treeStop], deps([])));
check(
  "the staged folder is itself named node_modules, so .gitignore's node_modules rule hides it from git",
  [path.basename(staged(treeStop)), stagedRoot("apps/api/node_modules")],
  ["node_modules", `apps/api/${STAGE_DIR}/node_modules`],
);
check(
  "the next run on a stopped tree refuses, names the staged folder and the recovery",
  [rerunStop.includes(STAGE_DIR), /delete only those/.test(rerunStop)],
  [true, true],
);
check(
  "stagedRel: each module root gets its own staging folder, the longest root wins",
  [
    stagedRel("node_modules/left-pad/index.js", moduleRoots(["apps/api"])),
    stagedRel("apps/api/node_modules/x/package.json", moduleRoots(["apps/api"])),
    stagedRel("node_modules", moduleRoots(["apps/api"])),
    stagedRel("node_modulesx/y", moduleRoots(["apps/api"])),
  ],
  [
    `${STAGE_DIR}/node_modules/left-pad/index.js`,
    `apps/api/${STAGE_DIR}/node_modules/x/package.json`,
    `${STAGE_DIR}/node_modules`,
    "node_modulesx/y",
  ],
);

// Smoke: the installed tree must run prisma and jest (npm exec --no -- <bin> --version), or the install fails and
// node_modules is moved out of place. A separate store whose lockfile installs both bins.
{
  const smokeEnv = { RF_INSTALL_STORE: path.join(tmp, "smoke-store") };
  const smokeRun =
    (calls, codes = {}) =>
    (cmd, args, opts) => {
      if (args[0] === "exec") {
        calls.push({ args, cwd: opts.cwd });
        return codes[args[3]] ?? 0;
      }
      const r = fakeRun([])(cmd, args, opts);
      if (args.at(-2) === "--store-step")
        for (const bin of ["prisma", "jest"])
          write(path.join(args.at(-1), "node_modules", ".bin", bin), "#!/bin/sh\n");
      return r;
    };
  const okCalls = [];
  const okLog = [];
  const treeS = mkTree("treeS");
  check(
    "smoke: a good tree runs `npm exec --no -- prisma --version` and jest in the tree, then passes",
    [
      await main(
        ["--tree", treeS],
        deps([], { env: smokeEnv, run: smokeRun(okCalls), log: (l) => okLog.push(l) }),
      ),
      okCalls.map((c) => [c.args.join(" "), c.cwd]),
      okLog.some((l) => /smoke ok: prisma, jest --version/.test(l)),
      fs.existsSync(path.join(treeS, "node_modules", TREE_MARKER)),
    ],
    [
      0,
      [
        ["exec --no -- prisma --version", treeS],
        ["exec --no -- jest --version", treeS],
      ],
      true,
      true,
    ],
  );
  const badLog = [];
  const treeX = mkTree("treeX");
  check(
    "smoke: prisma failing in the tree fails the install, and no node_modules is left in place",
    [
      await main(
        ["--tree", treeX],
        deps([], {
          env: smokeEnv,
          run: smokeRun([], { prisma: 1 }),
          log: (l) => badLog.push(l),
        }),
      ),
      fs.existsSync(path.join(treeX, "node_modules")),
      fs.existsSync(path.join(treeX, "apps", "api", "node_modules")),
      fs.existsSync(staged(treeX)),
      badLog.some((l) => /SMOKE FAILED: npm exec --no -- prisma --version exited 1/.test(l)),
    ],
    [1, false, false, true, true],
  );
  check(
    "smoke: a tree that failed its smoke refuses the next run",
    (await message(() => main(["--tree", treeX], deps([], { env: smokeEnv })))).includes(STAGE_DIR),
    true,
  );
  const skipCalls = [];
  check(
    "smoke: a lockfile without prisma or jest runs no smoke command (the main fixture store)",
    [
      await main(["--tree", mkTree("treeNoSmoke")], deps(skipCalls)),
      skipCalls.filter((c) => c.args[0] === "exec").length,
    ],
    [0, 0],
  );

  // W-1959: a tree never comes out of tree-install without the generated prisma client. After apps/api's postinstall
  // (`prisma generate`) the client must exist (.prisma/client/default.js under a module root); a missing one fails the
  // install with ONE line naming the fix. The check is injectable (deps.checkClient) like the other steps.
  const pcLog = [];
  const pcTree = mkTree("treePrismaMissing");
  const pcCode = await main(
    ["--tree", pcTree],
    deps([], { checkClient: undefined, log: (l) => pcLog.push(l) }),
  );
  const pcLines = pcLog.filter((l) => /prisma client/i.test(l));
  check(
    "W-1959: postinstall that leaves no generated prisma client fails the install with ONE line naming the fix",
    [pcCode, pcLines.length, /cd apps\/api && npx prisma generate/.test(pcLines[0] ?? "")],
    [1, 1, true],
  );
  const plantClient = (calls) => (cmd, args, opts) => {
    if (
      args[0] === "run" &&
      args[1] === "postinstall" &&
      opts.cwd.endsWith(path.join("apps", "api"))
    )
      write(
        path.join(opts.cwd, "..", "..", "node_modules", ".prisma", "client", "default.js"),
        "x",
      );
    return fakeRun(calls)(cmd, args, opts);
  };
  check(
    "W-1959: postinstall that generates the client passes the real check",
    await main(
      ["--tree", mkTree("treePrismaOk")],
      deps([], { checkClient: undefined, run: plantClient([]) }),
    ),
    0,
  );
  const injLog = [];
  check(
    "W-1959: an injected checkClient reporting a missing client fails the install, one line",
    [
      await main(
        ["--tree", mkTree("treePrismaInjected")],
        deps([], { checkClient: () => false, log: (l) => injLog.push(l) }),
      ),
      injLog.filter((l) => /prisma client/i.test(l)).length,
    ],
    [1, 1],
  );

  // B1609: prisma generate copies runtime files out of the store-linked @prisma/client, and a copy keeps the
  // read-only flag. A store flagged read-only (pre-B1582 code re-flags it) left those private copies read-only, and
  // the next generate after a schema change failed with EPERM. After postinstall the private (1-link) files under
  // each .prisma are made writable; a store link (more than one link) is never touched.
  const roTree = path.join(tmp, "ro-unit");
  const ro = (rel) => {
    const p = path.join(roTree, rel);
    write(p, "x");
    fs.chmodSync(p, 0o444);
    return p;
  };
  const roA = ro("node_modules/.prisma/client/query_compiler_fast_bg.js");
  const roB = ro("apps/api/node_modules/.prisma/client/index.js");
  const roOther = ro("node_modules/left-pad/index.js");
  const storeFile = path.join(tmp, "ro-store-file.js");
  write(storeFile, "s");
  fs.chmodSync(storeFile, 0o444);
  const roLinked = path.join(roTree, "node_modules/.prisma/client/linked.js");
  fs.linkSync(storeFile, roLinked);
  const writable = (p) => Boolean(fs.statSync(p).mode & 0o200);
  const roLog = [];
  check(
    "B1609: private read-only files under each .prisma are made writable; a store link and files outside .prisma are not",
    [
      clearPrivateReadOnly(roTree, ["apps/api"], { log: (l) => roLog.push(l) }),
      [roA, roB, roOther, roLinked].map(writable),
      roLog.some((l) =>
        /cleared the read-only flag on 2 private files under \.prisma \(B1609/.test(l),
      ),
    ],
    [2, [true, true, false, false], true],
  );
  check(
    "B1609: nothing to clear logs nothing",
    [clearPrivateReadOnly(roTree, ["apps/api"], { log: (l) => roLog.push(l) }), roLog.length],
    [0, 1],
  );
  fs.chmodSync(roLinked, 0o644); // let the temp folder go

  const genLog = [];
  const treeG = mkTree("treeG");
  const genRun = (cmd, args, opts) => {
    if (args[1] === "postinstall" && opts.cwd === treeG) {
      // what prisma generate did against a read-only store: a private, read-only copy
      const p = path.join(treeG, "node_modules/.prisma/client/query_compiler_fast_bg.js");
      write(p, "generated");
      fs.chmodSync(p, 0o444);
    }
    return smokeRun([])(cmd, args, opts);
  };
  check(
    "B1609: an install whose postinstall leaves a read-only generated file ends with it writable, and says so",
    [
      await main(
        ["--tree", treeG],
        deps([], { env: smokeEnv, run: genRun, log: (l) => genLog.push(l) }),
      ),
      writable(path.join(treeG, "node_modules/.prisma/client/query_compiler_fast_bg.js")),
      genLog.some((l) => /cleared the read-only flag on 1 private file under \.prisma/.test(l)),
    ],
    [0, true, true],
  );
}

// The store-root guard (lead ruling 2026-12-01): under the store root only a link entry (never followed) or a path
// inside this run's own unsealed build may be deleted; a quarantine is a rename. Nothing else, by any code path.
const gRoot = path.join(tmp, "guard", "v2");
const sealedDir = path.join(gRoot, "s".repeat(8));
write(path.join(sealedDir, "node_modules", "a", "i.js"), "x");
const gTarget = path.join(tmp, "guard", "target");
write(path.join(gTarget, "k.js"), "k");
const linkEntry = path.join(sealedDir, "node_modules", "lnk");
fs.symlinkSync(gTarget, linkEntry, "junction");
const ownB = path.join(gRoot, `s.building-${process.pid}-1`);
write(path.join(ownB, ".cache", "c"), "c");
const otherB = path.join(gRoot, "s.building-999999999-1");
write(path.join(otherB, ".cache", "c"), "c");
const refusedDel = async (fn) => /refused to delete/.test(await message(fn));
check(
  "the store-root guard refuses a sealed store's folder, another run's build, and its own build's root",
  [
    await refusedDel(() => storeRemove(path.join(sealedDir, "node_modules"))),
    await refusedDel(() => storeRemove(sealedDir, ownB)),
    await refusedDel(() => storeRemove(path.join(otherB, ".cache"), otherB)),
    await refusedDel(() => storeRemove(ownB, ownB)),
    fs.existsSync(path.join(sealedDir, "node_modules", "a", "i.js")),
    fs.existsSync(path.join(otherB, ".cache", "c")),
  ],
  [true, true, true, true, true, true],
);
check(
  "the store-root guard unlinks a link entry (its target untouched) and clears a path in this run's own build",
  [
    await outcome(() => storeRemove(linkEntry)),
    fs.existsSync(linkEntry),
    fs.existsSync(path.join(gTarget, "k.js")),
    await outcome(() => storeRemove(path.join(ownB, ".cache"), ownB)),
    fs.existsSync(path.join(ownB, ".cache")),
  ],
  ["no throw", false, true, "no throw", false],
);
write(path.join(ownB, ".prisma", "p"), "p");
write(path.join(ownB, MANIFEST), "{}");
check(
  "the store-root guard refuses even this run's own build once its manifest is written (sealing)",
  [
    await refusedDel(() => storeRemove(path.join(ownB, ".prisma"), ownB)),
    fs.existsSync(path.join(ownB, ".prisma", "p")),
  ],
  [true, true],
);
const src = fs.readFileSync(path.join(import.meta.dirname, "tree-install.mjs"), "utf8");
const guardFn = /export function storeRemove[\s\S]*?\n}\n/.exec(src)?.[0] ?? "";
check(
  "every delete in tree-install.mjs goes through the store-root guard",
  [
    guardFn.length > 0,
    src.replace(guardFn, "").match(/\b(rmSync|rmdirSync|unlinkSync|rm|rmdir|unlink)\s*\(/g) ?? [],
  ],
  [true, []],
);

// Windows: store paths past MAX_PATH (260): the real store root is long (~/.routeflow/install-store/v2/<64-hex sha>)
if (IS_WIN) {
  const deep = path.join(tmp, "long", "d".repeat(90), "e".repeat(90));
  const longFile = path.join(deep, "f".repeat(60), "g".repeat(40) + ".js");
  write(longFile, "x");
  check(
    "a path past 260 chars: winAcl seals it and reads the ACE back",
    [longFile.length > 260, await outcome(() => winAcl.seal(deep)), winAcl.missing([longFile])],
    [true, "no throw", []],
  );
  const longStore = { RF_INSTALL_STORE: path.join(tmp, "ls", "s".repeat(90), "t".repeat(60)) };
  const callsL = [];
  check(
    "a store whose paths pass 260 chars: built, sealed and linked; the next tree links with no fallback",
    [
      await main(["--tree", mkTree("treeL1")], deps(callsL, { env: longStore, acl: winAcl })),
      callsL[0].args[3],
      await main(["--tree", mkTree("treeL2")], deps(callsL, { env: longStore, acl: winAcl })),
      callsL.filter((c) => c.args[3] === "tree-install-fallback").length,
    ],
    [0, "tree-install-store", 0, 0],
  );
}

// Windows: the seal fails if icacls could not seal every file (it exits 0 on a partial failure)
if (IS_WIN) {
  const part = path.join(tmp, "partial");
  write(path.join(part, "a.js"), "a");
  write(path.join(part, "sub", "b.js"), "b");
  icacls(path.join(part, "sub", "b.js"), "/deny", "*S-1-3-4:(WDAC)"); // the owner loses WRITE_DAC
  check(
    "winAcl.seal on a partial icacls failure throws",
    (await outcome(() => winAcl.seal(part))).startsWith(
      "threw icacls sealed 3 of 4 paths in " + part,
    ),
    true,
  );
  const storeBase3 = path.join(tmp, "store3");
  const treeP = mkTree("treeP");
  const calls = [];
  const lockOne = (cmd, args, opts) => {
    const r = fakeRun(calls)(cmd, args, opts);
    if (args.at(-2) === "--store-step")
      icacls(
        path.join(args.at(-1), "node_modules", "left-pad", "index.js"),
        "/deny",
        "*S-1-3-4:(WDAC)",
      );
    return r;
  };
  const env3 = { RF_INSTALL_STORE: storeBase3 };
  check(
    "a partly sealed store build: install fails, no store renamed into place, tree untouched",
    [
      (
        await outcome(() =>
          main(["--tree", treeP], deps(calls, { env: env3, acl: winAcl, run: lockOne })),
        )
      ).startsWith("threw icacls sealed"),
      fs.existsSync(path.join(storeBase3, `v${FORMAT}`, sha)),
      fs.existsSync(path.join(treeP, "node_modules")),
    ],
    [true, false, false],
  );
}

// Windows: every tree deleter removes a linked tree; the store stays sealed and the next tree links
if (IS_WIN) {
  const repo = mkTree("repo");
  // scrubbed: under a hook git exports GIT_DIR etc., and an inherited GIT_DIR would point
  // these fixture git calls at the real repository
  const sh = (c, a, cwd) =>
    spawnSync(c, a, { cwd, env: scrubbedGitEnv(), encoding: "utf8", windowsHide: true }).status;
  write(path.join(repo, ".gitignore"), "node_modules\n");
  write(path.join(repo, ".gitattributes"), "* -text\n"); // same lockfile bytes, so the same store
  sh("git", ["init", "-q"], repo);
  sh(
    "git",
    [
      "add",
      "package.json",
      "package-lock.json",
      "apps",
      "packages",
      ".gitignore",
      ".gitattributes",
    ],
    repo,
  );
  sh("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "t"], repo);
  const deleters = {
    "del /f /s /q": (wt) =>
      sh("cmd", ["/c", "del", "/f", "/s", "/q", path.join(wt, "node_modules")]),
    "rmdir /s /q": (wt) => sh("cmd", ["/c", "rmdir", "/s", "/q", wt]),
    "git worktree remove": (wt) => sh("git", ["worktree", "remove", wt], repo),
    "git worktree remove --force": (wt) => sh("git", ["worktree", "remove", "--force", wt], repo),
    "Remove-Item -Recurse -Force": (wt) =>
      sh("powershell", [
        "-NoProfile",
        "-Command",
        `Remove-Item -LiteralPath '${wt}' -Recurse -Force`,
      ]),
    "node rm": (wt) => (fs.rmSync(wt, { recursive: true, force: true }), 0),
    "git bash rm -rf": (wt) => sh("rm", ["-rf", wt]),
  };
  const rows = {};
  const want = {};
  let n = 0;
  for (const [how, del] of Object.entries(deleters)) {
    const wt = path.join(tmp, `wt${n++}`);
    sh("git", ["worktree", "add", "-q", "--detach", wt], repo);
    const calls = [];
    const linked = (await main(["--tree", wt], deps(calls))) === 0 && calls.length === 2;
    const link = path.join(wt, "node_modules", "left-pad", "index.js");
    const delExit = del(wt);
    const after = checkStore(storeDir, manifest, plan, sha);
    rows[how] = {
      linked,
      delExit,
      linkGone: !fs.existsSync(link),
      storeWrite: tryWrite(sf),
      after,
    };
    want[how] = { linked: true, delExit: 0, linkGone: true, storeWrite: "refused", after: [] };
  }
  check("every deleter: tree linked, removed, store write refused, store check clean", rows, want);
  const last = mkTree("treeLast");
  const callsL = [];
  check(
    "the next tree after all deleters links with no fallback",
    [await main(["--tree", last], deps(callsL)), callsL.length, fs.readFileSync(sf, "utf8")],
    [0, 2, "module.exports = 1;\n"],
  );
}

// Build lock (12-02 02:3xZ): two lanes found no store for a new lockfile at once and BOTH ran a full store build; the
// loser left a ~2 GB .building folder. Two real processes race here: exactly one builds, the other waits on the
// per-lockfile build lock and then uses the sealed store; nothing is left behind.
{
  const raceRoot = path.join(tmp, "race-store", `v${FORMAT}`);
  const raceTree = mkTree("raceTree");
  const raceSha = lockSha(fs.readFileSync(path.join(raceTree, "package-lock.json")));
  const child = path.join(tmp, "race-child.mjs");
  const tiUrl = new URL("./tree-install.mjs", import.meta.url).href;
  fs.writeFileSync(
    child,
    [
      `import fs from "node:fs";`,
      `import path from "node:path";`,
      `import { buildStore, winAcl } from ${JSON.stringify(tiUrl)};`,
      `const IS_WIN = ${IS_WIN};`,
      `const write = ${write.toString()};`,
      `const mkLink = ${mkLink.toString()};`,
      `const fakeRun = ${fakeRun.toString()};`,
      `const [tree, root, sha, logFile] = process.argv.slice(2);`,
      `const log = (l) => fs.appendFileSync(logFile, l + "\\n");`,
      `const inner = fakeRun([]);`,
      `const run = (cmd, args, opts) => {`,
      `  if (args.at(-2) === "--store-step") {`,
      `    log("BUILD " + process.pid);`,
      `    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);`,
      `  }`,
      `  return inner(cmd, args, opts);`,
      `};`,
      `const acl = IS_WIN ? winAcl : { seal() {}, missing: () => [] };`,
      `const m = buildStore(tree, root, sha, { run, freeGb: () => 50, log, acl, lockPollMs: 50 });`,
      `log("SHA " + m.contentSha);`,
    ].join("\n"),
  );
  const { spawn } = await import("node:child_process");
  const go = (i) =>
    new Promise((resolve) => {
      const logFile = path.join(tmp, `race-${i}.log`);
      fs.writeFileSync(logFile, "");
      const c = spawn(process.execPath, [child, raceTree, raceRoot, raceSha, logFile], {
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
      });
      let err = "";
      c.stderr.on("data", (d) => (err += d));
      const timer = setTimeout(() => c.kill(), 60_000);
      c.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, err, lines: fs.readFileSync(logFile, "utf8").split("\n").filter(Boolean) });
      });
    });
  const [r1, r2] = await Promise.all([go(1), go(2)]);
  const lines = [...r1.lines, ...r2.lines];
  const shas = new Set(lines.filter((l) => l.startsWith("SHA ")));
  const left = fs.existsSync(raceRoot)
    ? fs.readdirSync(raceRoot).filter((d) => d !== raceSha)
    : ["(no store root)"];
  check(
    "build lock: two concurrent builders, ONE npm ci, both get the same sealed store, no .building or lock left",
    {
      exits: [r1.code, r2.code],
      builds: lines.filter((l) => l.startsWith("BUILD ")).length,
      sameStore: shas.size === 1,
      leftovers: left,
      waited: lines.some((l) => /is building store .* waiting/.test(l)),
    },
    { exits: [0, 0], builds: 1, sameStore: true, leftovers: [], waited: true },
  );
  if (r1.code || r2.code) console.log(r1.err.slice(-800), r2.err.slice(-800));
}
{
  // A dead holder's lock is broken and the build goes ahead; a live holder past the wait bound is a refusal.
  const lockTree = mkTree("lockTree");
  const lockShaHex = lockSha(fs.readFileSync(path.join(lockTree, "package-lock.json")));
  const deadRoot = path.join(tmp, "dead-store", `v${FORMAT}`);
  const deadLock = path.join(deadRoot, `${lockShaHex}.build-lock`);
  write(path.join(deadLock, "owner.json"), JSON.stringify({ pid: 2 ** 22 + 7, token: "t", at: 1 }));
  const deadCalls = [];
  const built = buildStore(lockTree, deadRoot, lockShaHex, {
    ...deps(deadCalls),
    log: () => {},
    lockPollMs: 10,
  });
  check(
    "build lock: a dead holder's lock is broken, the store builds once, the lock is gone",
    [
      Boolean(built?.contentSha),
      deadCalls.filter((c) => c.args.at(-2) === "--store-step").length,
      fs.existsSync(deadLock),
    ],
    [true, 1, false],
  );
  const liveRoot = path.join(tmp, "live-store", `v${FORMAT}`);
  const liveLock = path.join(liveRoot, `${lockShaHex}.build-lock`);
  write(
    path.join(liveLock, "owner.json"),
    JSON.stringify({ pid: process.pid, token: "other", at: Date.now() }),
  );
  const liveCalls = [];
  const liveLog = [];
  check(
    "build lock: a live holder past RF_TREE_INSTALL_BUILD_WAIT_MIN is a refusal; nothing built, its lock kept",
    [
      await outcome(() =>
        buildStore(lockTree, liveRoot, lockShaHex, {
          ...deps(liveCalls),
          env: { RF_TREE_INSTALL_BUILD_WAIT_MIN: "0.002" },
          log: (l) => liveLog.push(l),
          lockPollMs: 10,
        }),
      ),
      liveCalls.length,
      fs.existsSync(path.join(liveLock, "owner.json")),
      liveLog.some((l) => l.includes(`pid ${process.pid} is building store`)),
    ],
    ["refused", 0, true, true],
  );
}

// Part B GC (lead ruling 2026-12-02, owner's 12-01 bar "GC removes only unreferenced entries"): report-only unless
// --apply; an entry goes only if it is not the current lockfile's store, no tree marker names it, every file has one
// link, and a .building leftover's pid is dead. Removal = take that sha's build lock, rename to <name>.gc-<pid>-<ts>,
// re-check the links on the renamed folder (rename back if one appeared), then delete through the store-root guard.
{
  const gcStore = path.join(tmp, "gc-store");
  const gcRoot = path.join(gcStore, `v${FORMAT}`);
  const hex = (c) => c.repeat(64);
  const mkStore = (name) => (write(path.join(gcRoot, name, "node_modules", "a", "i.js"), "x"), path.join(gcRoot, name)); // prettier-ignore
  const cur = mkStore(hex("a"));
  const marked = mkStore(hex("b"));
  const linked = mkStore(hex("c"));
  const orphan = mkStore(hex("d"));
  mkStore(`${hex("e")}.building-999999999-1`);
  mkStore(`${hex("e")}.building-${process.pid}-2`);
  mkStore(`${hex("f")}.quarantine-3`);
  fs.mkdirSync(path.join(gcRoot, `${hex("a")}.build-lock`));
  write(path.join(gcRoot, "notes.txt"), "?");
  for (const d of [cur, marked, linked, orphan]) testAcl.seal(d);
  const treeM = path.join(tmp, "gc-treeM");
  write(path.join(treeM, "node_modules", TREE_MARKER), JSON.stringify({ store: marked }));
  const treeL = path.join(tmp, "gc-treeL");
  fs.mkdirSync(path.join(treeL, "node_modules", "a"), { recursive: true });
  fs.linkSync(
    path.join(linked, "node_modules", "a", "i.js"),
    path.join(treeL, "node_modules", "a", "i.js"),
  );
  const gcOpts = { trees: [treeM, treeL, path.join(tmp, "gc-no-such-tree")], keepShas: [hex("a")] };
  const label = (n) => n.replace(/^([0-9a-f])\1{63}/, "$1");
  const view = (plan) =>
    sortKeys(
      Object.fromEntries(plan.map((e) => [label(e.name), e.remove ? "remove" : `keep: ${e.why}`])),
    );
  const sortKeys = (o) =>
    Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)));
  check("GC plan: only unreferenced entries are marked for removal; each kept one says why", view(gcPlan(gcRoot, gcOpts)), sortKeys({
    a: "keep: the current lockfile's store",
    "a.build-lock": "keep: a build lock",
    b: "keep: a tree marker names it",
    c: "keep: a file in it has more than one link",
    d: "remove",
    "e.building-999999999-1": "remove",
    [`e.building-${process.pid}-2`]: "keep: its build is still running",
    "f.quarantine-3": "remove",
    "notes.txt": "keep: not a store entry",
  })); // prettier-ignore
  const gcLog = [];
  const gcDeps = (extra = {}) => ({
    env: { RF_INSTALL_STORE: gcStore },
    log: (l) => gcLog.push(l),
    gcTrees: gcOpts.trees,
    keepShas: gcOpts.keepShas,
    ...extra,
  });
  const names = () => fs.readdirSync(gcRoot).map(label).sort();
  const before = names();
  check(
    "GC without --apply is a report: exit 0, nothing removed, the would-remove list printed",
    [await main(["--gc"], gcDeps()), names(), gcLog.filter((l) => /would remove/.test(l)).length],
    [0, before, 3],
  );
  check(
    "GC --apply --only <entry> removes that entry and nothing else; no .gc- folder is left",
    [await main(["--gc", "--apply", "--only", hex("d")], gcDeps()), names()],
    [0, before.filter((n) => n !== "d")],
  );
  check(
    "GC --apply --only names a kept entry: refused, nothing removed",
    [
      await outcome(() => main(["--gc", "--apply", "--only", hex("b")], gcDeps())),
      fs.existsSync(marked),
    ],
    ["refused", true],
  );
  // A link that appears between the scan and the rename (a tree linking right then): rename back, keep it.
  const late = mkStore(hex("9"));
  testAcl.seal(late);
  const lateOut = path.join(tmp, "gc-late-link.js");
  const raced = await main(
    ["--gc", "--apply", "--only", hex("9")],
    gcDeps({
      gcAfterRename: (dir) => fs.linkSync(path.join(dir, "node_modules", "a", "i.js"), lateOut),
    }),
  );
  check(
    "GC: a link that appears after the rename puts the store back under its name, kept",
    [raced, fs.existsSync(path.join(late, "node_modules", "a", "i.js")), fs.existsSync(lateOut), names().some((n) => n.includes(".gc-"))],
    [0, true, true, false],
  ); // prettier-ignore
  mkStore(`${hex("7")}.gc-999999999-4`); // a killed GC run's renamed folder
  check(
    "GC --apply: the dead build, the quarantine and a killed GC's folder go; the kept ones stay",
    [await main(["--gc", "--apply"], gcDeps()), names()],
    [0, ["9", "a", "a.build-lock", "b", "c", `e.building-${process.pid}-2`, "notes.txt"]],
  );
  write(path.join(gcRoot, `x.gc-999999999-1`, "f"), "f");
  write(path.join(gcRoot, `x.gc-${process.pid}-1`, "node_modules", "f"), "f");
  check(
    "the store-root guard deletes only this run's own .gc- entry: another pid's, or a path inside one, is refused",
    [
      await refusedDel(() => storeRemove(path.join(gcRoot, `x.gc-999999999-1`))),
      await refusedDel(() =>
        storeRemove(path.join(gcRoot, `x.gc-${process.pid}-1`, "node_modules")),
      ),
      await refusedDel(() => storeRemove(cur)),
      fs.existsSync(cur),
    ],
    [true, true, true, true],
  );
}

// B1604 x darwin clones (r2-a on #4926): the clone path builds the same staged folders as the link path, writes the
// marker in the staged root, renames into place and runs the smoke check. Runs on every host: a copying stand-in for
// `cp -c` is injected through deps.clone with the clone seal.
{
  const fakeClone = (src, dst) => fs.cpSync(src, dst, { recursive: true });
  const cEnv = { RF_INSTALL_STORE: path.join(tmp, "staged-clone-store") };
  const binsRun = (calls) => (cmd, args, opts) => {
    if (args[0] === "exec") {
      calls.push(args.join(" "));
      return 0;
    }
    const r = fakeRun([])(cmd, args, opts);
    if (args.at(-2) === "--store-step")
      for (const bin of ["prisma", "jest"])
        write(path.join(args.at(-1), "node_modules", ".bin", bin), "#!/bin/sh\n");
    return r;
  };
  const cDeps = (calls, extra = {}) =>
    deps([], {
      env: cEnv,
      acl: { ...treeInstall.cloneSeal },
      clone: fakeClone,
      run: binsRun(calls),
      ...extra,
    });

  const treeCS = mkTree("treeCloneStop");
  const stopClone = (src, dst) => {
    if (!dst.includes(STAGE_DIR)) return fakeClone(src, dst); // the volume probe
    fakeClone(src, dst);
    throw Object.assign(new Error("EIO: clone stopped (injected)"), { code: "EIO" });
  };
  const cStopMsg = await message(() => main(["--tree", treeCS], cDeps([], { clone: stopClone })));
  check(
    "clone path: a clone that stops part-way fails, says the partial copy is under .tree-install-partial",
    [/stopped part-way/.test(cStopMsg), cStopMsg.includes(STAGE_DIR)],
    [true, true],
  );
  check(
    "clone path: a stopped clone leaves NO node_modules in the tree, only the staged folder, no marker",
    [
      fs.existsSync(path.join(treeCS, "node_modules")),
      fs.existsSync(path.join(treeCS, "apps", "api", "node_modules")),
      fs.existsSync(staged(treeCS)) || fs.existsSync(staged(treeCS, "apps/api/node_modules")),
      fs.existsSync(path.join(staged(treeCS), TREE_MARKER)),
    ],
    [false, false, true, false],
  );
  const cRerun = await message(() => main(["--tree", treeCS], cDeps([])));
  check(
    "clone path: the next run on a stopped clone refuses ahead of the clone and names the staged folder",
    [cRerun.includes(STAGE_DIR), /delete only those/.test(cRerun)],
    [true, true],
  );

  const treeCO = mkTree("treeCloneOk");
  const cCalls = [];
  const cExit = await main(["--tree", treeCO], cDeps(cCalls));
  const cMarkerP = path.join(treeCO, "node_modules", TREE_MARKER);
  const cMarker = fs.existsSync(cMarkerP) ? JSON.parse(fs.readFileSync(cMarkerP, "utf8")) : null;
  check(
    "clone path: a good clone lands in place with the clone marker, no staged folder left, and the smoke check runs",
    [
      cExit,
      cMarker?.mode,
      fs.existsSync(staged(treeCO)),
      fs.existsSync(staged(treeCO, "apps/api/node_modules")),
      fs.existsSync(path.join(treeCO, "apps", "api", "node_modules", "only-api", "package.json")),
      fs.lstatSync(path.join(treeCO, "node_modules", "@acme", "api")).isSymbolicLink(),
      fs.realpathSync(path.join(treeCO, "node_modules", "@acme", "api")) ===
        fs.realpathSync(path.join(treeCO, "apps", "api")),
      cCalls,
    ],
    [
      0,
      "clone",
      false,
      false,
      true,
      true,
      true,
      ["exec --no -- prisma --version", "exec --no -- jest --version"],
    ],
  );
}

// ── darwin: APFS clones (owner 12-02: Macs use the shared store) ──
// Each tree gets its OWN node_modules directories and a copy-on-write CLONE of every store file (clonefile, `cp -c`):
// a tree's write lands on its own blocks, so the store needs no seal and no read-only flag. Never a symlink or a
// hardlink to the store.
check(
  "sealFor: Windows = the ACE seal, darwin = APFS clones, any other host = none (plain npm ci)",
  [
    treeInstall.sealFor?.("win32") === winAcl,
    !!treeInstall.cloneSeal && treeInstall.sealFor?.("darwin") === treeInstall.cloneSeal,
    treeInstall.sealFor?.("linux") ?? null,
  ],
  [true, true, null],
);
if (process.platform === "darwin") {
  const cloneEnv = { RF_INSTALL_STORE: path.join(tmp, "clone-store") };
  const cloneDeps = (calls, extra = {}) =>
    deps(calls, { env: cloneEnv, acl: treeInstall.cloneSeal, ...extra });
  const treeC = mkTree("treeClone");
  const cloneStore = path.join(cloneEnv.RF_INSTALL_STORE, `v${FORMAT}`, sha);
  const callsC = [];
  const exitC = await main(["--tree", treeC], cloneDeps(callsC));
  const csf = path.join(cloneStore, "node_modules", "left-pad", "index.js");
  const ctf = path.join(treeC, "node_modules", "left-pad", "index.js");
  const st = (p) => fs.statSync(p, { throwIfNoEntry: false });
  check(
    "darwin: the tree installs from the store (no fallback npm ci)",
    [exitC, callsC.some((c) => c.args[3] === "tree-install-fallback")],
    [0, false],
  );
  check(
    "darwin: a tree file is a clone, not a hardlink (own inode, store nlink 1, same bytes)",
    [
      st(ctf)?.ino !== st(csf)?.ino,
      st(csf)?.nlink,
      fs.existsSync(ctf) && fs.readFileSync(ctf, "utf8"),
    ],
    [true, 1, "module.exports = 1;\n"],
  );
  check(
    "darwin: store and tree files carry no read-only flag (copy-on-write needs no seal; B1582)",
    [Boolean(st(csf) && st(csf).mode & 0o200), Boolean(st(ctf) && st(ctf).mode & 0o200)],
    [true, true],
  );
  const storeModules = path.join(cloneStore, "node_modules");
  const hashStore = () => (fs.existsSync(storeModules) ? treeHash(storeModules) : "no store");
  const storeHash = hashStore();
  const wrote = fs.existsSync(ctf) ? tryWrite(ctf) : "no tree";
  check(
    "darwin: a write to a tree file lands in the tree only; the store is byte-for-byte unchanged",
    [
      wrote,
      fs.existsSync(ctf) && fs.readFileSync(ctf, "utf8"),
      storeHash,
      hashStore() === storeHash,
    ],
    ["wrote", "tampered", storeHash === "no store" ? "a store" : storeHash, true],
  );
  check(
    "darwin: a .bin entry is a link to the tree's own copy of its package file",
    [
      fs
        .lstatSync(path.join(treeC, "node_modules", ".bin", "lp"), { throwIfNoEntry: false })
        ?.isSymbolicLink(),
      fs.existsSync(path.join(treeC, "node_modules", ".bin", "lp")) &&
        fs.realpathSync(path.join(treeC, "node_modules", ".bin", "lp")) ===
          fs.realpathSync(path.join(treeC, "node_modules", "left-pad", "index.js")),
    ],
    [true, true],
  );
  check(
    "darwin: node_modules is a real directory; the workspace links point into the tree",
    [
      !!fs.lstatSync(path.join(treeC, "node_modules"), { throwIfNoEntry: false }) &&
        !fs.lstatSync(path.join(treeC, "node_modules")).isSymbolicLink(),
      fs.existsSync(path.join(treeC, "node_modules", "@acme", "api")) &&
        fs.realpathSync(path.join(treeC, "node_modules", "@acme", "api")) ===
          fs.realpathSync(path.join(treeC, "apps", "api")),
    ],
    [true, true],
  );
  check(
    "darwin: the tree marker says the files are clones",
    (() => {
      try {
        return JSON.parse(fs.readFileSync(path.join(treeC, "node_modules", TREE_MARKER), "utf8"))
          .mode;
      } catch {
        return null;
      }
    })(),
    "clone",
  );
  // A whole root is cloned, so a file planted in the store outside its plan must stop the install, never reach a tree.
  const planted = path.join(cloneStore, "node_modules", "left-pad", "planted.js");
  write(planted, "not in the plan\n");
  const plantedTree = mkTree("treePlanted");
  const plantedOut = await outcome(() => main(["--tree", plantedTree], cloneDeps([])));
  check(
    "darwin: a store file outside the plan stops the clone (an error naming it, no marker written)",
    [
      /differs from the store plan.*planted\.js/.test(plantedOut),
      fs.existsSync(path.join(plantedTree, "node_modules", TREE_MARKER)),
    ],
    [true, false],
  );
  fs.chmodSync(path.dirname(planted), 0o755);
  fs.unlinkSync(planted); // the fixture's own plant, so the store is as sealed again

  // A volume that cannot clone: nothing is half-installed, and the tree gets a plain npm ci.
  const treeNC = mkTree("treeNoClone");
  const callsNC = [];
  const noClone = () => {
    throw Object.assign(new Error("clone not supported"), { code: "ENOTSUP" });
  };
  check(
    "darwin: a volume that cannot clone falls back to a plain npm ci before writing any node_modules",
    [
      await main(["--tree", treeNC], cloneDeps(callsNC, { clone: noClone })),
      callsNC.some((c) => c.args[3] === "tree-install-fallback"),
      fs.existsSync(path.join(treeNC, "node_modules", TREE_MARKER)),
    ],
    [0, true, false],
  );
}

fs.rmSync(tmp, { recursive: true, force: true }); // our own temp dir only (fs.rm unlinks junctions, never follows them)
console.log(`\ntree-install self-test: ${passed} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
