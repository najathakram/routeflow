#!/usr/bin/env node
// Self-test for scripts/tree-install.mjs: temp dirs only, no npm (the store build's `npm ci` is a fake runner that
// writes a node_modules). Proves: hardlinks share data, generated folders are left out, npm's hidden lockfile is a
// per-tree copy, workspace links point into the TREE (never the store or another tree), a store file cannot be
// changed through a tree, the disk floor refuses a store build, an existing node_modules is refused, --dry-run
// writes nothing, and --stores only reports.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MANIFEST,
  Refusal,
  TREE_MARKER,
  buildStore,
  checkStore,
  classify,
  lockSha,
  main,
  rebaseLink,
  storeStep,
  storesReport,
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
const refusal = (fn) => {
  try {
    fn();
    return "no throw";
  } catch (e) {
    return e instanceof Refusal ? "refused" : `threw ${e.message}`;
  }
};
const refusalAsync = async (fn) => {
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
const mkLink = (target, at) => {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  if (IS_WIN) fs.symlinkSync(target, at, "junction");
  else fs.symlinkSync(path.relative(path.dirname(at), target), at, "dir");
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
    "node_modules/outside": { resolved: "../elsewhere", link: true },
  },
};

// ── pure helpers ──
check("workspaceDirs: link targets inside the repo only", workspaceDirs(LOCK), [
  "apps/api",
  "packages/pricing",
]);
check("lockSha is sha256 hex", lockSha(Buffer.from("x")).length, 64);
check("classify .cache -> skip", classify(".cache/babel/x.json"), "skip");
check("classify .prisma -> skip", classify(".prisma/client/index.js"), "skip");
check("classify hidden lockfile -> copy", classify(".package-lock.json"), "copy");
check(
  "classify nested .package-lock.json is a normal file",
  classify("foo/.package-lock.json"),
  "link",
);
check("classify package file -> link", classify("left-pad/index.js"), "link");
check("classify our own marker -> skip", classify(TREE_MARKER), "skip");
const sRoot = path.resolve("/s/store");
const tRoot = path.resolve("/t/tree");
check(
  "rebaseLink: absolute store target -> same place in the tree",
  rebaseLink(
    path.join(sRoot, "packages", "pricing") + path.sep,
    path.join(sRoot, "node_modules", "@acme", "pricing"),
    sRoot,
    tRoot,
  ),
  path.join(tRoot, "packages", "pricing"),
);
check(
  "rebaseLink: relative target -> same place in the tree",
  rebaseLink(
    "../../packages/pricing",
    path.join(sRoot, "node_modules", "@acme", "pricing"),
    sRoot,
    tRoot,
  ),
  path.join(tRoot, "packages", "pricing"),
);
check(
  "rebaseLink: \\\\?\\ prefix is stripped",
  IS_WIN
    ? rebaseLink(
        `\\\\?\\${sRoot}\\packages\\x`,
        path.join(sRoot, "node_modules", "x"),
        sRoot,
        tRoot,
      )
    : path.join(tRoot, "packages", "x"),
  path.join(tRoot, "packages", "x"),
);
check(
  "rebaseLink: a Windows junction still naming the temp build folder -> the tree",
  rebaseLink(
    path.join(sRoot + ".building-1-2", "apps", "api"),
    path.join(sRoot, "node_modules", "@acme", "api"),
    sRoot,
    tRoot,
    sRoot + ".building-1-2",
  ),
  path.join(tRoot, "apps", "api"),
);
check(
  "rebaseLink: a target outside the store is refused",
  refusal(() =>
    rebaseLink(
      path.resolve("/other/tree/packages/x"),
      path.join(sRoot, "node_modules", "x"),
      sRoot,
      tRoot,
    ),
  ),
  "refused",
);
check(
  "storesReport: unmatched store is removable, matched is not",
  storesReport(
    ["a", "b", "c"],
    [
      { sha: "a", installedFrom: "a" },
      { sha: "a", installedFrom: null },
      { sha: "x", installedFrom: "c" },
    ],
  ).map((r) => `${r.sha}:${r.matching}/${r.installed}/${r.removable}`),
  ["a:2/1/false", "b:0/0/true", "c:0/1/false"],
);

// ── fixture: a tree, and a store built by a fake `npm ci` ──
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tree-install-"));
const storeRoot = path.join(tmp, "store");
const mkTree = (name) => {
  const t = path.join(tmp, name);
  write(
    path.join(t, "package.json"),
    JSON.stringify({ name: "acme", scripts: { postinstall: "build-pricing" } }),
  );
  write(path.join(t, "package-lock.json"), JSON.stringify(LOCK, null, 2));
  write(path.join(t, ".npmrc"), "engine-strict=true\n");
  write(
    path.join(t, "apps", "api", "package.json"),
    JSON.stringify({ name: "@acme/api", scripts: { postinstall: "prisma generate" } }),
  );
  write(
    path.join(t, "packages", "pricing", "package.json"),
    JSON.stringify({ name: "@acme/pricing" }),
  );
  write(path.join(t, "packages", "pricing", "src.ts"), "export const x = 1;\n");
  return t;
};
const treeA = mkTree("treeA");
const sha = lockSha(fs.readFileSync(path.join(treeA, "package-lock.json")));
const LOCK_WITHOUT_OUTSIDE = (() => {
  // the real store build must not see the ../elsewhere link (it would be refused); drop it for the fixtures
  const l = structuredClone(LOCK);
  delete l.packages["node_modules/outside"];
  return l;
})();
for (const t of [treeA])
  write(path.join(t, "package-lock.json"), JSON.stringify(LOCK_WITHOUT_OUTSIDE, null, 2));
const sha2 = lockSha(fs.readFileSync(path.join(treeA, "package-lock.json")));

const fakeNpmCi = (calls) => (cmd, args, opts) => {
  calls.push({ cmd: path.basename(cmd), args, cwd: opts.cwd });
  // the heavy slot runs `node tree-install.mjs --store-step <dir>`, which runs npm ci in <dir>
  if (args.at(-2) !== "--store-step") return 0;
  const cwd = args.at(-1);
  write(path.join(cwd, "node_modules", "left-pad", "index.js"), "module.exports = 1;\n");
  write(path.join(cwd, "node_modules", "left-pad", "package.json"), "{}\n");
  write(path.join(cwd, "node_modules", ".package-lock.json"), "{}\n");
  write(path.join(cwd, "node_modules", ".cache", "x.json"), "{}\n");
  write(path.join(cwd, "node_modules", ".prisma", "client", "index.js"), "stale\n");
  write(
    path.join(cwd, "apps", "api", "node_modules", "only-api", "index.js"),
    "module.exports = 2;\n",
  );
  mkLink(path.join(cwd, "packages", "pricing"), path.join(cwd, "node_modules", "@acme", "pricing"));
  mkLink(path.join(cwd, "apps", "api"), path.join(cwd, "node_modules", "@acme", "api"));
  return 0;
};

// floor: refuse before writing anything
check(
  "store build under the 20 GB floor is refused",
  refusal(() =>
    buildStore(treeA, storeRoot, sha2, { run: fakeNpmCi([]), freeGb: () => 19.9, log: () => {} }),
  ),
  "refused",
);
check("refused build wrote nothing", fs.existsSync(storeRoot), false);

// the step inside the slot re-checks the floor at grant time
const stepCalls = [];
const stepRun = (cmd, args, o) => (stepCalls.push(`${cmd} ${args.join(" ")}`), 0);
check(
  "store step under the floor at grant: exit 2, npm not run",
  [storeStep(tmp, { run: stepRun, freeGb: () => 12, log: () => {} }), stepCalls.length],
  [2, 0],
);
check(
  "store step over the floor runs npm ci --ignore-scripts",
  [storeStep(tmp, { run: stepRun, freeGb: () => 25, log: () => {} }), stepCalls],
  [0, ["npm ci --ignore-scripts --no-audit --no-fund"]],
);

// dry run writes nothing
const dryLog = [];
check(
  "--dry-run exits 0",
  await main(["--tree", treeA, "--dry-run"], {
    env: { RF_INSTALL_STORE: storeRoot },
    log: (s) => dryLog.push(s),
    freeGb: () => 50,
  }),
  0,
);
check(
  "--dry-run reports the missing store",
  dryLog.some((l) => /MISSING/.test(l)),
  true,
);
check(
  "--dry-run wrote no store and no node_modules",
  [fs.existsSync(storeRoot), fs.existsSync(path.join(treeA, "node_modules"))],
  [false, false],
);

// real install (fake npm)
const calls = [];
const deps = {
  env: { RF_INSTALL_STORE: storeRoot },
  run: fakeNpmCi(calls),
  log: () => {},
  freeGb: () => 50,
  ensureHooks: () => {},
};
check("install exits 0", await main(["--tree", treeA], deps), 0);
const storeDir = path.join(storeRoot, sha2);
check("store has a manifest", fs.existsSync(path.join(storeDir, MANIFEST)), true);
check(
  "store build went through the heavy slot with --ignore-scripts",
  [calls[0].args.slice(1, 4), calls[0].args.at(-2)],
  [["run", "--label", "tree-install-store"], "--store-step"],
);
check(
  "store drops generated .cache/.prisma",
  [
    fs.existsSync(path.join(storeDir, "node_modules", ".cache")),
    fs.existsSync(path.join(storeDir, "node_modules", ".prisma")),
  ],
  [false, false],
);
const sf = path.join(storeDir, "node_modules", "left-pad", "index.js");
const tf = path.join(treeA, "node_modules", "left-pad", "index.js");
check(
  "tree file is a hardlink of the store file",
  fs.statSync(tf).ino === fs.statSync(sf).ino && fs.statSync(tf).nlink >= 2,
  true,
);
check(
  "workspace-only dep linked too",
  fs.existsSync(path.join(treeA, "apps", "api", "node_modules", "only-api", "index.js")),
  true,
);
check(
  "tree node_modules is a real directory, not a link",
  fs.lstatSync(path.join(treeA, "node_modules")).isSymbolicLink(),
  false,
);
check(
  "tree package dir is a real directory",
  fs.lstatSync(path.join(treeA, "node_modules", "left-pad")).isSymbolicLink(),
  false,
);
const hidden = path.join(treeA, "node_modules", ".package-lock.json");
check(
  "hidden lockfile is a per-tree copy (nlink 1, writable)",
  [fs.statSync(hidden).nlink, Boolean(fs.statSync(hidden).mode & 0o200)],
  [1, true],
);
check(
  "no .cache / .prisma taken from the store",
  [
    fs.existsSync(path.join(treeA, "node_modules", ".cache")),
    fs.existsSync(path.join(treeA, "node_modules", ".prisma")),
  ],
  [false, false],
);
const wl = path.join(treeA, "node_modules", "@acme", "pricing");
check(
  "workspace link resolves into THIS tree",
  fs.realpathSync(wl),
  fs.realpathSync(path.join(treeA, "packages", "pricing")),
);
check(
  "tree marker names the store",
  JSON.parse(fs.readFileSync(path.join(treeA, "node_modules", TREE_MARKER), "utf8")).lockSha,
  sha2,
);
let writeErr = "wrote";
try {
  fs.writeFileSync(tf, "tampered");
} catch (e) {
  writeErr = e.code === "EPERM" || e.code === "EACCES" ? "blocked" : e.code;
}
// root ignores the read-only bit (some containers run as root); the guard is for lane users
check(
  "writing a linked file in place is blocked (read-only)",
  process.getuid?.() === 0 ? "blocked" : writeErr,
  "blocked",
);
check("store file unchanged", fs.readFileSync(sf, "utf8"), "module.exports = 1;\n");
check(
  "postinstall ran at the root and in the workspace that has one",
  calls.slice(1).map((c) => `${path.relative(treeA, c.cwd) || "."}:${c.args.join(" ")}`),
  [".:run postinstall --if-present", `${path.join("apps", "api")}:run postinstall`],
);

// a second tree reuses the store (no npm ci), and deleting its link leaves the store intact
const treeB = mkTree("treeB");
write(path.join(treeB, "package-lock.json"), JSON.stringify(LOCK_WITHOUT_OUTSIDE, null, 2));
const calls2 = [];
check("second tree exits 0", await main(["--tree", treeB], { ...deps, run: fakeNpmCi(calls2) }), 0);
check(
  "second tree ran no npm ci",
  calls2.some((c) => c.args.includes("--store-step")),
  false,
);
check(
  "second tree's workspace link resolves into treeB, not treeA",
  fs.realpathSync(path.join(treeB, "node_modules", "@acme", "pricing")),
  fs.realpathSync(path.join(treeB, "packages", "pricing")),
);
fs.unlinkSync(path.join(treeB, "node_modules", "left-pad", "index.js"));
check(
  "unlinking in treeB keeps the store and treeA",
  [fs.existsSync(sf), fs.existsSync(tf)],
  [true, true],
);
const manifest = JSON.parse(fs.readFileSync(path.join(storeDir, MANIFEST), "utf8"));
check("checkStore: nothing changed or writable", checkStore(storeDir, manifest), {
  changed: [],
  writable: [],
});

// refusals
check(
  "existing node_modules is refused",
  await refusalAsync(() => main(["--tree", treeA], deps)),
  "refused",
);
const treeC = mkTree("treeC"); // a different lockfile (it keeps the ../elsewhere entry) -> its own store
check(
  "a different lockfile installs from its own store",
  await main(["--tree", treeC], { ...deps, run: fakeNpmCi([]) }),
  0,
);
check("treeC got its own store", fs.existsSync(path.join(storeRoot, sha, MANIFEST)), true);

// --verify on an already-installed tree runs the checks only (no install, no refusal)
const vCalls = [];
check(
  "--verify on an installed tree: checks only, exit 0",
  await main(["--tree", treeA, "--verify"], {
    ...deps,
    run: (c, args) => (vCalls.push(args.join(" ")), 0),
  }),
  0,
);
check(
  "--verify ran check-types under the heavy slot, then the Jest spec; no npm ci, no postinstall",
  [vCalls.length, /tree-install-verify -- npm run check-types$/.test(vCalls[0]), vCalls[1]],
  [2, true, "jest src/common/enum-parity.spec.ts"],
);

// --stores report
const report = [];
check(
  "--stores exits 0",
  await main(["--stores", "--tree", treeA], {
    env: { RF_INSTALL_STORE: storeRoot },
    log: (s) => report.push(s),
    treeLockShas: () => [{ dir: treeA, sha: sha2, installedFrom: sha2 }],
  }),
  0,
);
check(
  "--stores marks the unused stores removable, the used one in use",
  report.map((l) => `${l.slice(0, 4)}:${/REMOVABLE/.test(l) ? "R" : "U"}`).sort(),
  [`${sha.slice(0, 4)}:R`, `${sha2.slice(0, 4)}:U`].sort(),
);
check(
  "--stores deleted nothing",
  [sha, sha2].every((s) => fs.existsSync(path.join(storeRoot, s))),
  true,
);

// cleanup: our own temp dir only (fs.rm unlinks junctions, never follows them)
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\ntree-install self-test: ${passed} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
