/**
 * W-1482 PR C: the ESTIMATE charge writer on real Postgres. The same key twice leaves one charge and returns the first
 * response, a different amount on that key is 409, twin creates leave one row, a CANCELLED PO is refused. Collected only
 * by `jest.db.config.js`. One throwaway `qa-w1482c-<run>` tenant (assertTestTenant); `afterAll` deletes what the run made.
 */
jest.mock("@anthropic-ai/sdk", () => ({
  __esModule: true,
  default: jest.fn(() => ({ messages: { create: jest.fn() } })),
}));
jest.mock("sharp", () => ({
  __esModule: true,
  default: jest.fn(() => ({
    rotate: jest.fn().mockReturnThis(),
    jpeg: jest.fn().mockReturnThis(),
    toBuffer: jest.fn(),
  })),
}));

import { Test, TestingModule } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { InventoryService } from "./inventory.service";
import { IdempotencyService } from "../common/idempotency.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

describeDb("W-1482 PR C: the ESTIMATE charge writer (real Postgres)", () => {
  let prisma: PrismaService;
  let ctx: TenantContextService;
  let inventory: InventoryService;
  let tenantId: string;
  let userId: string;
  let supplierId: string;
  let seq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    ctx = new TenantContextService();
    prisma = new PrismaService(ctx);
    await prisma.$connect();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InventoryService,
        IdempotencyService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: StockAlertService,
          useValue: { fireForProducts: jest.fn().mockResolvedValue({ notified: 0 }) },
        },
      ],
    }).compile();
    inventory = module.get(InventoryService);
    const slug = assertTestTenant(`qa-w1482c-${RUN}`, "po-charge-writer.db.spec.ts");
    tenantId = (await prisma.tenant.create({ data: { slug, name: `W1482C ${slug}` } })).id;
    userId = (
      await prisma.user.create({
        data: { email: `${slug}@example.invalid`, username: slug, role: "OPERATOR", tenantId },
      })
    ).id;
    supplierId = (await prisma.supplier.create({ data: { name: `Sup ${slug}`, tenantId } })).id;
  }, 120_000);

  afterAll(async () => {
    const swallow = () => undefined;
    if (tenantId) {
      const w = { where: { tenantId } };
      await prisma.purchaseOrderCharge.deleteMany(w).catch(swallow);
      await prisma.purchaseOrder.deleteMany(w).catch(swallow);
      await prisma.supplier.deleteMany(w).catch(swallow);
      await prisma.user.deleteMany(w).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
  });

  async function po(status: "SENT" | "CANCELLED" = "SENT") {
    seq += 1;
    return prisma.purchaseOrder.create({
      data: { tenantId, poNumber: `PO-W1482C-${RUN}-${seq}`, supplierId, status, totalAmount: 0 },
    });
  }
  const create = (poId: string, body: { amount: number }, key?: string) =>
    ctx.run(tenantId, () => inventory.createPoCharge(poId, body, userId, key));
  const count = (poId: string) => prisma.purchaseOrderCharge.count({ where: { tenantId, poId } });

  it("the same key twice returns the first charge and stores one row", async () => {
    const p = await po();
    const a = await create(p.id, { amount: 12.5 }, "ck-1");
    const b = await create(p.id, { amount: 12.5 }, "ck-1");
    expect(b).toEqual(a);
    expect(await count(p.id)).toBe(1);
  }, 60_000);

  it("a different amount on the same key is 409 and writes nothing", async () => {
    const p = await po();
    await create(p.id, { amount: 10 }, "ck-2");
    await expect(create(p.id, { amount: 11 }, "ck-2")).rejects.toMatchObject({ status: 409 });
    expect(await count(p.id)).toBe(1);
  }, 60_000);

  it("concurrent creates with one key leave one row", async () => {
    const p = await po();
    await Promise.allSettled([
      create(p.id, { amount: 7 }, "ck-3"),
      create(p.id, { amount: 7 }, "ck-3"),
      create(p.id, { amount: 7 }, "ck-3"),
    ]);
    expect(await count(p.id)).toBe(1);
  }, 60_000);

  it("a CANCELLED PO is refused with nothing written", async () => {
    const p = await po("CANCELLED");
    await expect(create(p.id, { amount: 5 }, "ck-4")).rejects.toMatchObject({ status: 400 });
    expect(await count(p.id)).toBe(0);
  }, 60_000);
});
