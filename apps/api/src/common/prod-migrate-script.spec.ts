import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// R4 — apps/api/scripts/prod-migrate.mjs contract.
//
// prod-migrate WRITES schema, so it must fail closed when the Railway proxy vars are
// incomplete: the shared helper's DATABASE_URL fallback is correct for schema-drift.mjs
// but must never let `prisma migrate deploy` run against whatever DATABASE_URL happens to
// be exported. These cases drive the real script via spawnSync and assert its observable
// process contract (exit status, stdout/stderr) — no database is touched.

const API_DIR = path.resolve(__dirname, "../..");
const SCRIPT = path.resolve(API_DIR, "scripts/prod-migrate.mjs");
// NODE_OPTIONS splits on spaces and backslashes are escapes there, so the --require path uses forward slashes.
const FAKE_GATE_DB_PRELOAD = path
  .resolve(__dirname, "testing/fake-gate-db.cjs")
  .replace(/\\/g, "/");

const PROXY_VARS = [
  "POSTGRES_USER",
  "POSTGRES_PASSWORD",
  "POSTGRES_DB",
  "RAILWAY_TCP_PROXY_DOMAIN",
  "RAILWAY_TCP_PROXY_PORT",
];

function scrubbedEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.DATABASE_URL;
  for (const key of Object.keys(env)) {
    if (key.startsWith("RAILWAY_") || key.startsWith("POSTGRES_")) {
      delete env[key];
    }
  }
  return { ...env, ...extra };
}

// Windows env vars are case-insensitive, so a copied env may carry `Path` rather than
// `PATH`; adding a second spelling would be ambiguous. Mutate whichever key is present.
function prependToPath(env: NodeJS.ProcessEnv, dir: string): void {
  const key = Object.keys(env).find((k) => /^path$/i.test(k)) ?? "PATH";
  env[key] = `${dir}${path.delimiter}${env[key] ?? ""}`;
}

function run(env: NodeJS.ProcessEnv, timeout = 30_000) {
  const res = spawnSync(process.execPath, [SCRIPT], {
    cwd: API_DIR,
    encoding: "utf8",
    env,
    timeout,
  });
  // #1646: a timeout-kill leaves status null, which a bare toBe(n) reports as a wrong exit code.
  // Fail here instead, saying the harness (host load) killed the child, not the script.
  if (res.error || res.signal) {
    throw new Error(
      `harness timeout: prod-migrate.mjs was killed after ${timeout} ms ` +
        `(signal ${res.signal}, ${res.error?.message ?? "no error"}); host load, not a script exit code`,
    );
  }
  return res;
}

describe("prod-migrate.mjs contract (R4)", () => {
  it("#1646: a timeout-kill is reported as a harness timeout, not as a null exit status", () => {
    expect(() => run(scrubbedEnv(), 1)).toThrow(/harness timeout/);
  });

  it("refuses to run when every Railway proxy var is missing, even with DATABASE_URL set", () => {
    const res = run(scrubbedEnv({ DATABASE_URL: "postgresql://u:p@127.0.0.1:1/nope" }));

    // Content oracles first: a missing script would also exit 1.
    expect(res.stderr).not.toContain("Cannot find module");
    expect(res.stderr).toContain("Missing env:");
    for (const name of PROXY_VARS) {
      expect(res.stderr).toContain(name);
    }
    // The fallback path must not have been taken: no target announced, no deploy attempted.
    expect(res.stdout).not.toContain("Target host");
    expect(res.stdout).not.toContain("migrate deploy");
    expect(res.status).toBe(1);
  });

  it("refuses to run when a single proxy var is missing, naming it", () => {
    const res = run(
      scrubbedEnv({
        DATABASE_URL: "postgresql://u:p@127.0.0.1:1/nope",
        POSTGRES_USER: "u",
        POSTGRES_PASSWORD: "p",
        RAILWAY_TCP_PROXY_DOMAIN: "127.0.0.1",
        RAILWAY_TCP_PROXY_PORT: "1",
      }),
    );

    expect(res.stderr).toContain("Missing env: POSTGRES_DB");
    expect(res.stdout).not.toContain("migrate deploy");
    expect(res.status).toBe(1);
  });

  describe("with all proxy vars present and prisma stubbed out", () => {
    let dir: string;
    let fakePrisma: string;

    beforeAll(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "prod-migrate-"));
      // `npx prisma migrate …` runs through execSync (a shell), so stub both spellings:
      // POSIX `npx` and Windows `npx.cmd`. Neither touches a database.
      fs.writeFileSync(path.join(dir, "npx"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      fs.writeFileSync(path.join(dir, "npx.cmd"), "@exit /b 0\r\n");
      // The post-deploy drift step spawns scripts/schema-drift.mjs, which honours the same
      // SCHEMA_DRIFT_PRISMA_CLI + JEST_WORKER_ID test hook covered exhaustively in
      // schema-drift-script.spec.ts (T3(d)/T3(h)). Stubbing it here proves prod-migrate.mjs's
      // OWN exit-code mapping (drift's nonzero status is propagated as prod-migrate's own
      // status) without letting real prisma exhaust its connect retries against a dead port
      // (~40s measured locally).
      fakePrisma = path.join(dir, "fake-prisma.mjs");
      fs.writeFileSync(
        fakePrisma,
        [
          "const argv = process.argv.slice(2);",
          "const isStatus = argv.includes('status');",
          "const raw = isStatus ? process.env.FAKE_PRISMA_STATUS_EXIT : process.env.FAKE_PRISMA_DIFF_EXIT;",
          "process.exit(Number(raw || 0));",
          "",
        ].join("\n"),
      );
    });

    afterAll(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    // B1553 (approved test amendment): prod-migrate requires the Railway proxy vars, so its drift child always runs
    // with a RAILWAY_* variable loaded, and the drift stub is ignored there by design: the REAL drift check runs and
    // fails against the dead proxy port. Slower by design (real prisma's connect retries), hence the long timeouts.
    it("prints the redacted resolved target and propagates a failing post-deploy drift check", () => {
      const env = scrubbedEnv({
        POSTGRES_USER: "u",
        POSTGRES_PASSWORD: "p w",
        POSTGRES_DB: "d",
        RAILWAY_TCP_PROXY_DOMAIN: "127.0.0.1",
        RAILWAY_TCP_PROXY_PORT: "1",
        // JEST_WORKER_ID is already inherited via scrubbedEnv (this test runs under jest).
        SCHEMA_DRIFT_PRISMA_CLI: fakePrisma,
        FAKE_PRISMA_STATUS_EXIT: "0",
        FAKE_PRISMA_DIFF_EXIT: "2",
        // W-1555: the deploy-gated step reads _prisma_migrations whenever a gated folder is in the tree (from
        // 20261206000300 on), and 127.0.0.1:1 would refuse it (exit 5). The jest-only preload testing/fake-gate-db.cjs
        // (no hook in the script) lists that gated folder here and stands in for `pg` without a socket, reporting every
        // listed folder applied, so this case runs the gate path today. It removes itself from NODE_OPTIONS, so the
        // drift child below runs unaffected.
        NODE_OPTIONS: `--require ${FAKE_GATE_DB_PRELOAD}`,
        FAKE_GATE_DB: "applied",
        FAKE_GATE_DIR: path.resolve(API_DIR, "prisma/migrations"),
        FAKE_GATE_FOLDER: "20261206000300_counter_group_stamp",
      });
      prependToPath(env, dir);

      const res = run(env, 80_000);
      const combined = res.stdout + res.stderr;

      // The target line names the database actually resolved, password redacted.
      expect(res.stdout).toContain("Target host:");
      expect(res.stdout).toContain("***");
      expect(res.stdout).toContain("127.0.0.1:1");
      expect(combined).not.toContain("p w");
      expect(combined).not.toContain("p%20w");

      // The drift step runs after deploy with the stub IGNORED (a Railway environment is loaded), so the real drift
      // check runs, cannot reach the dead port, and its non-zero status is propagated as prod-migrate's own.
      expect(res.stdout).toContain("post-deploy schema drift check");
      expect(res.stderr).toContain(
        "SCHEMA_DRIFT_PRISMA_CLI is ignored: a Railway environment is loaded; the real drift check runs",
      );
      // The gate read came from the stand-in, never a real database.
      expect(res.stderr).toContain(
        "FAKE_GATE_DB: every listed folder reported applied (no socket opened)",
      );
      expect(res.stdout).toContain("no gated folder pending");
      expect(res.stderr).toContain("post-deploy drift check FAILED");
      expect(res.stdout).not.toContain("✅ Migration applied.");
      // A spawnSync timeout-kill (Node's own {timeout} option firing) also leaves res.status
      // null, indistinguishable from a real wrong value by the bare toBe(2) below. Assert
      // res.signal first so a timeout-kill fails here with a clear, distinguishable message
      // instead of the misleading "Expected 2, Received null".
      //
      // FIX3 note: the brief also called for applying this same res.signal-then-status
      // precondition to "RT3's new case" (REG-B418, a timeout-kill fixture spawned with the
      // same {timeout: 30_000} shape as run()) and reporting which outcome resulted. RT3 never
      // landed -- it was blocked upstream, during this same run, by an unrelated untracked-file
      // guard failure in the test-author step (not a defect in this spec or in prod-migrate.mjs
      // itself). No REG-B418 case exists in this file to apply the precondition to, so there is
      // no second outcome to report -- this is the only assertion FIX3 has scope to change until
      // RT3 is unblocked and lands.
      expect(res.signal).toBeNull();
      expect(res.status).not.toBeNull();
      expect(res.status).not.toBe(0);
    }, 90_000);

    it("uses the real prisma CLI for the drift check when SCHEMA_DRIFT_PRISMA_CLI is unset", () => {
      // The real path is proven the same way schema-drift-script.spec.ts's T3(h) does: spawn
      // the exact script prod-migrate.mjs's drift step invokes, with --dry-run so it never
      // touches a database or connects anywhere, and assert the printed argv names the real
      // resolved prisma CLI module rather than any stand-in.
      const driftScript = path.resolve(API_DIR, "scripts/schema-drift.mjs");
      const realPrisma = require.resolve("prisma/build/index.js", { paths: [API_DIR] });
      const env = scrubbedEnv({ DATABASE_URL: "postgresql://u:p@127.0.0.1:5432/db" });
      delete env.SCHEMA_DRIFT_PRISMA_CLI;

      const res = spawnSync(process.execPath, [driftScript, "--dry-run"], {
        cwd: API_DIR,
        encoding: "utf8",
        env,
      });

      expect(res.stdout).toContain(realPrisma);
      expect(res.stdout).not.toContain(fakePrisma);
      expect(res.status).toBe(0);
    });
  });
});
