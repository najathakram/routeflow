import * as fs from "fs";
import * as path from "path";
import { ROW_LOCK_ORDER } from "../common/db-locks";

/** W-1482 PR C guards (SA-1540 A2 C1, C2, C3). */
const strip = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
const read = (f: string) => fs.readFileSync(path.join(__dirname, f), "utf8");

describe("po charge writer sites", () => {
  it("C1: the split is `allocatePoCharge` from @routeflow/pricing; no local split exists (W-1483 P4a-2 writes the rows)", () => {
    const src = strip(read("po-charge-writer.ts")) + strip(read("po-charge-replay.ts"));
    expect(src).toMatch(/allocatePoCharge\(/);
    expect(src).toMatch(/from "@routeflow\/pricing"/);
    expect(src).not.toMatch(/allocateCents|largest.?remainder/i);
    // value of a received line goes through the boxed-aware helper, never a bare qty * unitCost
    expect(src).toMatch(/computeLineSubtotal\(/);
    expect(src).not.toMatch(/qtyReceived\)?\s*\*\s*\w*\.?unitCost|unitCost\)?\s*\*/);
  });

  it("W-1483 P4a-2: a bill-backed create locks VendorBill rows, then the PurchaseOrder, and VendorBill sits right before it", () => {
    const at = ROW_LOCK_ORDER.indexOf("VendorBill" as never);
    expect(at).toBeGreaterThan(-1);
    expect(ROW_LOCK_ORDER[at + 1]).toBe("PurchaseOrder");
    const svc = strip(read("inventory.service.ts"));
    const body = svc.slice(svc.indexOf("async createPoCharge"), svc.indexOf("async voidPoCharge"));
    expect(body.indexOf("lockBillRows(")).toBeGreaterThan(-1);
    expect(body.indexOf("lockBillRows(")).toBeLessThan(body.indexOf("lockPurchaseOrder("));
  });

  it("fix row 2 (SA-767 R6): the lock timeout is set BEFORE the bill row lock, so that wait is bounded too", () => {
    const svc = strip(read("inventory.service.ts"));
    const body = svc.slice(svc.indexOf("async createPoCharge"), svc.indexOf("async voidPoCharge"));
    expect(body.indexOf("setStockLockTimeout(")).toBeGreaterThan(-1);
    expect(body.indexOf("setStockLockTimeout(")).toBeLessThan(body.indexOf("lockBillRows("));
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
    // W-1483 P4b-3: Post and void run through `chargeTx`, which takes the lock (after the bill row).
    for (const fn of ["async createPoCharge", "private chargeTx"]) {
      const body = src.slice(src.indexOf(fn), src.indexOf(fn) + 1500);
      expect(body.indexOf("lockPurchaseOrder(")).toBeGreaterThan(-1);
    }
    for (const fn of ["voidPoCharge(", "postPoCharge("]) {
      const at = src.indexOf(`${fn}poId: string`);
      expect(src.slice(at, at + 300)).toContain("this.chargeTx(");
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
