/**
 * W-1505 PR1: the data-integrity report is a step of `local:validate`, pinned to the `test` tenant.
 * Pure structural pins (no database): the wiring in package.json, the test-tenant refusal of the
 * report itself, and the new named check rows.
 */
import { spawnSync } from "child_process";
import { readFileSync } from "fs";
import path from "path";

const REPO_ROOT = path.resolve(__dirname, "../../../..");
const SCRIPT = path.join(REPO_ROOT, "scripts", "data-integrity-report.mjs");
const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
  scripts: Record<string, string>;
};
const source = readFileSync(SCRIPT, "utf8");

describe("W-1505 PR1: integrity report in local:validate", () => {
  it("local:integrity runs the report read-only against the test tenant, asserting it", () => {
    const cmd = pkg.scripts["local:integrity"];
    expect(cmd).toBeDefined();
    expect(cmd).toContain("scripts/data-integrity-report.mjs");
    expect(cmd).toContain("--tenant test");
    expect(cmd).toContain("--assert-test-tenant");
    expect(cmd).toContain("--db");
  });

  it("local:validate runs local:integrity", () => {
    expect(pkg.scripts["local:validate"]).toContain("npm run local:integrity");
  });

  it("--assert-test-tenant refuses a non-test tenant before any connection (exit 2)", () => {
    const res = spawnSync(
      process.execPath,
      [SCRIPT, "--tenant", "acme-live", "--assert-test-tenant"],
      {
        encoding: "utf8",
        env: { ...process.env, DATABASE_URL: "postgresql://nobody@127.0.0.1:1/none" },
        timeout: 30_000,
      },
    );
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("Test-tenant policy violation");
  });

  it("--assert-test-tenant without --tenant refuses (an all-tenant run is not a gate)", () => {
    const res = spawnSync(process.execPath, [SCRIPT, "--assert-test-tenant"], {
      encoding: "utf8",
      env: { ...process.env, DATABASE_URL: "postgresql://nobody@127.0.0.1:1/none" },
      timeout: 30_000,
    });
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("--assert-test-tenant requires --tenant");
  });

  it.each([
    "invoice-partial-status-drift",
    "payment-group-mixed-tenant",
    "buyer-request-group-overapplied",
  ])("the report carries the named check row %s", (name) => {
    expect(source).toContain(`name: "${name}"`);
  });
});
