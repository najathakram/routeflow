#!/usr/bin/env node
// Cross-shell environment wrapper for the root `local:*` scripts.
//
// WHY: npm runs package scripts through the platform shell — cmd.exe on Windows unless
// `script-shell` is configured. The POSIX `VAR="x" sh -c '…'` prefix form therefore fails
// there with "'DATABASE_URL' is not recognized as an internal or external command", which
// broke every local:* gate on a Windows checkout. This script sets the variables in Node and
// hands the command to the platform shell, so the same package.json line works on both.
//
// Usage: node scripts/local-env.mjs [--db] [--smoke] [--db-specs] [--smtp-specs] [--e2e]
//          [--build-sha] [--proof-stack] [--stack-guard] -- "<command string>" [--force]
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  spawnAsync,
  withHeavySlot,
  HeavySlotTimeout,
  TIMEOUT_EXIT_CODE,
} from "./lib/heavy-slot.mjs";
import { loadLocalSaEnv } from "./lib/local-sa-env.mjs";
import {
  readStackVolumes,
  readStackWorkingDirs,
  removesVolumes,
  splitForce,
  stackOwnerVerdict,
} from "./lib/compose-stack-owner.mjs";
import { ensureMailpitTls } from "./lib/mailpit-tls.mjs";
import {
  STACK_IMAGES,
  buildStamp,
  checkProofStack,
  isAncestor,
  readImage,
  requiredCommit,
  stampLine,
} from "./lib/proof-stack.mjs";
import { fileURLToPath } from "node:url";

// Repo root, computed from this file's own location — used to build an ABSOLUTE
// PLAYWRIGHT_JSON_OUTPUT_FILE below so the result doesn't depend on the child's cwd
// (Playwright resolves that env var relative to process.cwd(), not the config file's
// directory — see the comment at its use site).
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const HELP = `local-env.mjs — run a command with the local compose environment applied

Usage: node scripts/local-env.mjs [flags] -- "<command string>"

Flags:
  --db         DATABASE_URL for the compose Postgres on localhost:5432, using the same
               POSTGRES_USER/POSTGRES_PASSWORD/POSTGRES_DB defaults as docker-compose.yml
               (user / pass / routeflow_dev). Any inherited Railway proxy variables are
               REMOVED from the child environment so a \`railway run\`-tainted shell can
               never redirect a local command at production.
  --smoke      SMOKE_BASE_URL=http://localhost:3000, SMOKE_TENANT_SLUG=test,
               SMOKE_WAIT_RETRIES=30.
  --db-specs   RUN_DB_SPECS=local.
  --smtp-specs RUN_SMTP_SPECS=local plus the compose mailpit target: SMTP_TEST_HOST=127.0.0.1,
               SMTP_TEST_PORT=1025, SMTP_TEST_USER/PASS (the local throwaway credential from
               docker-compose.yml), MAILPIT_API_URL=http://127.0.0.1:8025 and
               NODE_EXTRA_CA_CERTS=<repo-root>/docker/mailpit-tls/cert.pem (trust for the
               throwaway cert — TLS verification stays ON; this one is always set, replacing any
               inherited value). Any SMTP_TEST_*/MAILPIT_API_URL already exported is kept, so the
               same mailpit can be targeted on other ports.
  --e2e        Local Playwright E2E lane vars: PLAYWRIGHT_BASE_URL=http://localhost:3001,
               SMOKE_BASE_URL=http://localhost:3000, PLAYWRIGHT_TENANT_SLUG=e2e-routeflow,
               E2E_SEED_DATABASE_URL=<the compose Postgres URL, same POSTGRES_USER/
               POSTGRES_PASSWORD/POSTGRES_DB defaults as --db>, PLAYWRIGHT_JSON_OUTPUT_FILE=
               <repo-root>/.campaign/runs/web-e2e-local.json (an absolute path — keeps the
               local run out of web-e2e.json, which scripts/campaign-check.mjs reads as
               campaign evidence).
  --build-sha  #2491: ROUTEFLOW_BUILD_SHA=<this checkout's HEAD> and ROUTEFLOW_BUILD_DIRTY=true|false,
               which docker-compose.yml stamps on the api/web images as the org.routeflow.sha /
               org.routeflow.dirty labels (used by local:up and local:build).
  --proof-stack  #2491 (SA-473 (d)): BEFORE the command runs, read both stack images' build shas,
               print them as one "proof-stack:" line, append the record to
               local-assets/proof-stack.jsonl (PROOF_STACK_LOG overrides), and refuse (exit 1,
               "stale image", command never run) unless each image was built from a descendant
               of PROOF_STACK_REQUIRE (a PR's merge or head commit) or, when that is unset, of
               this checkout's HEAD. With PROOF_STACK_REQUIRE set, an image built from a dirty
               tree is refused too (the HEAD dev loop only warns).
  --stack-guard  I-191: before the command runs, read the "routeflow" compose project's containers
               (and, for a down -v, its volumes). Run only when the stack is provably this folder's
               (com.docker.compose.project.working_dir) or nothing would be removed. Refuse with
               exit 2, command never run, when a container names another folder, when the owner is
               unknown (docker silent, a blank label), or when down -v would remove volumes no
               container vouches for. A --force after the command string overrides; in this mode
               only, --force is the guard's. db:down, local:down and local:reset run through it.
  --help       Print this help and exit 0.

The ports named above are docker-compose.yml's defaults. RF_PG_PORT, RF_API_PORT, RF_WEB_PORT, RF_SMTP_PORT and
RF_MAILPIT_UI_PORT move them for a second stack (with COMPOSE_PROJECT_NAME), exported in the shell.

Everything after \`--\` is one command string, run through the platform shell (so \`&&\`
chains work under both cmd.exe and sh). The child's exit status is this script's status.
`;

const argv = process.argv.slice(2);
if (argv.includes("--help")) {
  console.log(HELP);
  process.exit(0);
}

const sep = argv.indexOf("--");
if (sep === -1 || argv.length <= sep + 1) {
  console.error('local-env: expected `-- "<command string>"` — see --help');
  process.exit(1);
}
const flags = new Set(argv.slice(0, sep));
// I-191: `npm run local:reset -- --force` lands `--force` after the command string. Under
// --stack-guard it is the guard's; every other mode passes it to the wrapped command (R-1400 L1).
const { args: commandArgs, force } = splitForce(argv.slice(sep + 1), {
  guarded: flags.has("--stack-guard"),
});
const command = commandArgs.join(" ");

const unknown = [...flags].filter(
  (f) =>
    ![
      "--db",
      "--smoke",
      "--db-specs",
      "--smtp-specs",
      "--e2e",
      "--build-sha",
      "--proof-stack",
      "--stack-guard",
    ].includes(f),
);
if (unknown.length) {
  console.error(`local-env: unknown flag(s): ${unknown.join(", ")} — see --help`);
  process.exit(1);
}

const env = { ...process.env };
// W-894: the host ports docker-compose.yml publishes; a second stack moves them (`||` as compose's `:-`).
const pgPort = process.env.RF_PG_PORT || "5432";
const apiUrl = `http://localhost:${process.env.RF_API_PORT || "3000"}`;
const webUrl = `http://localhost:${process.env.RF_WEB_PORT || "3001"}`;

// I-191 (lead ruling 12-03): compose pins one "routeflow" project per machine, so down/reset from
// any folder act on the one stack. Run only when the stack is provably this folder's; an unknown
// owner refuses too (R-1400 F1), unless --force.
if (flags.has("--stack-guard")) {
  const wipes = removesVolumes(command);
  const verdict = stackOwnerVerdict({
    workingDirs: readStackWorkingDirs(),
    volumes: wipes ? readStackVolumes() : null,
    removesVolumes: wipes,
    repoRoot: REPO_ROOT,
    force,
  });
  if (!verdict.ok) {
    console.error(verdict.message);
    process.exit(2);
  }
  if (verdict.forced) console.error(`local-env: --force: acting anyway: ${verdict.why}`);
}

// SA-1248: the local mail TLS pair is generated per machine (never tracked). Ensure it before any
// mode that builds, proves or exercises the stack; a missing tool stops here, command never run.
if (flags.has("--build-sha") || flags.has("--proof-stack") || flags.has("--smtp-specs")) {
  try {
    const { generated } = ensureMailpitTls({ repoRoot: REPO_ROOT });
    console.error(`mailpit tls: ${generated ? "generated" : "kept"}`);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}

if (flags.has("--db")) {
  // The Railway proxy variables win over DATABASE_URL in scripts/lib/railway-db-url.mjs, so a
  // shell that has run `railway run --service postgres` would otherwise point a local command
  // at the production database. Strip them before the child ever sees them.
  for (const key of Object.keys(env)) {
    if (key.startsWith("RAILWAY_")) delete env[key];
  }
  // `||` not `??`, to match docker-compose.yml's `${POSTGRES_USER:-user}`: an exported-but-empty
  // variable falls back to the default there too.
  const user = process.env.POSTGRES_USER || "user";
  const password = process.env.POSTGRES_PASSWORD || "pass";
  const database = process.env.POSTGRES_DB || "routeflow_dev";
  env.DATABASE_URL = `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@localhost:${pgPort}/${encodeURIComponent(database)}`;
  // POSTGRES_* are kept (the compose defaults above are derived from them), but the proxy
  // pair they pair with is gone, so the proxy branch can no longer trigger.
}

if (flags.has("--smoke")) {
  env.SMOKE_BASE_URL = apiUrl;
  env.SMOKE_TENANT_SLUG = "test";
  env.SMOKE_WAIT_RETRIES = "30";
}

if (flags.has("--db-specs")) {
  env.RUN_DB_SPECS = "local";
}

if (flags.has("--smtp-specs")) {
  env.RUN_SMTP_SPECS = "local";
  env.SMTP_TEST_HOST ||= "127.0.0.1";
  env.SMTP_TEST_PORT ||= process.env.RF_SMTP_PORT || "1025";
  // The credential compose gives mailpit (MP_SMTP_AUTH) and the api service (SMTP_USER/PASS) —
  // a local throwaway, never a real mailbox.
  env.SMTP_TEST_USER ||= "local@routeflow.info";
  env.SMTP_TEST_PASS ||= "local-mailpit-secret";
  env.MAILPIT_API_URL ||= `http://127.0.0.1:${process.env.RF_MAILPIT_UI_PORT || "8025"}`;
  env.NODE_EXTRA_CA_CERTS = path.join(REPO_ROOT, "docker", "mailpit-tls", "cert.pem");
}

if (flags.has("--e2e")) {
  // Same POSTGRES_USER/PASSWORD/DB defaults as --db, kept independent so a caller can pass
  // --e2e without --db (E2E_SEED_DATABASE_URL is a distinct var name from DATABASE_URL — see
  // apps/web/e2e/setup/global.setup.ts).
  const user = process.env.POSTGRES_USER || "user";
  const password = process.env.POSTGRES_PASSWORD || "pass";
  const database = process.env.POSTGRES_DB || "routeflow_dev";
  env.PLAYWRIGHT_BASE_URL = webUrl;
  env.SMOKE_BASE_URL = apiUrl;
  env.PLAYWRIGHT_TENANT_SLUG = "e2e-routeflow";
  // The e2e mail helpers read MAILPIT_URL (default :8025, the main copy's).
  if (process.env.RF_MAILPIT_UI_PORT)
    env.MAILPIT_URL ||= `http://localhost:${process.env.RF_MAILPIT_UI_PORT}`;
  env.E2E_SEED_DATABASE_URL = `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@localhost:${pgPort}/${encodeURIComponent(database)}`;
  // playwright.config.ts hardcodes `outputFile: "../../.campaign/runs/web-e2e.json"` (matches
  // master — never read PLAYWRIGHT_JSON_OUTPUT_NAME, that var only feeds the OUTPUT_DIR/
  // OUTPUT_NAME fallback path for a reporter's output *directory*, not its file). The var that
  // actually redirects the JSON reporter's file is PLAYWRIGHT_JSON_OUTPUT_FILE, and
  // resolveOutputFile() in node_modules/playwright/lib/runner/index.js checks it BEFORE the
  // config's `outputFile` (line 1520 `resolveFromEnv('PLAYWRIGHT_JSON_OUTPUT_FILE')` runs first;
  // line 1521 only falls back to `options.outputFile` when that env var is unset) — so setting
  // it here does override the config without touching master's hardcoded value. resolveFromEnv
  // resolves relative to process.cwd() (line 1515), not the config file's directory, so this is
  // an ABSOLUTE path computed from REPO_ROOT above rather than a "../../"-relative one.
  env.PLAYWRIGHT_JSON_OUTPUT_FILE = path.join(REPO_ROOT, ".campaign", "runs", "web-e2e-local.json");
  delete env.CI;
  // D-03 (#1803): the local-only throwaway super-admin minted by `npm run local:sa` (scripts/local-super-admin.mjs)
  // lives in a gitignored, owner-only file and WINS over an exported PLAYWRIGHT_SA_* (with a loud warning when it
  // overrides one). See scripts/lib/local-sa-env.mjs.
  loadLocalSaEnv(env, path.join(REPO_ROOT, "local-assets", "local-sa.env"));
}

const exec = (cmd, args) => {
  const r = spawnSync(cmd, args, { cwd: REPO_ROOT, encoding: "utf8" });
  return { status: r.error ? null : r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
};

if (flags.has("--build-sha")) {
  const stamp = buildStamp(exec);
  env.ROUTEFLOW_BUILD_SHA = stamp.sha;
  env.ROUTEFLOW_BUILD_DIRTY = stamp.dirty;
  console.log(`local-env: stamping images with ${stamp.sha} (dirty: ${stamp.dirty})`);
}

if (flags.has("--proof-stack")) {
  const result = checkProofStack({
    required: requiredCommit(process.env, exec),
    images: STACK_IMAGES.map((image) => readImage(image, exec)),
    ancestor: (a, b) => isAncestor(a, b, exec),
  });
  console.log(stampLine(result));
  for (const w of result.warnings) console.warn(`proof-stack: WARNING ${w}`);
  try {
    const log =
      process.env.PROOF_STACK_LOG || path.join(REPO_ROOT, "local-assets", "proof-stack.jsonl");
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fs.appendFileSync(log, `${JSON.stringify({ ...result.record, command })}\n`);
  } catch (err) {
    console.warn(`proof-stack: could not record the stamp (${err.message})`);
  }
  if (!result.ok) {
    for (const f of result.failures) console.error(`proof-stack: ${f}`);
    console.error("proof-stack: refusing to run the lane against a stale stack");
    process.exit(1);
  }
}

// Docker image builds (--build-sha) and the Playwright lane (--e2e) are the heavy modes: they take
// the machine-wide heavy-job slot (scripts/lib/heavy-slot.mjs) so they never run beside a verify or
// another build on a shared host. The light modes (--db, --smoke, --proof-stack alone, --smtp-specs,
// --db-specs) run immediately. The wrapped command is an AWAITED async spawn (spawnSync would block
// the event loop, and with it the slot heartbeat); env, exit status and signal behaviour are the
// same as before: a spawn error exits 1, a signal-killed child (status null) exits 1.
async function runWrapped(ctx) {
  if (ctx?.token) env.RF_HEAVY_SLOT_TOKEN = ctx.token;
  const res = await spawnAsync(command, [], { shell: true, stdio: "inherit", env });
  if (res.error) {
    console.error(`local-env: ${res.error.message}`);
    return 1;
  }
  return res.status ?? 1;
}

// Label the hold by MODE so a waiting lane can tell what is ahead of it (not "local:docker").
const heavyLabel = flags.has("--build-sha")
  ? flags.has("--e2e")
    ? "local:build+e2e"
    : "local:build"
  : "local:e2e";

let code;
try {
  code =
    flags.has("--build-sha") || flags.has("--e2e")
      ? await withHeavySlot({ label: heavyLabel }, runWrapped)
      : await runWrapped();
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  code = e instanceof HeavySlotTimeout ? TIMEOUT_EXIT_CODE : 1;
}
process.exit(code);
