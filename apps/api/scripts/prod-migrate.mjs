// Apply pending Prisma migrations to the Railway PROD database via the public
// TCP proxy. Run it with `railway run` so the postgres service's variables are
// injected into this process's env (avoids the Windows `railway variables --json`
// TTY bug). Works from ANY cwd — it runs prisma from apps/api itself:
//
//   railway run --service postgres node apps/api/scripts/prod-migrate.mjs   # from repo root
//   # or, equivalently, from apps/api:
//   railway run --service postgres node scripts/prod-migrate.mjs
//
// It builds a proxy DATABASE_URL (password URL-encoded) from the injected vars, prints
// `migrate status`, runs `migrate deploy`, then spawns the read-only `schema-drift.mjs`
// as a post-deploy check and fails closed (nonzero exit) if the live schema still
// differs from the prisma/schema folder. It never prints the password.
// Before `migrate deploy` it enforces DEPLOY_GATED_FOLDERS (lib/deploy-gated-folders.mjs): a pending gated
// data folder is refused (exit 4, nothing applied) unless its prerequisite is recorded applied and the run
// names it with `--release-gated=<folder>` from origin/master with every commit status a success (the api deploy's among them).
// A `--release-gated` for a folder that is not gated, or not in this tree, is always refused. This is a permanent
// release step (step 1 of the canonical deploy flow in CLAUDE.md) — not a one-off
// script that is safe to delete after use.
import { execSync, spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { RAILWAY_PROXY_VARS, redactUrl, resolveDatabaseUrl } from "./lib/railway-db-url.mjs";
import {
  commitStatusVerdict,
  enforceDeployGate,
  gateTestOverride,
  originMasterCheck,
} from "./lib/deploy-gated-folders.mjs";

// Run prisma from apps/api (this script lives in apps/api/scripts) so the schema +
// prisma.config.ts resolve no matter what CWD the caller invoked us from.
const apiDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const e = process.env;

// Fail closed BEFORE resolving so the operator is told exactly which variables to supply.
// The resolve call below fails closed too (`requireProxy: true`): the helper's DATABASE_URL
// fallback is correct for the read-only schema-drift check, but this script WRITES schema and
// must never migrate whatever DATABASE_URL happens to be exported.
const missing = RAILWAY_PROXY_VARS.filter((k) => !e[k]);
if (missing.length) {
  console.error(
    `\nMissing env: ${missing.join(", ")}\n` +
      "Run this via:  railway run --service postgres node scripts/prod-migrate.mjs\n",
  );
  process.exit(1);
}

// Same construction this script has always used — now shared with scripts/schema-drift.mjs.
let url;
try {
  url = resolveDatabaseUrl(e, { requireProxy: true });
} catch (err) {
  console.error(
    `\n${err.message}\n` +
      "Run this via:  railway run --service postgres node scripts/prod-migrate.mjs\n",
  );
  process.exit(1);
}
const env = { ...e, DATABASE_URL: url };
console.log(`Target host: ${redactUrl(url)}`);

const run = (cmd) => execSync(cmd, { stdio: "inherit", env, cwd: apiDir });

// DEPLOY_GATED_FOLDERS (lib/deploy-gated-folders.mjs): refuse, before anything is applied, a run that would
// carry a gated data folder along with everything else `migrate deploy` finds pending. The whole step lives in the
// lib; on a refusal it exits 4 (policy), 5 (_prisma_migrations unreadable) or 6 (git fetch failed) and throws, so
// nothing below runs.
const gitRun = (args) => spawnSync("git", args, { cwd: apiDir, encoding: "utf8", shell: false });
const localFolders = readdirSync(resolve(apiDir, "prisma", "migrations"), { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name);
const gateTest = gateTestOverride(e); // TEST ONLY, jest workers only (see the lib)
await enforceDeployGate({
  manifest: gateTest?.manifest,
  localFolders,
  argv: process.argv.slice(2),
  readApplied: gateTest?.applied
    ? async () => new Set(gateTest.applied === "local" ? localFolders : gateTest.applied)
    : () => readAppliedMigrations(url),
  onOriginMaster: () => originMasterCheck(gitRun),
  deploysSucceeded: () =>
    commitStatusesSucceeded(gitRun(["rev-parse", "HEAD"]).stdout?.trim() ?? ""),
});

/** Folder names recorded applied (finished, not rolled back). Throws on any read error; the gate decides. */
async function readAppliedMigrations(connectionString) {
  const { Client } = createRequire(import.meta.url)("pg");
  const client = new Client({ connectionString });
  try {
    await client.connect();
    const { rows } = await client.query(
      `SELECT migration_name FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`,
    );
    return new Set(rows.map((r) => r.migration_name));
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** The commit statuses on GitHub (every Railway service posts one; L-360), judged by commitStatusVerdict. */
function commitStatusesSucceeded(sha) {
  if (!sha) return { ok: false, detail: "no HEAD sha" };
  const res = spawnSync("gh", ["api", `repos/{owner}/{repo}/commits/${sha}/status`], {
    cwd: apiDir,
    encoding: "utf8",
    shell: false,
  });
  if (res.status !== 0) return { ok: false, detail: `gh could not read the statuses of ${sha}` };
  let body;
  try {
    body = JSON.parse(res.stdout);
  } catch {
    return { ok: false, detail: `unreadable status response for ${sha}` };
  }
  return commitStatusVerdict(body, sha);
}

console.log("\n=== prisma migrate status ===");
try {
  run("npx prisma migrate status");
} catch {
  // `migrate status` exits non-zero when migrations are pending — that's expected.
}

console.log("\n=== prisma migrate deploy ===");
run("npx prisma migrate deploy");

console.log("\n=== post-deploy schema drift check ===");
const drift = spawnSync(process.execPath, [resolve(apiDir, "scripts", "schema-drift.mjs")], {
  cwd: apiDir,
  env,
  shell: false,
  stdio: "inherit",
});
if (drift.status !== 0) {
  console.error(
    "\npost-deploy drift check FAILED — migrations were APPLIED successfully, but the live " +
      "schema now differs from the prisma/schema folder; investigate before deploying the app " +
      "(see SQL above)",
  );
  process.exit(drift.status ?? 1);
}

console.log("\n✅ Migration applied.");
