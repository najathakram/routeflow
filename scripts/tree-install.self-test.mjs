#!/usr/bin/env node
// Self-test for scripts/tree-install.mjs (part A): temp dirs only, no npm. The heavy-slot `npm ci` is a fake runner
// that writes a node_modules. Proves: hardlinks share data; generated folders are left out; npm's hidden lockfile is
// a per-tree copy; workspace links point into the TREE; the store is sealed read-only and checked before linking
// (size, mtime, read-only, and the deep content hash), a failed check or the kill switch falls back to a plain
// npm ci; the disk floor refuses (before queueing and at slot grant); an existing node_modules is refused; and tree B
// is byte-for-byte unchanged after tree A runs its tools (generate, in-place write attempt, replace, delete).
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  FORMAT,
  FULL_INSTALL_GB,
  MIN_FREE_GB,
  MANIFEST,
  PLAN_FILE,
  Refusal,
  TREE_MARKER,
  buildStore,
  checkStore,
  classify,
  linkTargets,
  lockSha,
  materialize,
  lockfileMismatches,
  main,
  rebaseLink,
  storeStep,
  workspaceDirs,
} from "./tree-install.mjs";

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
    "": { name: "acme", workspaces: ["apps/*", "packages/*"] },
    "apps/api": { name: "@acme/api" },
    "packages/pricing": { name: "@acme/pricing" },
    "node_modules/@acme/api": { resolved: "apps/api", link: true },
    "node_modules/@acme/pricing": { resolved: "packages/pricing", link: true },
    "node_modules/left-pad": { version: "1.0.0" },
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
    JSON.stringify({ name: "acme", scripts: { postinstall: "build" } }),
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
  return 0;
};
const env = { RF_INSTALL_STORE: storeBase };
const deps = (calls, extra = {}) => ({
  env,
  run: fakeRun(calls),
  log: () => {},
  freeGb: () => 50,
  ensureHooks: () => {},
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
  ["node_modules/left-pad: not 1.0.0", "apps/api/node_modules/only-api: missing"],
);

// install tree A (builds the store)
const callsA = [];
check("tree A installs", await main(["--tree", treeA], deps(callsA)), 0);
check(
  "store build went through the slot as --store-step",
  [callsA[0].args.slice(1, 4), callsA[0].args.at(-2)],
  [["run", "--label", "tree-install-store"], "--store-step"],
);
const manifest = JSON.parse(fs.readFileSync(path.join(storeDir, MANIFEST), "utf8"));
const plan = JSON.parse(fs.readFileSync(path.join(storeDir, PLAN_FILE), "utf8"));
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
check("store files are read-only", Boolean(fs.statSync(sf).mode & 0o222), false);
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
let inPlace = "wrote";
try {
  fs.writeFileSync(tf, "tampered"); // a stray in-place write
} catch (e) {
  inPlace = ["EPERM", "EACCES"].includes(e.code) ? "blocked" : e.code;
}
check("an in-place write to a linked file is blocked", ROOT ? "blocked" : inPlace, "blocked");
const pj = path.join(treeA, "node_modules", "left-pad", "package.json");
fs.unlinkSync(pj); // replace = unlink + create
fs.writeFileSync(pj, '{"version":"9.9.9"}');
fs.unlinkSync(path.join(treeA, "apps", "api", "node_modules", "only-api", "package.json")); // delete
check(
  "tree B unchanged after tree A ran its tools",
  treeHash(path.join(treeB, "node_modules")),
  before,
);
check(
  "store passes its check after tree A ran its tools",
  checkStore(storeDir, manifest, plan, sha, { deep: true }),
  [],
);

// a broken store falls back to a plain npm ci in the tree
fs.chmodSync(sf, 0o644);
check("checkStore: a writable store file is caught", checkStore(storeDir, manifest, plan, sha), [
  `node_modules/left-pad/index.js: writable`,
]);
const treeC = mkTree("treeC");
const callsC = [];
check("tree C: failed check falls back, exit 0", await main(["--tree", treeC], deps(callsC)), 0);
check(
  "fallback ran npm ci in the tree under the slot, then postinstall",
  [callsC[0].args[3], callsC[0].args.at(-1), callsC.length],
  ["tree-install-fallback", treeC, 3],
);
check(
  "fallback made no links",
  fs.existsSync(path.join(treeC, "node_modules", TREE_MARKER)),
  false,
);
fs.writeFileSync(sf, "module.exports = 2;\n"); // same size, new content
fs.utimesSync(sf, new Date(manifest.sealedAtMs - 5000), new Date(manifest.sealedAtMs - 5000));
fs.chmodSync(sf, 0o444);
check(
  "stat check alone misses a same-size rewrite with an old mtime",
  checkStore(storeDir, manifest, plan, sha),
  [],
);
check("the deep check catches it", checkStore(storeDir, manifest, plan, sha, { deep: true }), [
  "content hash differs from the seal",
]);
fs.chmodSync(sf, 0o644);
fs.writeFileSync(sf, "module.exports = 1;\n");
fs.utimesSync(sf, new Date(manifest.sealedAtMs - 5000), new Date(manifest.sealedAtMs - 5000));
fs.chmodSync(sf, 0o444);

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
const bin = { ...one, links: [{ rel: "node_modules/.bin/lp", raw: "../left-pad/index.js" }] };
check(
  "a .bin link to a store file: allowed off Windows, refused (file target) on Windows",
  await outcome(() => linkTargets(storeDir, treeG, bin, workspaceDirs(LOCK))),
  IS_WIN ? "refused" : "no throw",
);

// LOW: the plan file is sealed by its hash
const planPath = path.join(storeDir, PLAN_FILE);
const planOrig = fs.readFileSync(planPath);
fs.chmodSync(planPath, 0o644);
fs.writeFileSync(planPath, JSON.stringify({ ...plan, files: plan.files.slice(1) }));
const treeH = mkTree("treeH");
const callsH = [];
check(
  "a changed plan file: falls back to npm ci, no links",
  [
    await main(["--tree", treeH], deps(callsH)),
    callsH[0].args[3],
    fs.existsSync(path.join(treeH, "node_modules", TREE_MARKER)),
  ],
  [0, "tree-install-fallback", false],
);
fs.writeFileSync(planPath, planOrig);
fs.chmodSync(planPath, 0o444);

// fix 1(a), Windows: which deleters flip the read-only flag that a store file shares with its tree links
if (IS_WIN) {
  const proof = path.join(tmp, "deleters");
  const sh = (c, a, cwd) => spawnSync(c, a, { cwd, encoding: "utf8", windowsHide: true }).status;
  const flips = {};
  for (const how of [
    "del /f",
    "rmdir /s /q",
    "git worktree remove",
    "node rm",
    "git bash rm -rf",
  ]) {
    const d = path.join(proof, how.replace(/[^a-z]+/g, "-"));
    const sfile = path.join(d, "store", "f.js");
    write(sfile, "sealed");
    fs.chmodSync(sfile, 0o444);
    const repo = path.join(d, "repo");
    const wt = path.join(repo, "wt");
    write(path.join(repo, ".gitignore"), "node_modules");
    sh("git", ["init", "-q"], repo);
    sh("git", ["add", ".gitignore"], repo);
    sh("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "t"], repo);
    sh("git", ["worktree", "add", "-q", "--detach", wt], repo);
    const link = path.join(wt, "node_modules", "p", "f.js");
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.linkSync(sfile, link);
    if (how === "del /f") sh("cmd", ["/c", "del", "/f", "/q", link]);
    else if (how === "rmdir /s /q") sh("cmd", ["/c", "rmdir", "/s", "/q", wt]);
    else if (how === "git worktree remove") sh("git", ["worktree", "remove", "--force", wt], repo);
    else if (how === "node rm") fs.rmSync(wt, { recursive: true, force: true });
    else sh("rm", ["-rf", wt]);
    flips[how] = [!fs.existsSync(link), Boolean(fs.statSync(sfile).mode & 0o200)];
  }
  check("deleters on Windows: [link gone, store file writable after]", flips, {
    "del /f": [true, true],
    "rmdir /s /q": [true, true],
    "git worktree remove": [true, true],
    "node rm": [true, false],
    "git bash rm -rf": [true, false],
  });
}

fs.rmSync(tmp, { recursive: true, force: true }); // our own temp dir only (fs.rm unlinks junctions, never follows them)
console.log(`\ntree-install self-test: ${passed} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
