/**
 * B846 / SA-808 — vendor-bill revert against real Postgres: nothing deletes a StockMovement, the
 * reversal is a signed PURCHASE row paired by note, and a filed period never moves. The twin of
 * `vendor-bills.revert-appends.spec.ts` (R1-R5; R6 is the unit guard), the void sibling's V1-V3 and
 * SA-808b's 808b-V1..V5 (a void degrades, revert refuses naming void). Throwaway `qa-b846-*` tenants.
 *
 * Collected only by `jest.db.config.js` (`.db.spec.ts$`). Run with `npm run local:test:db`.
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
import { BILL_REVERTED_NOTE, billReceiptNote } from "../inventory/bill-revert";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN_SUFFIX = randomUUID().slice(0, 8);
let tenantSeq = 0;
const freshTenantSlug = (label: string): string => {
  tenantSeq += 1;
  return assertTestTenant(`qa-b846-${RUN_SUFFIX}-${tenantSeq}-${label}`, "bill-revert-appends");
};

/** The bill month is LAST month (a completed month, so a tobacco report may exist); today is open. */
const today = new Date();
const BILL_Y = today.getUTCMonth() === 0 ? today.getUTCFullYear() - 1 : today.getUTCFullYear();
const BILL_M = today.getUTCMonth() === 0 ? 12 : today.getUTCMonth(); // 1-12
const BILL_DATE = `${BILL_Y}-${String(BILL_M).padStart(2, "0")}-15`;
const MONTH_START = new Date(Date.UTC(BILL_Y, BILL_M - 1, 1));
const MONTH_END_EXCL = new Date(Date.UTC(BILL_Y, BILL_M, 1));
/** The month BEFORE the bill month: unfiled in R7 while the bill month is filed. */
const EARLIER_DATE = new Date(Date.UTC(BILL_Y, BILL_M - 2, 15)).toISOString().slice(0, 10);
const inBillMonth = (d: Date) => d >= MONTH_START && d < MONTH_END_EXCL;

describeDb("B846 bill revert appends — real Postgres", () => {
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
        await prisma.supplier.deleteMany({ where: { tenantId } });
        await prisma.user.deleteMany({ where: { tenantId } });
        await prisma.tenant.delete({ where: { id: tenantId } });
      })().catch((e: unknown) => {
        // eslint-disable-next-line no-console
        console.error(`bill-revert-appends cleanup failed for tenant ${tenantId}:`, e);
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
    const tenant = await prisma.tenant.create({ data: { slug, name: `Revert appends ${slug}` } });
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

  // `create()` ignores any caller-supplied bill number and assigns the next `BILL-YYYY-NNNN`
  // (vendor-bills.service.ts `nextBillNumber`), so a test that needs the number reads it back.
  async function createBill(w: World, qty: number, date = BILL_DATE) {
    const bill: any = await inTenant(w, () =>
      bills.create({
        supplierId: w.supplierId,
        billDate: date,
        items: [{ productId: w.productId, description: "Widget", qty, unitCost: 2 }],
      } as never),
    );
    return { id: bill.id as string, billNumber: bill.billNumber as string };
  }
  const receive = (w: World, id: string) =>
    inTenant(w, () => bills.receive(id, undefined, w.userId) as Promise<unknown>);
  async function receiveBill(w: World, qty: number, date = BILL_DATE) {
    const { id } = await createBill(w, qty, date);
    await receive(w, id);
    return id;
  }
  const revert = (w: World, id: string) =>
    inTenant(w, () => bills.revertToDraft(id, w.userId) as Promise<unknown>);
  const rereceive = async (w: World, id: string, qty: number) => {
    await inTenant(w, () =>
      bills.update(id, {
        items: [{ productId: w.productId, description: "Widget", qty, unitCost: 2 }],
      } as never),
    );
    await inTenant(w, () => bills.receive(id, undefined, w.userId));
  };

  const ledger = async (w: World) =>
    (
      await prisma.stockMovement.findMany({
        where: { productId: w.productId },
        orderBy: [{ effectiveAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      })
    ).map((m) => ({
      id: m.id,
      q: Number(m.quantity),
      notes: m.notes,
      effectiveAt: m.effectiveAt,
    }));
  const billMonthSum = async (w: World) =>
    (await ledger(w)).filter((r) => inBillMonth(r.effectiveAt)).reduce((t, r) => t + r.q, 0);
  const counter = async (w: World) =>
    Number((await prisma.product.findUniqueOrThrow({ where: { id: w.productId } })).currentStock);

  const fileTobaccoMonth = (w: World) =>
    prisma.tobaccoReport.create({
      data: {
        tenantId: w.tenantId,
        periodYear: BILL_Y,
        periodMonth: BILL_M,
        periodStart: MONTH_START,
        periodEnd: new Date(MONTH_END_EXCL.getTime() - 1),
        status: "GENERATED",
        rows: [],
      },
    });

  it("R1: a manual PURCHASE sharing the bill number survives the revert; one -Q reversal is appended", async () => {
    const w = await seedWorld("r1");
    // The bill exists first so the manual purchase can share its REAL number (create() assigns it).
    const { id, billNumber } = await createBill(w, 10);
    // L-220: the manual purchase goes through the production writer (it stamps tenantId through the
    // tenant transaction, writes the lot and moves the counter). Dated the month BEFORE the bill so
    // no later row triggers a cost replay — the ledger stays exactly the three rows asserted below.
    await inTenant(w, () =>
      inventory.recordPurchase(
        {
          productId: w.productId,
          quantity: 5,
          unitCost: 1,
          supplierId: w.supplierId,
          reference: billNumber,
          notes: "manual purchase",
          effectiveDate: EARLIER_DATE,
        } as never,
        w.userId,
      ),
    );

    await receive(w, id);
    await revert(w, id);

    const rows = await ledger(w);
    expect(rows.map((r) => r.q)).toEqual(expect.arrayContaining([5, 10, -10]));
    expect(rows).toHaveLength(3);
    expect(rows.find((r) => r.notes === "manual purchase")).toBeDefined();
    const receipt = rows.find((r) => r.notes === billReceiptNote(billNumber));
    expect(receipt).toBeDefined();
    const reversal = rows.find((r) => r.q === -10) as (typeof rows)[number];
    expect(reversal.notes).toBe(`${BILL_REVERTED_NOTE}${receipt?.id}`);
    expect(rows.reduce((t, r) => t + r.q, 0)).toBe(await counter(w)); // Σq == the counter
    // The manual lot shares the bill number; only the bill's own lot is reversed.
    const lots = await prisma.stockLot.findMany({ where: { productId: w.productId } });
    expect(lots.map((l) => [Number(l.qty), Number(l.remainingQty), l.reference, l.notes])).toEqual([
      [5, 5, billNumber, "manual purchase"],
    ]);
  });

  it("R2: unfiled bill month — receive Q, revert, re-receive Q': the month sums to Q' and history is kept", async () => {
    const w = await seedWorld("r2");
    const id = await receiveBill(w, 10);
    await revert(w, id);
    await rereceive(w, id, 8);

    expect(await billMonthSum(w)).toBe(8);
    expect((await ledger(w)).map((r) => r.q)).toEqual([10, -10, 8]);
    expect(await counter(w)).toBe(8);
  });

  it("R4: a second revert after the re-receive reverses only the re-received row", async () => {
    const w = await seedWorld("r4");
    const id = await receiveBill(w, 10);
    await revert(w, id);
    await rereceive(w, id, 8);
    await revert(w, id);

    const rows = await ledger(w);
    expect(rows.map((r) => r.q)).toEqual([10, -10, 8, -8]);
    expect(rows[3].notes).toBe(`${BILL_REVERTED_NOTE}${rows[2].id}`);
    expect(await counter(w)).toBe(0);
  });

  it("R3: a GENERATED tobacco report for the bill month — the revert is dated now, the filed month is unchanged", async () => {
    const w = await seedWorld("r3", "tobacco");
    const id = await receiveBill(w, 10);
    await fileTobaccoMonth(w);

    await revert(w, id);

    const rows = await ledger(w);
    expect(await billMonthSum(w)).toBe(10); // live == what was filed
    const reversal = rows.find((r) => r.q === -10) as (typeof rows)[number];
    expect(inBillMonth(reversal.effectiveAt)).toBe(false);
    expect(reversal.notes).toContain("(filed through ");
    await rereceive(w, id, 8);
    expect(await billMonthSum(w)).toBe(10);
    const fresh = await ledger(w);
    expect(fresh.map((r) => r.q)).toEqual(expect.arrayContaining([10, -10, 8]));
    expect(fresh).toHaveLength(3);
    expect(fresh.reduce((t, r) => t + r.q, 0)).toBe(await counter(w));
  });

  it("R5: a LOCKED RegulatedFiling for the tracked category behaves as R3", async () => {
    const w = await seedWorld("r5", "tracked");
    const id = await receiveBill(w, 10);
    await prisma.regulatedFiling.create({
      data: {
        tenantId: w.tenantId,
        trackedCategoryId: w.categoryId as string,
        reportTemplate: "GENERIC",
        cadence: "MONTHLY",
        periodKey: `${BILL_Y}-${String(BILL_M).padStart(2, "0")}`,
        periodStart: MONTH_START,
        periodEnd: MONTH_END_EXCL,
        status: "LOCKED",
        lockedAt: new Date(),
        rows: [],
      },
    });

    await revert(w, id);

    expect(await billMonthSum(w)).toBe(10);
    const reversal = (await ledger(w)).find((r) => r.q === -10) as { effectiveAt: Date };
    expect(inBillMonth(reversal.effectiveAt)).toBe(false);
  });

  it("R7: an earlier UNFILED month's bill, bill month FILED — the revert is dated now and the filed month's ending stock holds", async () => {
    const w = await seedWorld("r7", "tobacco");
    const id = await receiveBill(w, 10, EARLIER_DATE);
    await fileTobaccoMonth(w);
    const endingStock = async () =>
      (await counter(w)) -
      (await ledger(w)).filter((r) => r.effectiveAt >= MONTH_END_EXCL).reduce((t, r) => t + r.q, 0);
    const filedEnding = await endingStock();

    await revert(w, id);

    const reversal = (await ledger(w)).find((r) => r.q === -10) as {
      effectiveAt: Date;
      notes: string | null;
    };
    expect(reversal.effectiveAt >= MONTH_END_EXCL).toBe(true);
    expect(reversal.notes).toContain("(filed through ");
    expect(await endingStock()).toBe(filedEnding);
  });

  it("a FAILED month before the latest filed one is closed; a FAILED month after it stays open", async () => {
    const w = await seedWorld("failed", "tobacco");
    const id = await receiveBill(w, 10);
    // bill month: FAILED, earlier month GENERATED => the bill month is after the latest filed one
    await prisma.tobaccoReport.create({
      data: {
        tenantId: w.tenantId,
        periodYear: BILL_Y,
        periodMonth: BILL_M,
        periodStart: MONTH_START,
        periodEnd: new Date(MONTH_END_EXCL.getTime() - 1),
        status: "FAILED",
        rows: [],
      },
    });
    await prisma.tobaccoReport.create({
      data: {
        tenantId: w.tenantId,
        periodYear: new Date(Date.UTC(BILL_Y, BILL_M - 2, 1)).getUTCFullYear(),
        periodMonth: new Date(Date.UTC(BILL_Y, BILL_M - 2, 1)).getUTCMonth() + 1,
        periodStart: new Date(Date.UTC(BILL_Y, BILL_M - 2, 1)),
        periodEnd: new Date(MONTH_START.getTime() - 1),
        status: "GENERATED",
        rows: [],
      },
    });

    await revert(w, id);

    const reversal = (await ledger(w)).find((r) => r.q === -10) as { effectiveAt: Date };
    expect(inBillMonth(reversal.effectiveAt)).toBe(true); // open: dated at the original
  });

  it("a FAILED earlier month is closed once a later month is filed: dated now", async () => {
    const w = await seedWorld("failed-before", "tobacco");
    const id = await receiveBill(w, 10, EARLIER_DATE);
    const earlierStart = new Date(Date.UTC(BILL_Y, BILL_M - 2, 1));
    await prisma.tobaccoReport.create({
      data: {
        tenantId: w.tenantId,
        periodYear: earlierStart.getUTCFullYear(),
        periodMonth: earlierStart.getUTCMonth() + 1,
        periodStart: earlierStart,
        periodEnd: new Date(MONTH_START.getTime() - 1),
        status: "FAILED",
        rows: [],
      },
    });
    await fileTobaccoMonth(w); // the later month is GENERATED

    await revert(w, id);

    const reversal = (await ledger(w)).find((r) => r.q === -10) as { effectiveAt: Date };
    expect(reversal.effectiveAt >= MONTH_END_EXCL).toBe(true);
  });

  // ─── B846 sibling: voidBill appends the same PURCHASE reversal (V1-V3; V4-V5 are unit guards) ───
  const voidIt = (w: World, id: string) =>
    inTenant(w, () => bills.voidBill(id, w.userId) as Promise<unknown>);
  const purchaseSumOfBillMonth = async (w: World) =>
    (
      await prisma.stockMovement.findMany({
        where: { productId: w.productId, type: "PURCHASE" },
      })
    )
      .filter((m) => inBillMonth(m.effectiveAt))
      .reduce((t, m) => t + Number(m.quantity), 0);

  it("V1: void of an unfiled bill month's bill — one -Q PURCHASE at the original date, the month's purchases 0, no ADJUSTMENT", async () => {
    const w = await seedWorld("v1", "tobacco");
    const id = await receiveBill(w, 10);
    expect(await purchaseSumOfBillMonth(w)).toBe(10);

    await voidIt(w, id);

    const rows = await prisma.stockMovement.findMany({ where: { productId: w.productId } });
    expect(rows.filter((r) => r.type === "ADJUSTMENT")).toHaveLength(0);
    expect(rows.map((r) => Number(r.quantity)).sort((a, b) => a - b)).toEqual([-10, 10]);
    const receipt = rows.find((r) => Number(r.quantity) === 10) as (typeof rows)[number];
    const reversal = rows.find((r) => Number(r.quantity) === -10) as (typeof rows)[number];
    expect(reversal.type).toBe("PURCHASE");
    expect(reversal.notes).toBe(`${BILL_REVERTED_NOTE}${receipt.id}`);
    expect(reversal.effectiveAt).toEqual(receipt.effectiveAt);
    expect(await purchaseSumOfBillMonth(w)).toBe(0);
    expect(await counter(w)).toBe(0);
    expect((await prisma.vendorBill.findUniqueOrThrow({ where: { id } })).status).toBe("VOID");
  });

  it("V2: a GENERATED tobacco report for the bill month — the void is dated now, the filed month is unchanged", async () => {
    const w = await seedWorld("v2", "tobacco");
    const id = await receiveBill(w, 10);
    await fileTobaccoMonth(w);

    await voidIt(w, id);

    expect(await purchaseSumOfBillMonth(w)).toBe(10); // live == what was filed
    const reversal = (await prisma.stockMovement.findFirstOrThrow({
      where: { productId: w.productId, quantity: -10 },
    })) as { type: string; effectiveAt: Date; notes: string | null };
    expect(reversal.type).toBe("PURCHASE");
    expect(inBillMonth(reversal.effectiveAt)).toBe(false);
    expect(reversal.notes).toContain("(filed through ");
    expect(await counter(w)).toBe(0);
  });

  it("V3: a manual PURCHASE sharing the bill number (row and lot) survives the void", async () => {
    const w = await seedWorld("v3", "tobacco");
    // As R1: the bill exists first so the manual purchase can share its REAL number, written by the
    // production writer (L-220) the month before so no cost replay adds rows.
    const { id, billNumber } = await createBill(w, 10);
    await inTenant(w, () =>
      inventory.recordPurchase(
        {
          productId: w.productId,
          quantity: 5,
          unitCost: 1,
          supplierId: w.supplierId,
          reference: billNumber,
          notes: "manual purchase",
          effectiveDate: EARLIER_DATE,
        } as never,
        w.userId,
      ),
    );
    await receive(w, id);

    await voidIt(w, id);

    const rows = await ledger(w);
    expect(rows.find((r) => r.notes === "manual purchase")).toBeDefined();
    expect(rows.map((r) => r.q).sort((a, b) => a - b)).toEqual([-10, 5, 10]);
    expect(await purchaseSumOfBillMonth(w)).toBe(0); // only the bill's pair left the month
    expect(rows.reduce((t, r) => t + r.q, 0)).toBe(await counter(w)); // Σq == the counter
    expect(await counter(w)).toBe(5);
    const lots = await prisma.stockLot.findMany({ where: { productId: w.productId } });
    expect(lots.map((l) => [Number(l.qty), Number(l.remainingQty), l.reference, l.notes])).toEqual([
      [5, 5, billNumber, "manual purchase"],
    ]);
  });

  // ─── SA-808b: a void degrades (808b-V1, V2), an excess is refused (V3), revert names void (V4) ───
  /** A legacy received bill: the counter and the lot hold the stock, but no PURCHASE row exists. */
  async function legacyReceivedBill(w: World, qty: number) {
    const { id, billNumber } = await createBill(w, qty);
    await prisma.vendorBill.update({
      where: { id },
      data: {
        status: "RECEIVED",
        receivedDate: new Date(`${BILL_DATE}T12:00:00.000Z`),
        items: { updateMany: { where: {}, data: { qtyReceived: qty } } },
      },
    });
    await inTenant(w, () =>
      prisma.stockLot.create({
        data: {
          tenantId: w.tenantId,
          productId: w.productId,
          reference: billNumber,
          qty,
          remainingQty: qty,
          unitCost: 2,
          purchaseDate: new Date(`${BILL_DATE}T00:00:00.000Z`),
        },
      }),
    );
    await prisma.product.update({
      where: { id: w.productId },
      data: { currentStock: qty, averageCost: 2 },
    });
    return { id, billNumber };
  }
  const setReceiptQty = (w: World, qty: number) =>
    prisma.$executeRaw`UPDATE "StockMovement" SET quantity = ${qty} WHERE "productId" = ${w.productId} AND type = 'PURCHASE' AND quantity > 0`;

  it("808b-V1: a legacy bill with no receipt row voids — ADJUSTMENT -Q dated now, purchases unchanged, audit row, lot gone", async () => {
    const w = await seedWorld("b1", "tobacco");
    const { id, billNumber } = await legacyReceivedBill(w, 10);

    const out = (await voidIt(w, id)) as { status: string; gapsDetected: unknown[] };

    expect(out.status).toBe("VOID");
    expect(out.gapsDetected).toEqual([expect.objectContaining({ noReceiptQty: 10 })]);
    const rows = await prisma.stockMovement.findMany({ where: { productId: w.productId } });
    expect(rows.map((r) => [r.type, Number(r.quantity)])).toEqual([["ADJUSTMENT", -10]]);
    expect(inBillMonth(rows[0].effectiveAt)).toBe(false); // dated now
    expect(rows[0].notes).toContain(billNumber);
    expect(rows[0].notes).toContain("had no receipt record");
    expect(await purchaseSumOfBillMonth(w)).toBe(0);
    expect(await counter(w)).toBe(0);
    expect(await prisma.stockLot.count({ where: { productId: w.productId } })).toBe(0);
    const audit = await prisma.auditLog.findMany({ where: { tenantId: w.tenantId, entityId: id } });
    // W-1504 PR-4: the void writes its own row beside the degraded one.
    expect(audit.map((a) => a.action).sort()).toEqual([
      "supplier-bill.voided",
      "vendor-bill.void-without-receipt",
    ]);
  });

  it("808b-V2: a PAID bill with half its rows missing — half -PURCHASE at the original date, half ADJUSTMENT now", async () => {
    const w = await seedWorld("b2", "tobacco");
    // On-account credit the bill draws at create() (a BillPayment linked to the credit).
    const credit = await prisma.supplierCredit.create({
      data: {
        tenantId: w.tenantId,
        supplierId: w.supplierId,
        amount: 8,
        balance: 8,
        method: "CASH",
      },
    });
    const id = await receiveBill(w, 10);
    expect(
      Number((await prisma.supplierCredit.findUniqueOrThrow({ where: { id: credit.id } })).balance),
    ).toBe(0);
    await setReceiptQty(w, 5); // the other 5 were never recorded
    await prisma.vendorBill.update({ where: { id }, data: { status: "PAID" } });

    await voidIt(w, id);

    // the supplier credit came back in the DB, and the bill's draw is gone
    expect(
      Number((await prisma.supplierCredit.findUniqueOrThrow({ where: { id: credit.id } })).balance),
    ).toBe(8);
    expect(await prisma.billPayment.count({ where: { vendorBillId: id } })).toBe(0);

    const rows = await prisma.stockMovement.findMany({ where: { productId: w.productId } });
    const receipt = rows.find((r) => Number(r.quantity) === 5) as (typeof rows)[number];
    const reversal = rows.find((r) => r.type === "PURCHASE" && Number(r.quantity) === -5);
    const adjustment = rows.find((r) => r.type === "ADJUSTMENT");
    expect(reversal?.effectiveAt).toEqual(receipt.effectiveAt);
    expect(Number(adjustment?.quantity)).toBe(-5);
    expect(inBillMonth(adjustment?.effectiveAt as Date)).toBe(false);
    expect(await purchaseSumOfBillMonth(w)).toBe(0);
    expect(await counter(w)).toBe(0);
    expect((await prisma.vendorBill.findUniqueOrThrow({ where: { id } })).status).toBe("VOID");
  });

  it("808c-V7: an excess is refused 409 for void and revert with the repair copy; each refusal leaves one ledger-excess row after the rollback", async () => {
    const w = await seedWorld("b3");
    const id = await receiveBill(w, 10);
    await setReceiptQty(w, 12);

    for (const [run, verb] of [
      [() => voidIt(w, id), "voided"],
      [() => revert(w, id), "reverted"],
    ] as const) {
      await expect(run()).rejects.toMatchObject({
        response: {
          code: "INVENTORY_LEDGER_GAP",
          message: expect.stringContaining(
            `stock records show more received than this bill, so it can't be ${verb} here. We've flagged it for a repair.`,
          ),
        },
      });
    }
    expect(await prisma.stockMovement.count({ where: { productId: w.productId } })).toBe(1);
    expect((await prisma.vendorBill.findUniqueOrThrow({ where: { id } })).status).toBe("RECEIVED");
    const flags = await prisma.auditLog.findMany({
      where: { entityId: id, action: "vendor-bill.ledger-excess" },
      orderBy: { createdAt: "asc" },
    });
    expect(flags.map((f) => f.meta)).toEqual([
      expect.objectContaining({
        productId: w.productId,
        posted: "12",
        received: "10",
        action: "voided",
      }),
      expect.objectContaining({
        productId: w.productId,
        posted: "12",
        received: "10",
        action: "reverted to draft",
      }),
    ]);
  });

  it("808b-V4 (guard): revert on 808b-V1's bill is refused 409 with the message that names void", async () => {
    const w = await seedWorld("b4");
    const { id } = await legacyReceivedBill(w, 10);

    await expect(revert(w, id)).rejects.toMatchObject({
      response: {
        code: "INVENTORY_LEDGER_GAP",
        message: expect.stringContaining(
          "stock records for this bill don't match what was received, so it can't go back to draft. Void the bill and enter it again.",
        ),
      },
    });
    expect(await prisma.stockMovement.count({ where: { productId: w.productId } })).toBe(0);
  });

  // The DB does not force row order, so the uuid tiebreak on a createdAt tie is pinned here: after
  // the receive, the two receipt rows get fixed ids in each order, making the old per-line split a
  // deterministic red. (StockMovement has no inbound FKs; resolvedMovementId is a plain string.)
  it.each([
    ["revert", "5-row first", [5, 3]],
    ["revert", "3-row first", [3, 5]],
    ["void", "5-row first", [5, 3]],
    ["void", "3-row first", [3, 5]],
  ] as const)(
    "V5 (SA-808b item 3): a two-line, one-product bill — %s, %s on the uuid tiebreak",
    async (mode, _label, qtyOrder) => {
      const w = await seedWorld(`v5-${mode}-${qtyOrder[0]}`);
      const bill: any = await inTenant(w, () =>
        bills.create({
          supplierId: w.supplierId,
          billDate: BILL_DATE,
          items: [
            { productId: w.productId, description: "Widget", qty: 5, unitCost: 2 },
            { productId: w.productId, description: "Widget", qty: 3, unitCost: 3 },
          ],
        } as never),
      );
      await inTenant(w, () => bills.receive(bill.id, undefined, w.userId));
      const created = await prisma.stockMovement.findMany({ where: { productId: w.productId } });
      expect(created).toHaveLength(2);
      // The two rows share effectiveAt (the bill date) but NOT necessarily createdAt: Prisma sets
      // `@default(now())` per create call, so the rows can differ by a millisecond and createdAt,
      // not the uuid, would decide the order. Force the createdAt tie, then pin the uuid order.
      expect(new Set(created.map((r) => r.effectiveAt.getTime())).size).toBe(1);
      // Distinct per run and case (ids are table-global; a crashed run leaves its rows behind): the
      // first group is the run's hex suffix, the last digits carry the mode, the case, the rank.
      const m = mode === "revert" ? 1 : 2;
      const fixed = [1, 2].map(
        (rank) => `${RUN_SUFFIX}-0000-4000-8000-000000000${m}${qtyOrder[0]}${rank}`,
      );
      for (const [i, q] of qtyOrder.entries()) {
        const row = created.find((r) => Number(r.quantity) === q) as (typeof created)[number];
        await prisma.$executeRaw`UPDATE "StockMovement" SET id = ${fixed[i]}, "createdAt" = (SELECT MIN("createdAt") FROM "StockMovement" WHERE "productId" = ${w.productId}) WHERE id = ${row.id}`;
      }
      const tied = await prisma.stockMovement.findMany({ where: { productId: w.productId } });
      expect(new Set(tied.map((r) => r.createdAt.getTime())).size).toBe(1);
      const pinned = await ledger(w);
      expect(pinned.map((r) => r.q)).toEqual([...qtyOrder]);

      await (mode === "revert" ? revert(w, bill.id) : voidIt(w, bill.id));

      const rows = await ledger(w);
      expect(rows.map((r) => r.q).sort((a, b) => a - b)).toEqual(
        [-5, -3, 3, 5].sort((a, b) => a - b),
      );
      expect(await counter(w)).toBe(0);
      // no shortfall, so no ADJUSTMENT and no degraded-void audit row
      expect(
        await prisma.stockMovement.count({ where: { productId: w.productId, type: "ADJUSTMENT" } }),
      ).toBe(0);
      expect(
        await prisma.auditLog.count({
          where: { tenantId: w.tenantId, action: "vendor-bill.void-without-receipt" },
        }),
      ).toBe(0);
    },
  );
});
