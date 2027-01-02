import "reflect-metadata";
import { NotFoundException } from "@nestjs/common";
import { PATH_METADATA } from "@nestjs/common/constants";
import { Prisma, UserRole } from "@prisma/client";
import { reconcilePoLines } from "@routeflow/pricing";
import { ROLES_KEY } from "../auth/decorators/roles.decorator";
import { PERMISSION_KEY } from "../auth/permissions/permission.decorators";
import { REQUIRE_PLAN_FLAG_KEY } from "../billing/require-plan-flag.decorator";
import { createMockPrisma } from "../testing/prisma-mock";
import { loadPoReconciliation } from "./po-reconciliation";
import { VendorBillsController } from "./vendor-bills.controller";

const D = (n: number | string) => new Prisma.Decimal(n);

const PO = {
  id: "po-1",
  poNumber: "PO-1",
  items: [
    {
      productId: "p1",
      qtyOrdered: D(10),
      qtyReceived: D(6),
      unitCost: D("2.5"),
      totalCost: D("25"),
      packSize: null,
    },
  ],
};
const BILL = {
  id: "b-1",
  billNumber: "B-1",
  status: "RECEIVED",
  taxAmount: D("1.25"),
  items: [
    { productId: "p1", qty: D(10), unitCost: D("2.5"), packSize: null },
    { productId: null, qty: D(1), unitCost: D("4"), packSize: null },
  ],
};

describe("loadPoReconciliation (W-1477 PR2)", () => {
  let prisma: ReturnType<typeof createMockPrisma>;
  beforeEach(() => {
    prisma = createMockPrisma();
  });

  it("maps the PO and its live bill and takes every figure from reconcilePoLines", async () => {
    prisma.purchaseOrder.findFirst.mockResolvedValue(PO);
    prisma.vendorBill.findMany.mockResolvedValue([BILL]);
    const out = await loadPoReconciliation(prisma, "po-1");
    const expected = reconcilePoLines(
      [
        {
          productId: "p1",
          qtyOrdered: "10",
          qtyReceived: "6",
          unitCost: "2.5",
          totalCost: "25",
          packSize: null,
        },
      ],
      [
        { productId: "p1", qty: "10", unitCost: "2.5", packSize: null },
        { productId: null, qty: "1", unitCost: "4", packSize: null },
      ],
    );
    expect(out).toEqual({
      poId: "po-1",
      poNumber: "PO-1",
      bill: { id: "b-1", billNumber: "B-1", status: "RECEIVED", taxAmount: 1.25 },
      bills: [{ id: "b-1", billNumber: "B-1", status: "RECEIVED", taxAmount: 1.25 }],
      ...expected,
    });
    expect(out.rows[0].received.value).toBe(15);
    expect(out.rows[0].billed.value).toBe(25);
    expect(out.notOnPo).toHaveLength(1);
    expect(out.totals.variance).toBe(14);
  });

  it("asks only for a non-VOID bill of this PO", async () => {
    prisma.purchaseOrder.findFirst.mockResolvedValue(PO);
    prisma.vendorBill.findMany.mockResolvedValue([]);
    await loadPoReconciliation(prisma, "po-1");
    expect(prisma.vendorBill.findMany.mock.calls[0][0].where).toEqual({
      purchaseOrderId: "po-1",
      status: { not: "VOID" },
    });
  });

  it("with no live bill (none, or VOID) still reconciles the PO lines: received, nothing billed", async () => {
    prisma.purchaseOrder.findFirst.mockResolvedValue(PO);
    prisma.vendorBill.findMany.mockResolvedValue([]);
    const out = await loadPoReconciliation(prisma, "po-1");
    expect(out.bill).toBeNull();
    expect(out.rows).toHaveLength(1);
    expect(out.rows[0].received).toEqual({ qty: 6, value: 15 });
    expect(out.rows[0].billed).toEqual({ qty: 0, value: 0 });
    expect(out.notOnPo).toEqual([]);
    expect(out.totals).toMatchObject({ ordered: 25, received: 15, billed: 0, variance: -15 });
  });

  it("selects unitLabel on the bill items and types the status as VendorBillStatus", async () => {
    prisma.purchaseOrder.findFirst.mockResolvedValue(PO);
    prisma.vendorBill.findMany.mockResolvedValue([BILL]);
    await loadPoReconciliation(prisma, "po-1");
    expect(prisma.vendorBill.findMany.mock.calls[0][0].select.items.select.unitLabel).toBe(true);
  });

  it("404s when the PO is not in this tenant and never reads a bill", async () => {
    prisma.purchaseOrder.findFirst.mockResolvedValue(null);
    await expect(loadPoReconciliation(prisma, "other")).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.vendorBill.findMany).not.toHaveBeenCalled();
  });
});

describe("GET vendor-bills/po-reconciliation/:poId route", () => {
  const proto = VendorBillsController.prototype as unknown as Record<string, unknown>;
  const names = Object.getOwnPropertyNames(proto).filter((n) => n !== "constructor");
  const pathOf = (n: string) => Reflect.getMetadata(PATH_METADATA, proto[n] as object);

  it("is registered before the :id catch-all", () => {
    const rec = names.find((n) => pathOf(n) === "po-reconciliation/:poId");
    const one = names.find((n) => pathOf(n) === ":id" && n === "findOne");
    expect(rec).toBe("getPoReconciliation");
    expect(one).toBeDefined();
    expect(names.indexOf(rec as string)).toBeLessThan(names.indexOf(one as string));
  });

  it("inherits FINANCE, flag.ap_bills and OPERATOR from the controller", () => {
    expect(Reflect.getMetadata(PERMISSION_KEY, VendorBillsController)).toEqual(["FINANCE"]);
    expect(Reflect.getMetadata(REQUIRE_PLAN_FLAG_KEY, VendorBillsController)).toBe("flag.ap_bills");
    expect(Reflect.getMetadata(ROLES_KEY, VendorBillsController)).toEqual([UserRole.OPERATOR]);
    // no handler-level override that would widen it
    const h = proto.getPoReconciliation as object;
    expect(Reflect.getMetadata(ROLES_KEY, h)).toBeUndefined();
    expect(Reflect.getMetadata(PERMISSION_KEY, h)).toBeUndefined();
    expect(Reflect.getMetadata(REQUIRE_PLAN_FLAG_KEY, h)).toBeUndefined();
  });
});
