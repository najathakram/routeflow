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
// names it with `--release-gated=<folder>` from origin/master with every commit status a success. This is a permanent
// release step (step 1 of the canonical deploy flow in CLAUDE.md) — not a one-off
// script that is safe to delete after use.
import { execSync, spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { RAILWAY_PROXY_VARS, redactUrl, resolveDatabaseUrl } from "./lib/railway-db-url.mjs";
import {
  DEPLOY_GATED_FOLDERS,
  GATED_REFUSAL_EXIT,
  checkGatedFolders,
  parseReleaseGated,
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
// carry a gated data folder along with everything else `migrate deploy` finds pending.
const localFolders = readdirSync(resolve(apiDir, "prisma", "migrations"), { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name);
if (localFolders.some((f) => DEPLOY_GATED_FOLDERS[f])) {
  console.log("\n=== deploy-gated folders ===");
  const applied = await readAppliedMigrations(url);
  const git = (args) =>
    spawnSync("git", args, { cwd: apiDir, encoding: "utf8", shell: false }).stdout?.trim() ?? "";
  const verdict = checkGatedFolders({
    localFolders,
    applied,
    release: parseReleaseGated(process.argv.slice(2)),
    onOriginMaster: () => {
      git(["fetch", "-q", "origin", "master"]);
      const head = git(["rev-parse", "HEAD"]);
      return head !== "" && head === git(["rev-parse", "origin/master"]);
    },
    deploysSucceeded: () => commitStatusesSucceeded(git(["rev-parse", "HEAD"])),
  });
  if (!verdict.ok) {
    console.error("\nREFUSED (DEPLOY_GATED_FOLDERS); nothing was applied:");
    for (const line of verdict.errors) console.error(`  - ${line}`);
    process.exit(GATED_REFUSAL_EXIT);
  }
  console.log(
    verdict.gatedPending.length
      ? `released: ${verdict.gatedPending.join(", ")}`
      : "no gated folder pending",
  );
}

/** Folder names recorded applied (finished, not rolled back). A fresh database has none. */
async function readAppliedMigrations(connectionString) {
  const { Client } = createRequire(import.meta.url)("pg");
  const client = new Client({ connectionString });
  try {
    await client.connect();
    const { rows } = await client.query(
      `SELECT migration_name FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`,
    );
    return new Set(rows.map((r) => r.migration_name));
  } catch (err) {
    if (err?.code === "42P01") return new Set(); // no _prisma_migrations table yet
    console.error(
      `\nREFUSED (DEPLOY_GATED_FOLDERS): could not read _prisma_migrations (${err?.code ?? "error"}); nothing was applied`,
    );
    process.exit(GATED_REFUSAL_EXIT);
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** Combined commit status on GitHub (every Railway service posts one; L-360): success only, none pending. */
function commitStatusesSucceeded(sha) {
  if (!sha) return { ok: false, detail: "no HEAD sha" };
  const res = spawnSync("gh", ["api", `repos/{owner}/{repo}/commits/${sha}/status`], {
    cwd: apiDir,
    encoding: "utf8",
    shell: false,
  });
  if (res.status !== 0) return { ok: false, detail: `gh could not read the statuses of ${sha}` };
  try {
    const body = JSON.parse(res.stdout);
    const states = (body.statuses ?? []).map((s) => `${s.context}=${s.state}`).join(", ");
    if (body.state === "success" && body.total_count > 0) return { ok: true, detail: states };
    return {
      ok: false,
      detail: `combined state ${body.state} on ${sha} (${states || "no statuses"})`,
    };
  } catch {
    return { ok: false, detail: `unreadable status response for ${sha}` };
  }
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
