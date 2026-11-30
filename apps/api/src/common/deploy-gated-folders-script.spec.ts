import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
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

const ADD = "20261201000100_staff_roles_surface_layouts";
const USE = "20261201000900_counter_group_stamp";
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

describe("prod-migrate.mjs enforces the guard", () => {
  const src = readFileSync(PROD_MIGRATE, "utf8");

  it("checks gated folders and exits GATED_REFUSAL_EXIT before migrate status and migrate deploy", () => {
    const check = src.indexOf("checkGatedFolders({");
    const exit = src.indexOf("process.exit(GATED_REFUSAL_EXIT)");
    expect(check).toBeGreaterThan(0);
    expect(exit).toBeGreaterThan(check);
    expect(src.indexOf('run("npx prisma migrate status")')).toBeGreaterThan(exit);
    expect(src.indexOf('run("npx prisma migrate deploy")')).toBeGreaterThan(exit);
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
