/**
 * W-3320, real Postgres: a received bill put back to draft takes its goods out (46 to -4), and both reads say so until
 * it is received again. Collected only by `jest.db.config.js`. Run with `npm run local:test:db`.
 */
import { Test, TestingModule } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { InventoryService } from "../inventory/inventory.service";
import { VendorBillsService } from "./vendor-bills.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { PlatformConfigService } from "../platform-admin/platform-config.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { DuplicateMatchService } from "../import/duplicate-match.service";
import { StorageService } from "../storage/storage.service";
import { ProductAliasService } from "../import/product-alias.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN_SUFFIX = randomUUID().slice(0, 8);
let tenantSeq = 0;
const freshTenantSlug = (label: string): string => {
  tenantSeq += 1;
  return assertTestTenant(`qa-w3320-${RUN_SUFFIX}-${tenantSeq}-${label}`, "bill-taken-out");
};
const BILL_DATE = new Date().toISOString().slice(0, 10);

describeDb("W-3320 goods out after back to draft — real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let bills: VendorBillsService;
  let inventory: InventoryService;
  const createdTenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        VendorBillsService,
        InventoryService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: StockAlertService,
          useValue: { fireForProducts: jest.fn().mockResolvedValue({ notified: 0 }) },
        },
        {
          provide: PlatformConfigService,
          useValue: {
            prepareAiCall: jest.fn().mockResolvedValue({
              key: null,
              source: "routeflow",
              model: "",
              tenantId: "test-tenant",
            }),
            requireAiTenant: jest.fn(),
            recordAiUsage: jest.fn(),
          },
        },
        {
          provide: SystemConfigService,
          useValue: {
            get: jest.fn().mockResolvedValue(null),
            getAll: jest.fn().mockResolvedValue({}),
          },
        },
        {
          provide: DuplicateMatchService,
          useValue: {
            normalizeNumber: (raw: string) => (raw ?? "").toUpperCase().replace(/\s+/g, ""),
            findVendorBillDuplicate: jest.fn().mockResolvedValue(null),
            findScanDuplicate: jest.fn().mockResolvedValue(null),
          },
        },
        { provide: StorageService, useValue: { upload: jest.fn(), presignedUrl: jest.fn() } },
        {
          provide: ProductAliasService,
          useValue: { resolveMany: jest.fn(), learn: jest.fn(), unlearn: jest.fn() },
        },
      ],
    }).compile();
    bills = module.get(VendorBillsService);
    inventory = module.get(InventoryService);
  });

  afterAll(async () => {
    for (const tenantId of createdTenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await (async () => {
        const vb = await prisma.vendorBill.findMany({ where: { tenantId }, select: { id: true } });
        const billIds = vb.map((b) => b.id);
        await prisma.billPayment.deleteMany({ where: { vendorBillId: { in: billIds } } });
        await prisma.vendorBillItem.deleteMany({ where: { vendorBillId: { in: billIds } } });
        await prisma.vendorBill.deleteMany({ where: { tenantId } });
        await prisma.auditLog.deleteMany({ where: { tenantId } });
        await prisma.regulatedFiling.deleteMany({ where: { tenantId } });
        await prisma.tobaccoReport.deleteMany({ where: { tenantId } });
        await prisma.stockLot.deleteMany({ where: { tenantId } });
        await prisma.stockMovement.deleteMany({ where: { tenantId } });
        await prisma.product.deleteMany({ where: { tenantId } });
        await prisma.trackedCategory.deleteMany({ where: { tenantId } });
        await prisma.supplierCredit.deleteMany({ where: { tenantId } });
        await prisma.purchaseOrder.deleteMany({ where: { tenantId } });
        await prisma.supplier.deleteMany({ where: { tenantId } });
        await prisma.user.deleteMany({ where: { tenantId } });
        await prisma.tenant.delete({ where: { id: tenantId } });
      })().catch((e: unknown) => {
        // eslint-disable-next-line no-console
        console.error(`bill-taken-out cleanup failed for tenant ${tenantId}:`, e);
      });
    }
    await prisma.$disconnect();
  });

  interface World {
    tenantId: string;
    userId: string;
    supplierId: string;
    productId: string;
    categoryId: string | null;
  }

  async function seedWorld(
    label: string,
    kind: "plain" | "tobacco" | "tracked" = "plain",
  ): Promise<World> {
    const slug = freshTenantSlug(label);
    const tenant = await prisma.tenant.create({ data: { slug, name: `Taken out ${slug}` } });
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
    const category =
      kind === "tracked"
        ? await prisma.trackedCategory.create({
            data: { name: `Cat ${slug}`, tenantId: tenant.id, reportCadence: "MONTHLY" },
          })
        : null;
    const product = await prisma.product.create({
      data: {
        name: `Widget ${slug}`,
        unit: "ea",
        pricePerUnit: 10,
        currentStock: 0,
        costingMethod: "AVCO",
        tenantId: tenant.id,
        isTobacco: kind === "tobacco",
        trackedCategoryId: category?.id ?? null,
      },
    });
    return {
      tenantId: tenant.id,
      userId: user.id,
      supplierId: supplier.id,
      productId: product.id,
      categoryId: category?.id ?? null,
    };
  }

  const inTenant = <T>(w: World, fn: () => Promise<T>) => tenantCtx.run(w.tenantId, fn);

  // Lines carry distinct invoice numbers so the duplicate guard never enters into it.
  let billSeq = 0;
  async function createBill(w: World, qty: number, extra: Record<string, unknown> = {}) {
    billSeq += 1;
    const bill: any = await inTenant(w, () =>
      bills.create({
        supplierId: w.supplierId,
        billDate: BILL_DATE,
        supplierInvoiceNumber: `W3320-${RUN_SUFFIX}-${billSeq}`,
        allowDuplicate: true,
        items: [{ productId: w.productId, description: "Widget", qty, unitCost: 2 }],
        ...extra,
      } as never),
    );
    return bill.id as string;
  }
  const receive = (w: World, id: string, items?: { itemId: string; qty: number }[]) =>
    inTenant(w, () => bills.receive(id, items && ({ items } as never), w.userId));
  const revert = (w: World, id: string) =>
    inTenant(w, () => bills.revertToDraft(id, w.userId) as Promise<unknown>);
  const sell = (w: World, qty: number) =>
    prisma.product.update({
      where: { id: w.productId },
      data: { currentStock: { decrement: qty } },
    });
  const stock = async (w: World) =>
    Number((await prisma.product.findUniqueOrThrow({ where: { id: w.productId } })).currentStock);
  /** The field as each of the two reads gives it: [one bill, the list]. */
  const out = async (w: World, id: string) => {
    const one: any = await inTenant(w, () => bills.findOne(id));
    const list: any = await inTenant(w, () => bills.findAll(undefined, undefined));
    return [one.takenOutOfStock, list.data.find((b: any) => b.id === id).takenOutOfStock];
  };
  const YES = [true, true];
  const NO = [undefined, undefined];
  /** 50 received, 4 sold, back to draft. */
  async function putBack(w: World) {
    const id = await createBill(w, 50);
    await receive(w, id);
    await sell(w, 4);
    expect(await stock(w)).toBe(46);
    await revert(w, id);
    return id;
  }

  it("D-1/D-2 46, back to draft -4 and said; received again 46 and gone", async () => {
    const w = await seedWorld("d1");
    const id = await putBack(w);
    expect(await stock(w)).toBe(-4);
    expect(await out(w, id)).toEqual(YES);
    await receive(w, id);
    expect(await stock(w)).toBe(46);
    expect(await out(w, id)).toEqual(NO);
  });

  it("D-3 a new draft never received says nothing", async () => {
    const w = await seedWorld("d3");
    expect(await out(w, await createBill(w, 5))).toEqual(NO);
  });

  it("D-4 a bill on a purchase order put back says nothing and moves no stock", async () => {
    const w = await seedWorld("d4");
    const po = await prisma.purchaseOrder.create({
      data: {
        poNumber: `PO-${RUN_SUFFIX}`,
        supplierId: w.supplierId,
        tenantId: w.tenantId,
        totalAmount: 100,
      },
    });
    const id = await createBill(w, 50);
    await prisma.vendorBill.update({ where: { id }, data: { purchaseOrderId: po.id } });
    await receive(w, id);
    await revert(w, id);
    expect(await stock(w)).toBe(0);
    expect(await out(w, id)).toEqual(NO);
  });

  it("D-5 30 of 50 received: -4 and said, also once part paid; received in full 46 and gone", async () => {
    const w = await seedWorld("d5");
    const id = await createBill(w, 50);
    const item = await prisma.vendorBillItem.findFirstOrThrow({ where: { vendorBillId: id } });
    await receive(w, id, [{ itemId: item.id, qty: 30 }]);
    await sell(w, 4);
    expect(await stock(w)).toBe(26);
    await revert(w, id);
    expect(await stock(w)).toBe(-4);
    expect(await out(w, id)).toEqual(YES);
    await inTenant(w, () =>
      bills.recordPayment(id, { amount: 10, method: "CASH" } as never, w.userId),
    );
    expect(await out(w, id)).toEqual(YES);
    await receive(w, id);
    expect(await stock(w)).toBe(46);
    expect(await out(w, id)).toEqual(NO);
  });

  it("D-6 voided after the step, or no product line left: nothing said", async () => {
    const w = await seedWorld("d6");
    const id = await putBack(w);
    await inTenant(w, () =>
      bills.update(id, { items: [{ description: "Freight", qty: 1, unitCost: 2 }] } as never),
    );
    expect(await out(w, id)).toEqual(NO);
    const v = await seedWorld("d6v");
    const voided = await putBack(v);
    await inTenant(v, () => bills.voidBill(voided, v.userId, "entered twice"));
    expect(await out(v, voided)).toEqual(NO);
  });

  it("D-7 a page reads the log once, and not at all when no bill can qualify", async () => {
    const w = await seedWorld("d7");
    const back: string[] = [];
    for (let i = 0; i < 20; i++) {
      const id = await createBill(w, 1);
      await receive(w, id);
      if (i < 2) {
        await revert(w, id);
        back.push(id);
      }
    }
    const spy = jest.spyOn(prisma.auditLog, "findMany");
    const page: any = await inTenant(w, () => bills.findAll(undefined, undefined));
    expect(
      page.data
        .filter((b: any) => b.takenOutOfStock)
        .map((b: any) => b.id)
        .sort(),
    ).toEqual(back.sort());
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockClear();
    await inTenant(w, () => bills.findAll(undefined, "RECEIVED"));
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("D-8 another business's log row for the same bill is not read", async () => {
    const w = await seedWorld("d8");
    const foreign = await seedWorld("d8b");
    const id = await createBill(w, 5);
    await prisma.auditLog.create({
      data: {
        tenantId: foreign.tenantId,
        action: "supplier-bill.reverted",
        entityType: "VendorBill",
        entityId: id,
      },
    });
    expect(await out(w, id)).toEqual(NO);
  });
});
