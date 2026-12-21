/**
 * W-2481 DB-lane proof for the lot expiry date: the column is a DATE (a typed day reads back as that day's UTC midnight),
 * the "Expiring soon" reader never returns another tenant's rows, and a `lotExpiry` PATCH waits for the PO row lock a
 * re-apply holds, so the corrected date is the one stored.
 *
 * Collected only by `jest.db.config.js` (`.db.spec.ts$`). `requireLocalDatabaseUrl()` refuses any non-local host. Drives
 * the REAL service through a REAL `PrismaService` + `TenantContextService`.
 *
 * SAFETY: every tenant is a throwaway `qa-lot-expiry-<run>-<n>-<label>` slug approved by `assertTestTenant`; `afterAll`
 * deletes exactly the rows this run created, in FK order.
 *
 * NOT EXECUTED by the authoring session (no Postgres it owns): NEED-DB for the prover's shared stack.
 */
import { Test, TestingModule } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { Prisma } from "@prisma/client";
import { InventoryService } from "./inventory.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import {
  describeDb,
  requireLocalDatabaseUrl,
  waitForBlockedSession,
} from "../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN_SUFFIX = randomUUID().slice(0, 8);
let tenantSeq = 0;
const freshTenantSlug = (label: string): string => {
  tenantSeq += 1;
  return assertTestTenant(
    `qa-lot-expiry-${RUN_SUFFIX}-${tenantSeq}-${label}`,
    "lot-expiry.db.spec.ts",
  );
};

const day = (s: string) => new Date(`${s}T00:00:00.000Z`);
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

describeDb("lot expiry date: real Postgres (W-2481)", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let service: InventoryService;
  const createdTenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InventoryService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: StockAlertService,
          useValue: { fireForProducts: jest.fn().mockResolvedValue({ notified: 0 }) },
        },
      ],
    }).compile();
    service = module.get(InventoryService);
  });

  afterAll(async () => {
    for (const tenantId of createdTenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await cleanupTenant(tenantId).catch(() => {
        // Best-effort: a failed cleanup must never mask a test's own pass/fail result.
      });
    }
    await prisma?.$disconnect();
  });

  async function cleanupTenant(tenantId: string): Promise<void> {
    const pos = await prisma.purchaseOrder.findMany({ where: { tenantId }, select: { id: true } });
    await prisma.purchaseOrderItem.deleteMany({ where: { poId: { in: pos.map((p) => p.id) } } });
    await prisma.purchaseOrder.deleteMany({ where: { tenantId } });
    await prisma.stockLot.deleteMany({ where: { tenantId } });
    await prisma.stockMovement.deleteMany({ where: { tenantId } });
    await prisma.product.deleteMany({ where: { tenantId } });
    await prisma.supplier.deleteMany({ where: { tenantId } });
    await prisma.user.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
  }

  interface World {
    tenantId: string;
    userId: string;
    supplierId: string;
    productId: string;
  }

  async function seedWorld(label: string): Promise<World> {
    const slug = freshTenantSlug(label);
    const tenant = await prisma.tenant.create({ data: { slug, name: `Lot expiry ${slug}` } });
    createdTenantIds.push(tenant.id);
    const user = await prisma.user.create({
      data: {
        email: `${slug}@example.invalid`,
        username: slug,
        role: "OPERATOR",
        tenantId: tenant.id,
      },
    });
    const supplier = await prisma.supplier.create({
      data: { name: `Supplier ${slug}`, tenantId: tenant.id },
    });
    const product = await prisma.product.create({
      data: {
        name: `Milk ${slug}`,
        unit: "ea",
        pricePerUnit: 10,
        currentStock: 0,
        averageCost: 0,
        costingMethod: "AVCO",
        tenantId: tenant.id,
      },
    });
    return { tenantId: tenant.id, userId: user.id, supplierId: supplier.id, productId: product.id };
  }

  const inTenant = <T>(w: World, fn: () => Promise<T>) => tenantCtx.run(w.tenantId, fn);

  /** createPO, send, receive all 10 with `expiryDate` on the line. */
  async function receivedPo(w: World, expiryDate: string) {
    const created = await inTenant(w, () =>
      service.createPurchaseOrder(
        { supplierId: w.supplierId, items: [{ productId: w.productId, qty: 10, unitCost: 2 }] },
        w.userId,
      ),
    );
    await inTenant(w, () => service.sendPurchaseOrder(created.id));
    await inTenant(w, () =>
      service.receivePurchaseOrder(
        created.id,
        { items: [{ itemId: created.items[0].id, receivedQty: 10, expiryDate }] },
        w.userId,
      ),
    );
    return inTenant(w, () => service.getPurchaseOrder(created.id));
  }

  const lotsOf = (w: World) =>
    prisma.stockLot.findMany({ where: { tenantId: w.tenantId, productId: w.productId } });

  it("tenant B's expiring list returns none of tenant A's rows", async () => {
    const a = await seedWorld("a");
    const b = await seedWorld("b");
    await receivedPo(a, inDays(5));

    const forA = await inTenant(a, () => service.listExpiringStock());
    expect(forA.rows.map((r) => r.productId)).toEqual([a.productId]);

    const forB = await inTenant(b, () => service.listExpiringStock());
    expect(forB.rows).toEqual([]);
    expect(forB.hasDatedStock).toBe(false);
  });

  it("the column is a DATE: a typed day reads back as that day at 00:00:00.000Z", async () => {
    const w = await seedWorld("date");
    await receivedPo(w, "2027-01-15");
    const [lot] = await lotsOf(w);
    expect(lot.expiryDate).toEqual(day("2027-01-15"));
    const [{ typ }] = await prisma.$queryRaw<{ typ: string }[]>`
      SELECT data_type AS typ FROM information_schema.columns
      WHERE table_name = 'StockLot' AND column_name = 'expiryDate'`;
    expect(typ).toBe("date");
  });

  it("a date change waits for a re-apply of the same PO and its date is the one stored", async () => {
    const w = await seedWorld("race");
    const po = await receivedPo(w, "2027-01-15");

    let patching: Promise<unknown> | undefined;
    // Stand in for a re-apply: hold the PO row lock (the one lockPurchaseOrder takes) and re-create the lot with the
    // carried date, as the re-apply does, while the PATCH arrives and has to wait.
    await inTenant(w, () =>
      prisma.tenantTransaction(async (tx) => {
        await tx.$executeRaw`SELECT id FROM "PurchaseOrder" WHERE id = ${po.id} AND "tenantId" = ${w.tenantId} FOR UPDATE`;
        await tx.stockLot.deleteMany({ where: { reference: po.poNumber } });
        await tx.stockLot.create({
          data: {
            productId: w.productId,
            qty: new Prisma.Decimal(10),
            remainingQty: new Prisma.Decimal(10),
            unitCost: new Prisma.Decimal(2),
            reference: po.poNumber,
            expiryDate: day("2027-01-15"),
          },
        });
        patching = inTenant(w, () =>
          service.updatePurchaseOrder(
            po.id,
            { lotExpiry: [{ productId: w.productId, expiryDate: "2027-02-01" }] },
            w.userId,
          ),
        );
        await waitForBlockedSession(prisma);
      }),
    );
    await patching;

    const lots = await lotsOf(w);
    expect(lots).toHaveLength(1);
    expect(lots[0].expiryDate).toEqual(day("2027-02-01"));
  });
});
