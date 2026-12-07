import { Prisma } from "@prisma/client";
import * as auditEvent from "../audit/audit-event";
import { AUDIT_EVENT_REGISTRY } from "../audit/audit-event-registry";
import { runWithImpersonation } from "../tenant/impersonation-context";
import { stockAdjustedEvent, writeStockAdjusted } from "./stock-audit";

/** W-1504 PR2: the `stock.adjusted` row's shape. Stock only, never a cost or a value (the COST area owns those). */
const D = (n: number | string) => new Prisma.Decimal(n);
const applied = { id: "m1", productId: "p1", stockAfter: D(105) };
const planned = { quantity: D(5), reason: "COUNT_CORRECTION", reasonNote: null };
const ev = (over: Record<string, unknown> = {}) =>
  stockAdjustedEvent({ tenantId: "t1", planned, applied, performedById: "u1", ...over } as never);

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
    expect(
      ev({
        planned: { ...planned, quantity: D("5.0004") },
        applied: { ...applied, stockAfter: D("105.0004") },
      }),
    ).toEqual({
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

  it("names the support operator of the request, and a platform admin acting directly as support (R-597)", () => {
    expect(runWithImpersonation("sa-1", () => ev(), "u1", "OPERATOR").actor).toEqual({
      userId: "u1",
      impersonatedBy: "sa-1",
      via: "STAFF",
    });
    expect(
      runWithImpersonation(null, () => ev({ performedById: "sa-1" }), "sa-1", "SUPER_ADMIN").actor,
    ).toEqual({
      userId: null,
      impersonatedBy: "sa-1",
      via: "STAFF",
    });
  });

  it("an import row is via IMPORT", () => {
    expect(ev({ via: "IMPORT" }).actor.via).toBe("IMPORT");
  });

  it("writes one row per applied movement and skips the rows a zero delta dropped", async () => {
    const spy = jest.spyOn(auditEvent, "writeAuditEvent").mockResolvedValue();
    const tx = {} as never;
    const n = await writeStockAdjusted(tx, {
      tenantId: "t1",
      planned: [{ quantity: D(0) }, planned],
      applied: [applied],
      performedById: "u1",
    });
    expect(n).toBe(1);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(tx, expect.objectContaining({ action: "stock.adjusted" }));
  });

  it("refuses a planned and applied list that do not pair", async () => {
    jest.spyOn(auditEvent, "writeAuditEvent").mockResolvedValue();
    await expect(
      writeStockAdjusted({} as never, {
        tenantId: "t1",
        planned: [planned, planned],
        applied: [applied],
        performedById: "u1",
      }),
    ).rejects.toThrow(/planned movements/);
  });
});
