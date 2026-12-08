import * as fs from "fs";
import * as path from "path";
import { ROW_LOCK_ORDER } from "../common/db-locks";

/** W-1482 PR C guards (SA-1540 A2 C1, C2, C3). */
const strip = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
const read = (f: string) => fs.readFileSync(path.join(__dirname, f), "utf8");

describe("po charge writer sites", () => {
  it("C1: no allocation rows are written and no local split exists", () => {
    const src = strip(read("po-charge-writer.ts")) + strip(read("po-charge-replay.ts"));
    expect(src).not.toMatch(/purchaseOrderChargeAllocation/);
    expect(src).not.toMatch(/allocateCents|largest.?remainder/i);
  });

  it("C2: create is an operator route and void is admin-only", () => {
    const src = strip(read("inventory.controller.ts"));
    const create = src.slice(src.indexOf('@Post("purchase-orders/:id/charges")'));
    expect(create.slice(0, 200)).not.toMatch(/@Roles\(UserRole\.TENANT_ADMIN\)/);
    const voidAt = src.indexOf('@Post("purchase-orders/:id/charges/:chargeId/void")');
    expect(src.slice(voidAt, voidAt + 200)).toMatch(/@Roles\(UserRole\.TENANT_ADMIN\)/);
  });

  it("C3: each charge write takes the PurchaseOrder row lock first, and ROW_LOCK_ORDER names PurchaseOrder", () => {
    expect(ROW_LOCK_ORDER).toContain("PurchaseOrder");
    const src = strip(read("inventory.service.ts"));
    for (const fn of ["async createPoCharge", "async voidPoCharge"]) {
      const body = src.slice(src.indexOf(fn), src.indexOf(fn) + 1500);
      expect(body.indexOf("lockPurchaseOrder(")).toBeGreaterThan(-1);
    }
  });

  it("the charge writer imports nothing from the receipt writer (L-340)", () => {
    expect(read("po-charge-writer.ts")).not.toMatch(/po-receipt-writer/);
  });

  it("C5: the key goes only through po-charge-replay.ts and saves fail closed; no migration adds a key column", () => {
    const svc = strip(read("inventory.service.ts"));
    const body = svc.slice(svc.indexOf("async createPoCharge"), svc.indexOf("async voidPoCharge"));
    expect(body).toContain("poChargeKeyScope(poId)");
    expect(body).toContain("saveOrThrow(");
    expect(body).not.toContain("idem.save(");
    const writer = strip(read("po-charge-writer.ts"));
    expect(writer).not.toMatch(/idempotenc/i);
    const migrations = path.resolve(__dirname, "../../prisma/migrations");
    const names = fs
      .readdirSync(migrations)
      .filter((n) => /w1482|charge_key|po_charge_idem/i.test(n));
    expect(names).toEqual([]);
  });

  it("C5: the key check comes after the PO row lock in createPoCharge", () => {
    const svc = strip(read("inventory.service.ts"));
    const body = svc.slice(svc.indexOf("async createPoCharge"), svc.indexOf("async voidPoCharge"));
    expect(body.indexOf("lockPurchaseOrder(")).toBeGreaterThan(-1);
    expect(body.indexOf("acquireLock(")).toBeGreaterThan(-1);
    expect(body.indexOf("lockPurchaseOrder(")).toBeLessThan(body.indexOf("acquireLock("));
  });
});
