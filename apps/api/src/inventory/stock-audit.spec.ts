import { Prisma } from "@prisma/client";
import * as auditEvent from "../audit/audit-event";
import { AUDIT_EVENT_REGISTRY } from "../audit/audit-event-registry";
import { stockAdjustedEvent, writeStockAdjusted } from "./stock-audit";

/** W-1504 PR2: the `stock.adjusted` row's shape. Stock only, never a cost or a value (the COST area owns those). */
const D = (n: number | string) => new Prisma.Decimal(n);
const base = {
  tenantId: "t1",
  productId: "p1",
  movementId: "m1",
  delta: D(5),
  stockAfter: D(105),
  reason: "COUNT_CORRECTION",
  reasonNote: null,
  actor: { userId: "u1", impersonatedBy: null },
};

describe("stock.adjusted writer", () => {
  afterEach(() => jest.restoreAllMocks());

  it("is a live STOCK row on a Product", () => {
    expect(AUDIT_EVENT_REGISTRY["stock.adjusted"]).toMatchObject({
      area: "STOCK",
      entityType: "Product",
      status: "live",
    });
  });

  it("records the stock before and after at 3 dp, the movement as a ref, via STAFF", () => {
    expect(stockAdjustedEvent({ ...base, delta: D("5.0004"), stockAfter: D("105.0004") })).toEqual({
      tenantId: "t1",
      action: "stock.adjusted",
      entity: { type: "Product", id: "p1" },
      actor: { userId: "u1", impersonatedBy: null, via: "STAFF" },
      before: { stock: 100 },
      after: { stock: 105 },
      reason: "COUNT_CORRECTION",
      refs: [{ type: "StockMovement", id: "m1" }],
    });
  });

  it("joins the reason and its note the way the ledger line does", () => {
    expect(stockAdjustedEvent({ ...base, reasonNote: "two cases broken" }).reason).toBe(
      "COUNT_CORRECTION: two cases broken",
    );
    expect(stockAdjustedEvent({ ...base, reason: null }).reason).toBeNull();
  });

  it("a movement with no stockAfter writes no row", async () => {
    const spy = jest.spyOn(auditEvent, "writeAuditEvent").mockResolvedValue();
    expect(await writeStockAdjusted({} as never, { ...base, stockAfter: null })).toBe(false);
    expect(await writeStockAdjusted({} as never, { ...base, delta: D(0) })).toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });

  it("writes through the one writer with the caller's tx", async () => {
    const spy = jest.spyOn(auditEvent, "writeAuditEvent").mockResolvedValue();
    const tx = {} as never;
    expect(await writeStockAdjusted(tx, base)).toBe(true);
    expect(spy).toHaveBeenCalledWith(tx, expect.objectContaining({ action: "stock.adjusted" }));
  });
});
