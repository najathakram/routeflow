import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

/**
 * DEPLOY_GATED_FOLDERS (apps/api/scripts/lib/deploy-gated-folders.mjs, enforced by prod-migrate.mjs).
 *
 * `prisma migrate deploy` applies every pending folder, so a data folder that is the first USE of a new enum value
 * (W-1496 T3a-2, COUNTER) would ride along with the folder that ADDS it, before the deploy that knows the value is
 * serving: P2023 at login. The guard refuses that run before anything is applied.
 *
 * The lib is ESM and this suite runs under ts-jest's CommonJS transform, so each case runs in a `node
 * --input-type=module` child that imports the real module, evaluates one case, and exits the way prod-migrate.mjs
 * does: GATED_REFUSAL_EXIT on a refusal, 0 otherwise. No database, git or gh is touched.
 */
const API_DIR = path.resolve(__dirname, "../..");
const LIB_HREF = pathToFileURL(path.resolve(API_DIR, "scripts/lib/deploy-gated-folders.mjs")).href;
const PROD_MIGRATE = path.resolve(API_DIR, "scripts/prod-migrate.mjs");
// NODE_OPTIONS splits on spaces and backslashes are escapes there, so the --require path uses forward slashes.
const FAKE_GATE_DB_PRELOAD = path
  .resolve(__dirname, "testing/fake-gate-db.cjs")
  .replace(/\\/g, "/");

const ADD = "20261201000100_staff_roles_surface_layouts";
const USE = "20261206000300_counter_group_stamp";
const OLD = "20261129000400_invoice_line_grouping";

const SHIM = `
import * as lib from "${LIB_HREF}";
const c = JSON.parse(process.env.GATED_CASE);
const calls = { master: 0, deploys: 0 };
const v = lib.checkGatedFolders({
  localFolders: c.local,
  applied: new Set(c.applied),
  release: lib.parseReleaseGated(c.argv),
  onOriginMaster: () => (calls.master++, c.onMaster),
  deploysSucceeded: () => (calls.deploys++, { ok: c.deploysOk, detail: c.deploysOk ? "api=success" : "combined state pending" }),
});
console.log(JSON.stringify({ ...v, calls }));
process.exit(v.ok ? 0 : lib.GATED_REFUSAL_EXIT);
`;

interface Case {
  local: string[];
  applied: string[];
  argv: string[];
  onMaster: boolean;
  deploysOk: boolean;
}
const merged: Case = {
  local: [OLD, ADD, USE],
  applied: [OLD, ADD],
  argv: [`--release-gated=${USE}`],
  onMaster: true,
  deploysOk: true,
};

function run(c: Case) {
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", SHIM], {
    encoding: "utf8",
    env: { ...process.env, GATED_CASE: JSON.stringify(c) },
    timeout: 30_000,
  });
  expect(res.stderr).not.toMatch(/Cannot find module|SyntaxError/);
  const out = JSON.parse(res.stdout.trim().split("\n").pop()!) as {
    ok: boolean;
    errors: string[];
    gatedPending: string[];
    calls: { master: number; deploys: number };
  };
  return { status: res.status, ...out };
}

describe("DEPLOY_GATED_FOLDERS: refusals exit non-zero before anything is applied", () => {
  it("refuses when folder 1 was skipped (merged master, both folders pending)", () => {
    const r = run({ ...merged, applied: [OLD] });
    expect(r.status).toBe(4);
    expect(r.errors.join("\n")).toContain(`its prerequisite ${ADD} is not recorded as applied`);
  });

  it("refuses when the deploys on HEAD are not all SUCCESS", () => {
    const r = run({ ...merged, deploysOk: false });
    expect(r.status).toBe(4);
    expect(r.errors.join("\n")).toMatch(
      /every status on HEAD to be success: combined state pending/,
    );
  });

  it("refuses a pending gated folder the run does not name", () => {
    const r = run({ ...merged, argv: [] });
    expect(r.status).toBe(4);
    expect(r.errors.join("\n")).toContain(`Re-run with --release-gated=${USE}`);
    // no release attempted, so git and gh are never consulted
    expect(r.calls).toEqual({ master: 0, deploys: 0 });
  });

  it("refuses a release from a tree that is not origin/master, without asking gh", () => {
    const r = run({ ...merged, onMaster: false });
    expect(r.status).toBe(4);
    expect(r.errors.join("\n")).toContain("needs HEAD = origin/master");
    expect(r.calls.deploys).toBe(0);
  });

  it("refuses a --release-gated that names a folder that is not gated, or not pending", () => {
    expect(
      run({ ...merged, argv: [`--release-gated=${USE}`, "--release-gated=2026_typo"] }).status,
    ).toBe(4);
    const notPending = run({ ...merged, applied: [OLD, ADD, USE] });
    expect(notPending.status).toBe(4);
    expect(notPending.errors.join("\n")).toContain("not pending in this tree");
  });
});

describe("DEPLOY_GATED_FOLDERS: runs that pass", () => {
  it("releases the folder when folder 1 is applied, the run names it, HEAD is origin/master and deploys succeeded", () => {
    const r = run(merged);
    expect(r.status).toBe(0);
    expect(r.gatedPending).toEqual([USE]);
    expect(r.calls).toEqual({ master: 1, deploys: 1 });
  });

  it("does not gate the T3a-1 head (folder 2 absent): folder 1 applies alone", () => {
    const r = run({ ...merged, local: [OLD, ADD], applied: [OLD], argv: [] });
    expect(r.status).toBe(0);
    expect(r.gatedPending).toEqual([]);
    expect(r.calls).toEqual({ master: 0, deploys: 0 });
  });

  it("does not gate a run once the gated folder is applied", () => {
    const r = run({ ...merged, applied: [OLD, ADD, USE], argv: [] });
    expect(r.status).toBe(0);
  });

  it("parses --release-gated as =value, a separate value, and a comma list", () => {
    const r = run({ ...merged, argv: ["--release-gated", USE] });
    expect(r.status).toBe(0);
    expect(run({ ...merged, argv: [`--release-gated=${USE},`] }).status).toBe(0);
  });
});

/**
 * enforceDeployGate (the whole gate step prod-migrate.mjs runs) with every input injected. `exit` is recorded instead of
 * exiting, so the case can also prove a refusal never RETURNS: after exit(GATED_REFUSAL_EXIT) the gate throws, so even a
 * build whose exit did not stop the process could not reach `migrate deploy`.
 */
const GATE_SHIM = `
import * as lib from "${LIB_HREF}";
const c = JSON.parse(process.env.GATED_CASE);
const calls = { read: 0, master: 0, deploys: 0, exits: [] };
const quiet = { log: () => {}, error: () => {} };
let outcome;
try {
  const v = await lib.enforceDeployGate({
    localFolders: c.local,
    argv: c.argv,
    readApplied: async () => {
      calls.read++;
      if (c.readError) throw Object.assign(new Error("read failed"), { code: c.readError });
      return new Set(c.applied);
    },
    // The real fetch-then-compare helper, over a fake git: a failed fetch, or HEAD vs origin/master.
    onOriginMaster: () => {
      calls.master++;
      return lib.originMasterCheck((args) =>
        args[0] === "fetch"
          ? { status: c.fetchFails ? 128 : 0, stdout: "" }
          : { status: 0, stdout: args[1] === "HEAD" ? "aaa\\n" : c.onMaster ? "aaa\\n" : "bbb\\n" },
      );
    },
    deploysSucceeded: () => (calls.deploys++, { ok: c.deploysOk, detail: "x" }),
    log: quiet,
    exit: (code) => calls.exits.push(code),
  });
  outcome = { returned: true, ok: v.ok, gatedPending: v.gatedPending };
} catch (e) {
  outcome = { returned: false, message: String(e && e.message) };
}
console.log(JSON.stringify({ ...outcome, calls }));
`;

function gate(c: Case & { readError?: string; fetchFails?: boolean }) {
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", GATE_SHIM], {
    encoding: "utf8",
    env: { ...process.env, GATED_CASE: JSON.stringify(c) },
    timeout: 30_000,
  });
  expect(res.stderr).not.toMatch(/Cannot find module|SyntaxError|is not a function/);
  return JSON.parse(res.stdout.trim().split("\n").pop()!) as {
    returned: boolean;
    ok?: boolean;
    gatedPending?: string[];
    message?: string;
    calls: { read: number; master: number; deploys: number; exits: number[] };
  };
}

describe("enforceDeployGate: a refusal exits GATED_REFUSAL_EXIT and never returns", () => {
  it("a refused verdict (folder 1 skipped) exits 4 and throws", () => {
    const r = gate({ ...merged, applied: [OLD] });
    expect(r.calls.exits).toEqual([4]);
    expect(r.returned).toBe(false);
  });

  it("an unreadable _prisma_migrations exits GATED_DB_UNREADABLE_EXIT (5) and throws; a missing table reads as a fresh database", () => {
    const r = gate({ ...merged, readError: "ECONNREFUSED" });
    expect(r.calls.exits).toEqual([5]);
    expect(r.returned).toBe(false);
    expect(r.message).toContain("could not read _prisma_migrations (ECONNREFUSED)");
    const fresh = gate({ ...merged, applied: [], readError: "42P01", argv: [] });
    expect(fresh.calls.exits).toEqual([4]); // fresh: folder 1 not applied, folder 2 not named
    expect(fresh.returned).toBe(false);
  });

  it("an unknown --release-gated is refused even with no gated folder in the tree, before the database is read", () => {
    const r = gate({ ...merged, local: [OLD, ADD], argv: ["--release-gated=2026_typo"] });
    expect(r.calls.exits).toEqual([4]);
    expect(r.returned).toBe(false);
    expect(r.calls.read).toBe(0);
  });

  it("a --release-gated for a gated folder absent from this tree is refused before the database is read", () => {
    const r = gate({ ...merged, local: [OLD, ADD], argv: [`--release-gated=${USE}`] });
    expect(r.calls.exits).toEqual([4]);
    expect(r.calls.read).toBe(0);
  });

  it("skips entirely (no read, no exit) with no gated folder in the tree and no --release-gated", () => {
    const r = gate({ ...merged, local: [OLD, ADD], argv: [] });
    expect(r).toMatchObject({ returned: true, ok: true, gatedPending: [] });
    expect(r.calls).toEqual({ read: 0, master: 0, deploys: 0, exits: [] });
  });

  it("a failed `git fetch origin master` exits GATED_FETCH_FAILED_EXIT (6), never compares a stale origin/master, never asks gh", () => {
    const r = gate({ ...merged, fetchFails: true });
    expect(r.calls.exits).toEqual([6]);
    expect(r.returned).toBe(false);
    expect(r.message).toContain("git fetch origin master failed");
    expect(r.calls.deploys).toBe(0);
  });

  it("the exit codes are deliberate and distinct from prod-migrate's own (1) and the drift check's (0-2)", () => {
    const res = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import * as l from "${LIB_HREF}"; console.log(JSON.stringify([l.GATED_REFUSAL_EXIT, l.GATED_DB_UNREADABLE_EXIT, l.GATED_FETCH_FAILED_EXIT]));`,
      ],
      { encoding: "utf8", timeout: 30_000 },
    );
    expect(JSON.parse(res.stdout)).toEqual([4, 5, 6]);
  });

  it("returns the release when every condition holds", () => {
    const r = gate(merged);
    expect(r).toMatchObject({ returned: true, ok: true, gatedPending: [USE] });
    expect(r.calls.exits).toEqual([]);
  });
});

describe("commitStatusVerdict: the api deploy must be among the successes", () => {
  const verdict = (body: unknown) => {
    const res = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { commitStatusVerdict } from "${LIB_HREF}"; console.log(JSON.stringify(commitStatusVerdict(JSON.parse(process.env.BODY), "abc")));`,
      ],
      { encoding: "utf8", env: { ...process.env, BODY: JSON.stringify(body) }, timeout: 30_000 },
    );
    expect(res.stderr).not.toMatch(/SyntaxError|is not a function|does not provide an export/);
    return JSON.parse(res.stdout) as { ok: boolean; detail: string };
  };
  const st = (context: string, state = "success") => ({ context, state });
  const all = [
    st("routeflow - routeflow"),
    st("routeflow - @routeflow/web"),
    st("routeflow - @routeflow/mobile"),
    st("routeflow - @routeflow/api"),
  ];

  it("passes when the combined state is success and the api context is one of them", () => {
    expect(verdict({ state: "success", total_count: 4, statuses: all }).ok).toBe(true);
  });

  it("refuses a combined success that has no api context (it never posted)", () => {
    const noApi = all.filter((s) => !s.context.endsWith("@routeflow/api"));
    const v = verdict({ state: "success", total_count: 3, statuses: noApi });
    expect(v.ok).toBe(false);
    expect(v.detail).toContain("routeflow - @routeflow/api");
  });

  it("refuses a pending api, a non-success combined state, and an empty list", () => {
    const pendingApi = [...all.slice(0, 3), st("routeflow - @routeflow/api", "pending")];
    expect(verdict({ state: "pending", total_count: 4, statuses: pendingApi }).ok).toBe(false);
    expect(verdict({ state: "failure", total_count: 4, statuses: all }).ok).toBe(false);
    expect(verdict({ state: "success", total_count: 0, statuses: [] }).ok).toBe(false);
  });
});

describe("prod-migrate.mjs enforces the guard", () => {
  const src = readFileSync(PROD_MIGRATE, "utf8");

  it("runs the one gate step before any prisma command, and holds no gate logic of its own", () => {
    const gateCall = src.indexOf("await enforceDeployGate({");
    expect(gateCall).toBeGreaterThan(0);
    expect(src.match(/enforceDeployGate\(/g)).toHaveLength(1);
    const firstPrisma = src.search(/run\("npx prisma /);
    expect(firstPrisma).toBeGreaterThan(gateCall);
    expect(src).not.toMatch(
      /checkGatedFolders\(|GATED_REFUSAL_EXIT|statuses\.?\s*\?\?|total_count/,
    );
  });

  describe("end to end: a refused run exits with its code and never reaches prisma", () => {
    let dir: string;
    let fakePrisma: string;
    // No hook in the script (B1553 ruling, Amendment 1): the jest-only preload testing/fake-gate-db.cjs lists the real
    // gated folder USE in this tree's migrations folder (so a run with a gated folder present is proven before USE is in
    // master) and stands in for `pg` without opening a socket. Every stand-in writes a FAKE_GATE_DB marker to stderr.
    const fakeGate = (db: "applied" | "down") => ({
      NODE_OPTIONS: `--require ${FAKE_GATE_DB_PRELOAD}`,
      FAKE_GATE_DB: db,
      FAKE_GATE_DIR: path.resolve(API_DIR, "prisma/migrations"),
      FAKE_GATE_FOLDER: USE,
    });

    beforeAll(() => {
      dir = mkdtempSync(path.join(os.tmpdir(), "gated-e2e-"));
      // Any `npx` call (migrate status / deploy) announces itself; neither spelling touches a database.
      writeFileSync(path.join(dir, "npx"), "#!/bin/sh\necho STUB_NPX_RAN\nexit 0\n", {
        mode: 0o755,
      });
      writeFileSync(path.join(dir, "npx.cmd"), "@echo STUB_NPX_RAN\r\n@exit /b 0\r\n");
      // The post-deploy drift child (schema-drift.mjs honours SCHEMA_DRIFT_PRISMA_CLI under jest): no drift.
      fakePrisma = path.join(dir, "fake-prisma.mjs");
      writeFileSync(fakePrisma, "process.exit(0);\n");
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    const prodMigrate = (args: string[], extra: Record<string, string | undefined> = {}) => {
      const env: NodeJS.ProcessEnv = { ...process.env };
      delete env.DATABASE_URL;
      delete env.NODE_OPTIONS;
      for (const k of Object.keys(env))
        if (k.startsWith("RAILWAY_") || k.startsWith("POSTGRES_")) delete env[k];
      Object.assign(env, {
        POSTGRES_USER: "u",
        POSTGRES_PASSWORD: "p",
        POSTGRES_DB: "d",
        RAILWAY_TCP_PROXY_DOMAIN: "127.0.0.1",
        RAILWAY_TCP_PROXY_PORT: "1",
        SCHEMA_DRIFT_PRISMA_CLI: fakePrisma,
      });
      for (const [k, v] of Object.entries(extra)) {
        if (v === undefined) delete env[k];
        else env[k] = v;
      }
      const pathKey = Object.keys(env).find((k) => /^path$/i.test(k)) ?? "PATH";
      env[pathKey] = `${dir}${path.delimiter}${env[pathKey] ?? ""}`;
      return spawnSync(process.execPath, [PROD_MIGRATE, ...args], {
        cwd: API_DIR,
        encoding: "utf8",
        env,
        timeout: 90_000,
      });
    };
    const reachedPrisma = (res: { stdout: string }) =>
      res.stdout.includes("STUB_NPX_RAN") || res.stdout.includes("=== prisma migrate status ===");

    it("a gated folder present and _prisma_migrations unreachable: exit 5, no prisma command", () => {
      const res = prodMigrate([], fakeGate("down"));
      expect(res.signal).toBeNull();
      expect(res.stderr).toContain(`FAKE_GATE_DB: listing ${USE}`);
      expect(res.stderr).toContain("FAKE_GATE_DB: refusing the connection (no socket opened)");
      expect(res.stderr).toContain("could not read _prisma_migrations");
      expect(reachedPrisma(res)).toBe(false);
      expect(res.status).toBe(5);
    });

    it("a gated folder present with its read stubbed as applied: the gate passes and the run goes on", () => {
      const res = prodMigrate([], fakeGate("applied"));
      expect(res.signal).toBeNull();
      expect(res.stderr).toContain(`FAKE_GATE_DB: listing ${USE}`);
      expect(res.stderr).toContain(
        "FAKE_GATE_DB: every listed folder reported applied (no socket opened)",
      );
      expect(res.stdout).toContain("no gated folder pending");
      expect(res.stdout).toContain("STUB_NPX_RAN");
      expect(res.status).not.toBe(4);
      expect(res.status).not.toBe(5);
    });

    it("the preload refuses to load outside a jest worker (JEST_WORKER_ID unset): the run never starts", () => {
      const res = prodMigrate([], { ...fakeGate("applied"), JEST_WORKER_ID: undefined });
      expect(res.signal).toBeNull();
      expect(res.stderr).toContain(
        "fake-gate-db.cjs is a jest-only fixture: JEST_WORKER_ID is unset",
      );
      expect(res.stderr).not.toContain("FAKE_GATE_DB:");
      expect(res.stdout).not.toContain("Target host");
      expect(reachedPrisma(res)).toBe(false);
      expect(res.status).not.toBe(0);
    });

    it("--release-gated=<unknown> from this tree: exit 4, no migrate status, no deploy", () => {
      const res = prodMigrate(["--release-gated=2026_typo"]);
      expect(res.stderr).not.toContain("Cannot find module");
      expect(res.stderr).toContain("REFUSED (DEPLOY_GATED_FOLDERS)");
      expect(res.stderr).toContain("--release-gated=2026_typo: not a gated folder");
      expect(res.stdout).not.toContain("STUB_NPX_RAN");
      expect(res.stdout).not.toContain("=== prisma migrate status ===");
      expect(res.stdout).not.toContain("=== prisma migrate deploy ===");
      expect(res.status).toBe(4);
    });
  });

  it("every manifest prerequisite sorts before its gated folder", () => {
    const res = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { DEPLOY_GATED_FOLDERS as m } from "${LIB_HREF}"; console.log(JSON.stringify(m));`,
      ],
      { encoding: "utf8", timeout: 30_000 },
    );
    const manifest = JSON.parse(res.stdout) as Record<string, { requires: string }>;
    expect(Object.keys(manifest)).toContain(USE);
    for (const [folder, { requires }] of Object.entries(manifest))
      expect(requires < folder).toBe(true);
  });
});
