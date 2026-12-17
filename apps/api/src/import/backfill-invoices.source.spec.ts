/**
 * W-2269 (B273): backfill-invoices.js must be test-tenant-only, read DATABASE_URL from the
 * environment, and write tenantId on every invoice it creates.
 */
import { readFileSync } from "fs";
import path from "path";

const src = readFileSync(path.join(__dirname, "../../scripts/backfill-invoices.js"), "utf8");

describe("backfill-invoices.js (B273)", () => {
  it("embeds no connection string and reads DATABASE_URL", () => {
    expect(src).not.toMatch(/postgres(ql)?:\/\//);
    expect(src).toContain("process.env.DATABASE_URL");
  });

  it("asserts a test tenant before any write", () => {
    const assertAt = src.indexOf("assertTestTenant(slug");
    expect(assertAt).toBeGreaterThan(-1);
    expect(assertAt).toBeLessThan(src.indexOf("invoice.create"));
  });

  it("scopes the number generator and the created invoice to the tenant", () => {
    expect(src).toMatch(/invoice\.findMany\(\{\s*where: \{ tenantId,/);
    expect(src).toMatch(/invoice\.create\(\{\s*data: \{\s*tenantId,/);
  });
});
