/**
 * W-1477 PR2: `loadPoReconciliation` against real Postgres. Tenant scope is the point: tenant B asking for
 * tenant A's PO gets a 404, and a bill row that belongs to tenant B never enters tenant A's totals even when
 * it points at tenant A's PO. Collected only by `jest.db.config.js`; every tenant is a throwaway `qa-` slug.
 */
import { NotFoundException } from "@nestjs/common";
import { randomUUID } from "crypto";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { loadPoReconciliation } from "./po-reconciliation";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN_SUFFIX = randomUUID().slice(0, 8);
let seq = 0;
const slugFor = (label: string): string => {
  seq += 1;
  return assertTestTenant(
    `qa-po-recon-${RUN_SUFFIX}-${seq}-${label}`,
    "po-reconciliation.db.spec.ts",
  );
};

describeDb("PO reconciliation read — tenant isolation — real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  const tenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
  });

  afterAll(async () => {
    for (const tenantId of tenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await cleanup(tenantId).catch(() => {
        // best-effort: cleanup must never mask a test's own result
      });
    }
    await prisma?.$disconnect();
  });

  async function cleanup(tenantId: string): Promise<void> {
    const pos = await prisma.purchaseOrder.findMany({ where: { tenantId }, select: { id: true } });
    await prisma.vendorBill.deleteMany({ where: { tenantId } });
    await prisma.vendorBill.deleteMany({
      where: { purchaseOrderId: { in: pos.map((p) => p.id) } },
    });
    await prisma.purchaseOrderItem.deleteMany({ where: { poId: { in: pos.map((p) => p.id) } } });
    await prisma.purchaseOrder.deleteMany({ where: { tenantId } });
    await prisma.product.deleteMany({ where: { tenantId } });
    await prisma.supplier.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
  }

  /** A tenant with one product and one PO (10 ordered, 6 received, 2.50 a piece). */
  async function seedTenant(label: string) {
    const slug = slugFor(label);
    const tenant = await prisma.tenant.create({ data: { slug, name: `Recon ${slug}` } });
    tenantIds.push(tenant.id);
    const supplier = await prisma.supplier.create({
      data: { name: `Supplier ${slug}`, tenantId: tenant.id },
    });
    const product = await prisma.product.create({
      data: { name: `Widget ${slug}`, unit: "ea", pricePerUnit: 10, tenantId: tenant.id },
    });
    const po = await prisma.purchaseOrder.create({
      data: {
        poNumber: `PO-${slug}`,
        supplierId: supplier.id,
        totalAmount: 25,
        tenantId: tenant.id,
        items: {
          create: {
            productId: product.id,
            qtyOrdered: 10,
            qtyReceived: 6,
            unitCost: 2.5,
            totalCost: 25,
            tenantId: tenant.id,
          },
        },
      },
    });
    return { tenantId: tenant.id, supplierId: supplier.id, productId: product.id, poId: po.id };
  }

  const addBill = (
    w: { tenantId: string; supplierId: string; productId: string },
    poId: string,
    qty: number,
    status: "RECEIVED" | "VOID" = "RECEIVED",
  ) =>
    prisma.vendorBill.create({
      data: {
        billNumber: `B-${randomUUID().slice(0, 8)}`,
        supplierId: w.supplierId,
        status,
        totalOwed: qty * 2.5,
        tenantId: w.tenantId,
        purchaseOrderId: poId,
        items: {
          create: {
            productId: w.productId,
            description: "Widget",
            qty,
            unitCost: 2.5,
            tenantId: w.tenantId,
          },
        },
      },
    });

  const as = <T>(tenantId: string, fn: () => Promise<T>) => tenantCtx.run(tenantId, fn);

  it("reads the PO against its live bill inside the tenant", async () => {
    const a = await seedTenant("a");
    await addBill(a, a.poId, 10);
    const out = await as(a.tenantId, () => loadPoReconciliation(prisma, a.poId));
    expect(out.bill?.status).toBe("RECEIVED");
    expect(out.totals).toEqual({
      ordered: 25,
      received: 15,
      billed: 25,
      variance: 10,
      roundingCents: 0,
    });
  });

  it("adds up every live bill of the PO and leaves a VOID one out (W-3633)", async () => {
    const a = await seedTenant("two");
    const first = await addBill(a, a.poId, 6);
    const second = await addBill(a, a.poId, 4);
    await addBill(a, a.poId, 5, "VOID");
    const out = await as(a.tenantId, () => loadPoReconciliation(prisma, a.poId));
    expect(out.bill?.id).toBe(first.id);
    expect(out.bills?.map((b) => b.id)).toEqual([first.id, second.id]);
    expect(out.rows[0].billed).toEqual({ qty: 10, value: 25 });
    expect(out.totals).toMatchObject({ ordered: 25, received: 15, billed: 25, variance: 10 });
  });

  it("returns bill null for a PO whose only bill is VOID", async () => {
    const a = await seedTenant("void");
    await addBill(a, a.poId, 10, "VOID");
    const out = await as(a.tenantId, () => loadPoReconciliation(prisma, a.poId));
    expect(out.bill).toBeNull();
    expect(out.rows).toHaveLength(1);
    expect(out.rows[0].billed).toEqual({ qty: 0, value: 0 });
    expect(out.totals.billed).toBe(0);
  });

  it("404s for tenant B asking for tenant A's PO", async () => {
    const a = await seedTenant("owner");
    const b = await seedTenant("other");
    await expect(as(b.tenantId, () => loadPoReconciliation(prisma, a.poId))).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it("never lets tenant B's bill rows into tenant A's totals", async () => {
    const a = await seedTenant("a2");
    const b = await seedTenant("b2");
    // a bill owned by tenant B that points at tenant A's PO (the FK does not stop it)
    const foreign = await addBill(b, a.poId, 10);
    const out = await as(a.tenantId, () => loadPoReconciliation(prisma, a.poId));
    expect(out.bill).toBeNull();
    expect(out.totals.billed).toBe(0);
    // the PO's own line still reconciles against nothing: nothing billed, 6 pieces (15.00) received
    expect(out.rows).toHaveLength(1);
    expect(out.rows[0].billed).toEqual({ qty: 0, value: 0 });
    expect(out.rows[0].received).toEqual({ qty: 6, value: 15 });
    // isolation: tenant B's bill is nowhere in the result
    const serialized = JSON.stringify(out);
    expect(serialized).not.toContain(foreign.id);
    expect(serialized).not.toContain(foreign.billNumber);
  });

  // W-3081: 100 cases ordered and received, billed by the case
  async function caseOrder(label: string, packSize: number, billPrice: number) {
    const a = await seedTenant(label);
    const pieces = packSize * 100;
    await prisma.purchaseOrderItem.updateMany({
      where: { poId: a.poId, tenantId: a.tenantId },
      data: {
        qtyOrdered: pieces,
        qtyReceived: pieces,
        packSize,
        unitCost: (11 / packSize).toFixed(4),
        totalCost: 1100,
      },
    });
    await prisma.vendorBill.create({
      data: {
        billNumber: `B-${randomUUID().slice(0, 8)}`,
        supplierId: a.supplierId,
        status: "RECEIVED",
        totalOwed: billPrice * 100,
        tenantId: a.tenantId,
        purchaseOrderId: a.poId,
        items: {
          create: {
            productId: a.productId,
            description: "Widget",
            qty: 100,
            unitCost: billPrice,
            packSize,
            tenantId: a.tenantId,
          },
        },
      },
    });
    return as(a.tenantId, () => loadPoReconciliation(prisma, a.poId));
  }

  it("100 cases at 11.0004 against 1,100.00: no label, +0.04 in Rounding", async () => {
    const out = await caseOrder("round", 12, 11.0004);
    expect(out.rows[0].variance).toMatchObject({ value: 0.04, valueWithinCent: true });
    expect(out.totals).toMatchObject({
      billed: 1100.04,
      variance: 0.04,
      roundingCents: 4,
      roundingOnly: true,
    });
  });

  it("24 a case billed a real cent more: labelled", async () => {
    const out = await caseOrder("cent", 24, 11.01);
    expect(out.rows[0].variance).toMatchObject({ value: 1, valueWithinCent: false });
    expect(out.totals.roundingCents).toBe(0);
  });
});
