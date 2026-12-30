/**
 * W-3323 on real Postgres: supplier credit pays a bill without moving its stored status, so the list's
 * status filter reads the amounts. Collected only by `jest.db.config.js`. Throwaway `qa-w3323-*` tenants.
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

describeDb("the status filter of supplier bills reads the amounts", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let bills: VendorBillsService;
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
  });

  afterAll(async () => {
    for (const tenantId of createdTenantIds) {
      const mine = { where: { tenantId } };
      const bill = { vendorBill: { tenantId } };
      // eslint-disable-next-line no-await-in-loop
      await (async () => {
        await prisma.billPayment.deleteMany({ where: bill });
        await prisma.vendorBillItem.deleteMany({ where: bill });
        await prisma.vendorBill.deleteMany(mine);
        await prisma.auditLog.deleteMany(mine);
        await prisma.stockLot.deleteMany(mine);
        await prisma.stockMovement.deleteMany(mine);
        await prisma.product.deleteMany(mine);
        await prisma.supplierCredit.deleteMany(mine);
        await prisma.supplier.deleteMany(mine);
        await prisma.user.deleteMany(mine);
        await prisma.tenant.delete({ where: { id: tenantId } });
      })().catch((e: unknown) => {
        // eslint-disable-next-line no-console
        console.error(`w3323 cleanup failed for tenant ${tenantId}:`, e);
      });
    }
    await prisma?.$disconnect();
  });

  async function world(label: string) {
    const slug = assertTestTenant(`qa-w3323-${randomUUID().slice(0, 8)}-${label}`, "w3323");
    const tenant = await prisma.tenant.create({ data: { slug, name: slug } });
    const tenantId: string = tenant.id;
    createdTenantIds.push(tenantId);
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "OPERATOR", tenantId },
    });
    const supplier = await prisma.supplier.create({ data: { name: "Acme Supply", tenantId } });
    const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
      tenantCtx.run(tenantId, fn) as Promise<T>;
    /** The bill numbers a filter finds, and that its count agrees with its rows. */
    const list = async (status?: string, search?: string, needsMapping?: boolean) => {
      const r = await inTenant(() =>
        bills.findAll(supplier.id, status, undefined, undefined, search, 1, 20, needsMapping),
      );
      expect(r.meta.total).toBe(r.data.length);
      return r.data.map((b: { billNumber: string }) => b.billNumber).sort();
    };
    return { tenantId, userId: user.id, supplierId: supplier.id, inTenant, list };
  }

  it("a received bill that waiting credit paid is under Paid, and back to draft still works", async () => {
    const w = await world("credit");
    const { tenantId, supplierId } = w;
    const product = await prisma.product.create({
      data: {
        name: "Acme Bag",
        unit: "piece",
        sku: "W3323",
        pricePerUnit: 20,
        currentStock: 0,
        tenantId,
      },
    });
    await prisma.supplierCredit.create({
      data: { supplierId, amount: 100, balance: 100, method: "CHECK", tenantId },
    });
    const made: any = await w.inTenant(() =>
      bills.create(
        {
          supplierId,
          billDate: "2026-12-01",
          items: [{ productId: product.id, description: "Acme Bag", qty: 10, unitCost: 10 }],
        } as never,
        w.userId,
      ),
    );
    expect(await w.list("DRAFT")).toEqual([made.billNumber]);
    expect(await w.list("PAID")).toEqual([]);

    await w.inTenant(() => bills.receive(made.id, undefined, w.userId));
    const stored = await prisma.vendorBill.findUniqueOrThrow({ where: { id: made.id } });
    expect([stored.status, Number(stored.totalOwed), Number(stored.totalPaid)]).toEqual([
      "RECEIVED",
      100,
      100,
    ]);
    expect({ paid: await w.list("PAID"), received: await w.list("RECEIVED") }).toEqual({
      paid: [made.billNumber],
      received: [],
    });

    await w.inTenant(() => bills.revertToDraft(made.id, w.userId));
    expect(await w.list("DRAFT")).toEqual([made.billNumber]);
    expect(await w.list("PAID")).toEqual([]);
  });

  it("every state lands under one status, with search and needs-mapping as before", async () => {
    const w = await world("table");
    const { tenantId, supplierId } = w;
    const rows: Array<[string, any, number, number]> = [
      ["A-credit-all", "RECEIVED", 100, 100],
      ["B-credit-more", "RECEIVED", 100, 120],
      ["C-credit-part", "RECEIVED", 100, 99.99],
      ["D-unpaid", "RECEIVED", 100, 0],
      ["E-zero", "RECEIVED", 0, 0],
      ["F-part-received-paid", "PARTIAL", 100, 100],
      ["G-part-paid", "PARTIAL", 100, 40],
      ["H-draft-paid", "DRAFT", 100, 100],
      ["I-paid", "PAID", 100, 100],
      ["J-void", "VOID", 100, 100],
    ];
    await prisma.vendorBill.createMany({
      data: rows.map(([billNumber, status, totalOwed, totalPaid]) => ({
        billNumber,
        status,
        totalOwed,
        totalPaid,
        supplierId,
        tenantId,
        billDate: new Date("2026-12-01T00:00:00.000Z"),
      })),
    });
    const found: Record<string, string> = {};
    for (const s of ["PAID", "RECEIVED", "PARTIAL", "DRAFT", "VOID"])
      // eslint-disable-next-line no-await-in-loop
      found[s] = (await w.list(s)).map((n: string) => n[0]).join("");
    expect(found).toEqual({ PAID: "ABFI", RECEIVED: "CDE", PARTIAL: "G", DRAFT: "H", VOID: "J" });
    expect(await w.list()).toHaveLength(rows.length);
    expect(await w.list("PAID", "credit")).toEqual(["A-credit-all", "B-credit-more"]);
    expect(await w.list("RECEIVED", "credit")).toEqual(["C-credit-part"]);
    expect(await w.list("PAID", undefined, true)).toEqual(["H-draft-paid"]);
  });
});
