#!/usr/bin/env node
// `npm run verify` runs this between its fixed bookends (package.json): the steps live in scripts/verify-chain.txt,
// one per line; this runs them in order, stops at the first failure with that step's exit code, and prints a
// per-step timing table at the end and on failure.
//
//   node scripts/verify-chain.mjs              run the chain
//   node scripts/verify-chain.mjs --list       print what WOULD run and why, run nothing
//   node scripts/verify-chain.mjs --list --files a,b   pretend the diff is these files
//
// CI / FULL_VERIFY=1 / RF_VERIFY_ALL=1, master and an uncomputable diff run every step. See the chain file header.
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { changedFilesSince, currentBranch } from "./lib/verify-scope.mjs";
import { classifyChange, parseChain, runChain, runsAll, selectSteps } from "./lib/verify-chain.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const CHAIN_FILE = join(ROOT, "scripts", "verify-chain.txt");

export const readChain = (file = CHAIN_FILE) => parseChain(readFileSync(file, "utf8"));

/** node_modules folders (root, apps/*, packages/*) that are a link (junction or symlink) to another folder. */
export function linkedNodeModules(
  root,
  fs = { lstat: lstatSync, list: readdirSync, exists: existsSync },
) {
  const dirs = [root];
  for (const g of ["apps", "packages"]) {
    try {
      for (const d of fs.list(join(root, g))) dirs.push(join(root, g, d));
    } catch {
      /* no such group */
    }
  }
  return dirs
    .map((d) => join(d, "node_modules"))
    .filter((p) => fs.exists(p) && fs.lstat(p).isSymbolicLink());
}

export function linkRefusal(links) {
  return links.length === 0
    ? null
    : `verify: refused. node_modules is a link to another folder here (${links.join(", ")}). ` +
        "A linked node_modules runs this tree's tests against another tree's packages. " +
        "Remove the link, run `npm ci` in this folder, then retry.";
}

/** Changed files for the selection; null (= run everything) on master/main/detached or an uncomputable diff. */
export function diffFiles(root, { branch = currentBranch(root), files } = {}) {
  if (!branch || branch === "master" || branch === "main" || branch === "HEAD") return null;
  return files === undefined ? changedFilesSince(root) : files;
}

function main() {
  const args = process.argv.slice(2);
  const list = args.includes("--list");
  const fi = args.indexOf("--files");
  const files = fi !== -1 ? (args[fi + 1] ?? "").split(",").filter(Boolean) : diffFiles(ROOT);
  const steps = readChain();
  if (!list && !process.env.CI) {
    const refusal = linkRefusal(linkedNodeModules(ROOT));
    if (refusal) {
      console.error(refusal);
      process.exit(1);
    }
  }
  const selection = selectSteps(steps, { files, env: process.env });
  console.log(
    `verify-chain: change class ${runsAll(process.env) ? "all" : classifyChange(files)}; ` +
      `${selection.filter((s) => s.run).length} of ${steps.length} steps will run`,
  );
  if (list) {
    for (const { step, run, why } of selection)
      console.log(`${run ? "RUN " : "skip"} ${step.id}${why ? "  -- " + why : ""}`);
    return;
  }
  const { code } = runChain(selection, {
    spawn: (step) =>
      spawnSync(step.cmd, {
        cwd: ROOT,
        shell: true,
        stdio: "inherit",
        env: { ...process.env, ...step.env },
      }).status,
  });
  process.exit(code);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
