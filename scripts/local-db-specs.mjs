#!/usr/bin/env node
// `npm run local:test:db` (#2183): the DB-backed spec lane on its OWN fresh database.
//
// WHY: the lane used to run against the shared compose database (`routeflow_dev`), the same one
// the compose api container serves, with its crons running. F2's only recorded
// order-number.db.spec red was a Prisma "Unable to start a transaction in the given time" on that
// shared database while the live api was attached; it never reproduced on an isolated database.
// A spec lane must not share its database with anything, so this script:
//   1. creates a uniquely named database `rf_dbspec_<time>_<pid>` on the local compose Postgres,
//   2. applies every migration to it (`prisma migrate deploy`, the same path prod uses),
//   3. runs the command after `--` with the compose connection pointed at it and RUN_DB_SPECS=local,
//   4. drops it again: on success, on failure, and after Ctrl-C.
// It only ever creates or drops a name matching SPEC_DB_PATTERN, so `routeflow_dev` (or any other
// database) can never be the target of either statement. Arguments are validated before anything
// is created. A crashed run can leave an `rf_dbspec_*` database behind; `--keep` does that on
// purpose (for debugging) and prints the name.
//
// Usage: node scripts/local-db-specs.mjs [--keep] -- "<command string>"
//        node scripts/local-db-specs.mjs [--keep] -- <cmd> <arg>...   (argv, no shell: patterns stay literal)
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  HeavySlotTimeout,
  TIMEOUT_EXIT_CODE,
  spawnAsync,
  withHeavySlot,
} from "./lib/heavy-slot.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const API_DIR = path.join(REPO_ROOT, "apps", "api");
const TAG = "local-db-specs";

/** The only database names this script will ever create or drop. */
export const SPEC_DB_PATTERN = /^rf_dbspec_[a-z0-9]{1,16}_[0-9]{1,10}$/;

/** A fresh, unique spec-database name. */
export function specDbName(now = Date.now(), pid = process.pid) {
  return `rf_dbspec_${now.toString(36)}_${pid}`;
}

/** Throws unless `name` is one of this script's own spec databases. */
export function assertSpecDbName(name) {
  if (typeof name !== "string" || !SPEC_DB_PATTERN.test(name)) {
    throw new Error(
      `refusing database "${name}": this lane only creates and drops its own rf_dbspec_* databases`,
    );
  }
  return name;
}

/**
 * The compose connection (same POSTGRES_USER / POSTGRES_PASSWORD defaults as docker-compose.yml and
 * scripts/local-env.mjs), on loopback port 5432 (RF_PG_PORT, as compose). `database` is the spec database, or the
 * compose maintenance database `postgres` for CREATE/DROP.
 *
 * The host is the literal 127.0.0.1, not the name `localhost`: Prisma's engine resolves the name to
 * ::1 on some machines, where a stale relay can answer (P1001). RF_DBSPEC_HOST overrides it, but
 * only with `localhost` or a 127.x.x.x address, so this DROP-capable lane can never be aimed at a
 * remote database through the environment.
 */
const LOOPBACK_HOST = /^(localhost|127(\.\d{1,3}){3})$/;

export function dbSpecHost(env) {
  const host = env.RF_DBSPEC_HOST;
  if (!host) return "127.0.0.1";
  if (!LOOPBACK_HOST.test(host)) {
    throw new Error(`RF_DBSPEC_HOST must be localhost or a 127.x.x.x address, got "${host}"`);
  }
  return host;
}

export function composeConnection(env, database) {
  return {
    host: dbSpecHost(env),
    port: Number(env.RF_PG_PORT || 5432),
    user: env.POSTGRES_USER || "user",
    password: env.POSTGRES_PASSWORD || "pass",
    database,
  };
}

export function connectionUrl({ host, port, user, password, database }) {
  return `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${encodeURIComponent(database)}`;
}

/** Parses the CLI. Returns { help } or { keep, command }; throws on anything it doesn't know. */
export function parseArgs(argv) {
  if (argv.includes("--help") || argv.includes("-h")) return { help: true };
  const sep = argv.indexOf("--");
  if (sep === -1 || argv.length <= sep + 1) throw new Error('expected `-- "<command string>"`');
  const flags = argv.slice(0, sep);
  const unknown = flags.filter((f) => f !== "--keep");
  if (unknown.length) throw new Error(`unknown flag(s): ${unknown.join(", ")}`);
  const tokens = argv.slice(sep + 1);
  return { keep: flags.includes("--keep"), command: tokens.join(" "), tokens };
}

/**
 * How the command after `--` is spawned (item 726). One token is a command STRING (the
 * `npm run local:test:db` form) and goes through the shell. Two or more tokens are an argv and are
 * spawned WITHOUT a shell (unless the first token is a command string or an npm/npx shim), so a test pattern such as `(a|b)` or `a&b` reaches the child literally
 * instead of being mangled by cmd.exe on Windows.
 */
export function commandSpawn(tokens) {
  const shellForm = () => ({ cmd: tokens.join(" "), args: [], shell: true });
  if (tokens.length === 1) return { cmd: tokens[0], args: [], shell: true };
  // A first token holding whitespace is a command STRING with args appended after it (npm appends
  // `-- <spec>` to a package script), and npm/npx are .cmd shims on Windows that cannot be
  // spawned without a shell: both keep the shell form. Only a real executable (node) is argv.
  if (
    (/\s/.test(tokens[0]) && !path.isAbsolute(tokens[0])) ||
    /^(npm|npx)(\.cmd)?$/i.test(tokens[0])
  )
    return shellForm();
  return { cmd: tokens[0], args: tokens.slice(1), shell: false };
}

/**
 * B1614: the spec run itself (the command after `--`), as a function so a spec can drive it with a
 * fake `spawn` (no database, no jest). `cwd` is where the command runs: this process's own cwd, as
 * before (the child inherits it). Resolves the exit code.
 */
export async function runSpecCommand({ tokens, env, spawn = spawnAsync, cwd = process.cwd() }) {
  const spec = commandSpawn(tokens);
  // run-db-tests.mjs writes what jest collected here; a green run that never wrote it, or that
  // collected 0 tests or 0 suites, ran no DB spec at all and must not read as a pass.
  const reportDir = mkdtempSync(path.join(os.tmpdir(), "rf-db-lane-"));
  const reportPath = path.join(reportDir, "report.json");
  try {
    const run = await spawn(spec.cmd, spec.args, {
      shell: spec.shell,
      stdio: "inherit",
      env: { ...env, RF_DB_LANE_REPORT: reportPath },
      cwd,
    });
    if (run.error) console.error(`${TAG}: ${run.error.message}`);
    const status = run.status ?? 1;
    if (status !== 0) return status;
    let report;
    try {
      report = JSON.parse(readFileSync(reportPath, "utf8"));
    } catch {
      console.error(
        `${TAG}: the command exited 0 but did not run through apps/api/scripts/run-db-tests.mjs ` +
          `(cwd ${cwd}), so no DB spec is known to have run. Run the lane as ` +
          `\`node scripts/local-db-specs.mjs -- node apps/api/scripts/run-db-tests.mjs [paths]\`.`,
      );
      return 1;
    }
    // B1616: `ran` (tests that were not skipped or todo) is absent from an older report.
    if (report.ran !== undefined && !(report.ran > 0)) {
      console.error(
        `${TAG}: run-db-tests.mjs skipped all ${report.tests} collected tests (cwd ${report.cwd}); ` +
          `none ran. A DB run where nothing ran is not a pass.`,
      );
      return 1;
    }
    if (!(report.tests > 0) || !(report.suites > 0)) {
      console.error(
        `${TAG}: run-db-tests.mjs collected ${report.tests} tests in ${report.suites} suites ` +
          `(cwd ${report.cwd}). A DB run with nothing collected is not a pass.`,
      );
      return 1;
    }
    return 0;
  } finally {
    rmSync(reportDir, { recursive: true, force: true });
  }
}

const HELP = `${TAG}.mjs — run the DB spec lane on its own fresh database

Usage: node scripts/local-db-specs.mjs [--keep] -- "<command string>"

Creates rf_dbspec_<time>_<pid> on the local compose Postgres (127.0.0.1:5432 or RF_PG_PORT, POSTGRES_USER /
POSTGRES_PASSWORD as in docker-compose.yml), applies every migration, runs the command with the
compose connection pointed at it and RUN_DB_SPECS=local, then drops it (also on failure or Ctrl-C).
Any RAILWAY_* variable is removed from the command's environment. RF_DBSPEC_HOST overrides the host
(localhost or a 127.x.x.x address only).

  --keep   leave the database in place afterwards and print its name
  --help   print this help and exit 0
`;

async function withAdmin(env, fn) {
  const pg = createRequire(path.join(API_DIR, "package.json"))("pg");
  const client = new pg.Client({ ...composeConnection(env, "postgres"), ssl: false });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`${TAG}: ${e.message} — see --help`);
    return 2;
  }
  if (opts.help) {
    console.log(HELP);
    return 0;
  }

  const name = assertSpecDbName(specDbName());
  try {
    await withAdmin(process.env, (c) => c.query(`CREATE DATABASE "${name}"`));
  } catch (e) {
    console.error(
      `${TAG}: could not create ${name} on ${dbSpecHost(process.env)}:${composeConnection(process.env, name).port}: ${e.message}`,
    );
    console.error(`${TAG}: is the compose Postgres up? (npm run db:up)`);
    return 2;
  }
  console.log(`${TAG}: created ${name}`);

  // Ctrl-C reaches the child too. This handler only records it and lets the awaited child (and the
  // heavy-slot wait, which sees the signal too) wind down; because another listener exists,
  // withHeavySlot leaves the exit decision to us, so the drop below still runs.
  let interrupted = false;
  const onSignal = () => {
    interrupted = true;
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  let status = 1;
  try {
    const env = { ...process.env };
    // As in local-env.mjs --db: a `railway run`-tainted shell must never redirect this at production.
    for (const key of Object.keys(env)) if (key.startsWith("RAILWAY_")) delete env[key];
    env.DATABASE_URL = connectionUrl(composeConnection(process.env, name));
    env.RUN_DB_SPECS = "local";

    // migrate + the spec run are ONE heavy-slot hold (awaited async spawns so the heartbeat runs).
    status = await withHeavySlot({ label: "local:test:db" }, async (ctx) => {
      if (ctx?.token) env.RF_HEAVY_SLOT_TOKEN = ctx.token;
      const migrate = await spawnAsync("npx prisma migrate deploy", [], {
        cwd: API_DIR,
        shell: true,
        stdio: "inherit",
        env,
      });
      if (migrate.status !== 0 || interrupted) {
        console.error(`${TAG}: migrate deploy failed on ${name}; not running the specs`);
        return migrate.status || 1;
      }
      return runSpecCommand({ tokens: opts.tokens, env });
    });
  } catch (e) {
    // The slot wait ran out (or was interrupted): nothing ran. Still drop the database below.
    console.error(e instanceof Error ? e.message : String(e));
    status = e instanceof HeavySlotTimeout ? TIMEOUT_EXIT_CODE : 1;
  } finally {
    if (opts.keep) {
      console.log(`${TAG}: --keep: left ${name} in place`);
    } else {
      try {
        await withAdmin(process.env, (c) =>
          c.query(`DROP DATABASE IF EXISTS "${assertSpecDbName(name)}" WITH (FORCE)`),
        );
        console.log(`${TAG}: dropped ${name}`);
      } catch (e) {
        console.error(`${TAG}: could not drop ${name}: ${e.message} (drop it by hand)`);
        if (status === 0) status = 1;
      }
    }
  }
  return interrupted ? 130 : status;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.error(`${TAG}: ${e.message}`);
      process.exit(1);
    },
  );
}
