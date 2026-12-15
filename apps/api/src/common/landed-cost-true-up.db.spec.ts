/**
 * W-1483 P5 (real Postgres): `landedCostTrueUp` sums `PurchaseOrderChargePosting.toCogs` signed, over the invoice
 * issueDate window ({ gte, lte }), per tenant, with the tobacco filter on product.isTobacco.
 * Runs only under `npm run local:test:db`. Every tenant is a throwaway `qa-lctu-<run>-<n>` slug (`assertTestTenant`).
 */
import { randomUUID } from "crypto";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { landedCostTrueUp } from "./landed-cost-true-up";
import { describeDb, requireLocalDatabaseUrl } from "./testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const day = (d: string) => new Date(`${d}T00:00:00Z`);

describeDb("W-1483 P5: landedCostTrueUp (real Postgres)", () => {
  let prisma: PrismaService;
  const ctx = new TenantContextService();
  const tenantIds: string[] = [];
  let seq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    prisma = new PrismaService(ctx);
    await prisma.$connect();
  });

  afterAll(async () => {
    const swallow = () => undefined;
    for (const tenantId of tenantIds) {
      const po = { po: { tenantId } };
      await prisma.purchaseOrderChargePosting.deleteMany({ where: { tenantId } }).catch(swallow);
      await prisma.purchaseOrderCharge.deleteMany({ where: po }).catch(swallow);
      await prisma.purchaseOrderItem.deleteMany({ where: po }).catch(swallow);
      await prisma.purchaseOrder.deleteMany({ where: { tenantId } }).catch(swallow);
      await prisma.vendorBill.deleteMany({ where: { tenantId } }).catch(swallow);
      await prisma.product.deleteMany({ where: { tenantId } }).catch(swallow);
      await prisma.supplier.deleteMany({ where: { tenantId } }).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
  });

  /** A tenant with one plain and one tobacco product, each with an ACTUAL charge allocation. */
  async function seed(label: string) {
    seq += 1;
    const slug = assertTestTenant(
      `qa-lctu-${RUN}-${seq}-${label}`,
      "landed-cost-true-up.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: `lctu ${slug}` } });
    tenantIds.push(tenant.id);
    const tenantId = tenant.id;
    const supplier = await prisma.supplier.create({ data: { name: `s ${slug}`, tenantId } });
    const mk = (name: string, isTobacco: boolean) =>
      prisma.product.create({
        data: { name: `${name} ${slug}`, unit: "Box", pricePerUnit: 10, isTobacco, tenantId },
      });
    const [plain, tobacco] = [await mk("plain", false), await mk("tob", true)];
    const po = await prisma.purchaseOrder.create({
      data: {
        poNumber: `PO-LCTU-${RUN}-${seq}`,
        supplierId: supplier.id,
        totalAmount: 200,
        tenantId,
        items: {
          create: [plain, tobacco].map((p) => ({
            productId: p.id,
            qtyOrdered: 10,
            unitCost: 10,
            totalCost: 100,
            tenantId,
          })),
        },
      },
      include: { items: true },
    });
    const bill = await prisma.vendorBill.create({
      data: {
        billNumber: `BILL-LCTU-${RUN}-${seq}`,
        supplierId: supplier.id,
        totalOwed: 100,
        tenantId,
      },
    });
    const charge = await prisma.purchaseOrderCharge.create({
      data: {
        tenantId,
        poId: po.id,
        vendorBillId: bill.id,
        kind: "ACTUAL",
        amount: 100,
        allocations: {
          create: po.items.map((i) => ({ tenantId, purchaseOrderItemId: i.id, amount: 50 })),
        },
      },
      include: { allocations: true },
    });
    const allocOf = (productId: string) =>
      charge.allocations[po.items.findIndex((i) => i.productId === productId)].id;
    return { tenantId, plain: plain.id, tobacco: tobacco.id, allocOf };
  }
  type Seed = Awaited<ReturnType<typeof seed>>;

  /** All of `amount` is in COGS (negative = a reversal row). */
  const post = (s: Seed, productId: string, amount: number, effectiveAt: string) =>
    prisma.purchaseOrderChargePosting.create({
      data: {
        tenantId: s.tenantId,
        chargeAllocationId: s.allocOf(productId),
        productId,
        allocated: amount,
        toStock: 0,
        toOpenOrders: 0,
        toCogs: amount,
        received: 10,
        inStock: 0,
        openOrderPieces: 0,
        alreadyInvoiced: 10,
        mode: "CAPITALISED",
        effectiveAt: day(effectiveAt),
      },
    });

  const read = (
    tenantId: string,
    from: string,
    to: string,
    excludeTobacco?: boolean,
    productId?: string,
  ): Promise<number> =>
    ctx.run(tenantId, () =>
      landedCostTrueUp(prisma.forTenant(), {
        from: day(from),
        to: day(to),
        excludeTobacco,
        productId,
      }),
    );

  it("sums a posting and a reversal signed: 72.00 and -10.00 give 62.00", async () => {
    const s = await seed("signed");
    await post(s, s.plain, 72, "2026-06-10");
    await post(s, s.tobacco, -10, "2026-06-12");
    expect(await read(s.tenantId, "2026-06-01", "2026-06-30")).toBe(62);
  }, 60_000);

  it("no postings: 0", async () => {
    const s = await seed("none");
    expect(await read(s.tenantId, "2026-06-01", "2026-06-30")).toBe(0);
  }, 60_000);

  it("a posting on the first day is in that month once and not in the previous month; the last day is included", async () => {
    const s = await seed("edge");
    await post(s, s.plain, 72, "2026-06-01");
    await post(s, s.tobacco, 5, "2026-06-30");
    expect(await read(s.tenantId, "2026-05-01", "2026-05-31")).toBe(0);
    expect(await read(s.tenantId, "2026-06-01", "2026-06-30")).toBe(77);
    expect(await read(s.tenantId, "2026-06-01", "2026-06-01")).toBe(72); // from == to == S
  }, 60_000);

  it("tobacco postings follow product.isTobacco", async () => {
    const s = await seed("tob");
    await post(s, s.plain, 72, "2026-06-10");
    await post(s, s.tobacco, 8, "2026-06-10");
    expect(await read(s.tenantId, "2026-06-01", "2026-06-30", true)).toBe(72);
    expect(await read(s.tenantId, "2026-06-01", "2026-06-30", false)).toBe(80);
  }, 60_000);

  it("never mixes two tenants (L-305)", async () => {
    const a = await seed("iso-a");
    const b = await seed("iso-b");
    await post(b, b.plain, 99, "2026-06-10");
    expect(await read(a.tenantId, "2026-06-01", "2026-06-30")).toBe(0);
    expect(await read(b.tenantId, "2026-06-01", "2026-06-30")).toBe(99);
  }, 60_000);

  it("W-2036 T21: one product's true-up never reads another product's rows (wrong: 80.00)", async () => {
    const s = await seed("prod");
    await post(s, s.plain, 72, "2026-06-10");
    await post(s, s.tobacco, 8, "2026-06-10");
    expect(await read(s.tenantId, "2026-06-01", "2026-06-30", false, s.plain)).toBe(72);
    expect(await read(s.tenantId, "2026-06-01", "2026-06-30", false, s.tobacco)).toBe(8);
  }, 60_000);

  it("W-2036 T21: a product id from another tenant reads 0 there, never that tenant's money (L-305)", async () => {
    const a = await seed("prod-iso-a");
    const b = await seed("prod-iso-b");
    await post(b, b.plain, 99, "2026-06-10");
    expect(await read(a.tenantId, "2026-06-01", "2026-06-30", false, b.plain)).toBe(0);
    expect(await read(b.tenantId, "2026-06-01", "2026-06-30", false, b.plain)).toBe(99);
  }, 60_000);
});
