/**
 * B1660 PR-3d (R-1617): a new business starts with "Automatically apply credits" ON, an existing one stays OFF.
 *
 * The default lives in code, at tenant creation, through one helper (never the column default: that would also turn on
 * every existing tenant that has no TenantConfig row yet). T10 is the structural pin in the style of no-bare-cron.spec.ts:
 * every production file that creates a tenant must build its config row through `newTenantConfigData`.
 */
import * as fs from "fs";
import * as path from "path";
import { newTenantConfigData, newTenantCostDisplay } from "./new-tenant-config";

const SRC_ROOT = path.resolve(__dirname, "..");

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === "testing" || e.name === "node_modules") continue;
      walk(full, out);
    } else if (e.name.endsWith(".ts") && !e.name.endsWith(".spec.ts")) {
      out.push(full);
    }
  }
  return out;
}

describe("newTenantConfigData (R-1617)", () => {
  it("returns the three fields it was given and turns Automatically apply credits ON", () => {
    expect(
      newTenantConfigData({ tenantId: "t-1", businessName: "Acme", timezone: "America/Chicago" }),
    ).toEqual({
      tenantId: "t-1",
      businessName: "Acme",
      timezone: "America/Chicago",
      creditAutoApplyOnSend: true,
    });
  });
});

describe("T10: every production tenant creation builds its config through newTenantConfigData", () => {
  const creators = walk(SRC_ROOT).filter((f) =>
    /\btenant\.create\(/.test(fs.readFileSync(f, "utf8")),
  );

  it("finds exactly the two production creation sites (and fails on zero)", () => {
    const rel = creators.map((f) => path.relative(SRC_ROOT, f).split(path.sep).join("/")).sort();
    expect(rel).toEqual(["platform-admin/platform-admin.service.ts", "tenants/tenants.service.ts"]);
  });

  it("each of them calls newTenantConfigData(", () => {
    expect(creators.length).toBeGreaterThan(0);
    for (const f of creators) {
      const src = fs.readFileSync(f, "utf8");
      expect(src).toMatch(/newTenantConfigData\(/);
    }
  });

  it("each of them stores the new business's cost choice, in the same transaction (W-3689)", () => {
    expect(creators.length).toBeGreaterThan(0);
    for (const f of creators) {
      expect(fs.readFileSync(f, "utf8")).toMatch(
        /tx\.policyValue\.create\(\{ data: newTenantCostDisplay\(/,
      );
    }
  });

  it("no other production file builds a new-tenant config through the helper (the upsert create branches stay OFF)", () => {
    const users = walk(SRC_ROOT)
      .filter((f) => /newTenantConfigData\(/.test(fs.readFileSync(f, "utf8")))
      .map((f) => path.relative(SRC_ROOT, f).split(path.sep).join("/"))
      .sort();
    expect(users).toEqual([
      "platform-admin/platform-admin.service.ts",
      "tenants/new-tenant-config.ts",
      "tenants/tenants.service.ts",
    ]);
  });
});

describe("newTenantCostDisplay (W-3689)", () => {
  it("a new business starts with costs hidden, stored as its own choice", () => {
    expect(newTenantCostDisplay("t-1")).toMatchObject({
      tenantId: "t-1",
      key: "pricing.costDisplay",
      scopeType: "TENANT",
      value: "hidden",
    });
  });
});
