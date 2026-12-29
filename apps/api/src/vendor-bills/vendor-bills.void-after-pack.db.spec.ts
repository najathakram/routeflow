/**
 * SA-1093 Rule 2, W-867 (real Postgres, throwaway `qa-*` tenants): a bill's void after a Boxes answer takes out everything
 * the bill brought in, in today's pieces. Rows V-1 to V-13. With factor 1 the void writes what it wrote before.
 *
 * Collected only by `jest.db.config.js`; `requireLocalDatabaseUrl()` refuses any non-local host.
 */
import { MovementType, Prisma } from "@prisma/client";
import { Test, TestingModule } from "@nestjs/testing";
import { randomUUID } from "crypto";
import {
  describeDb,
  requireLocalDatabaseUrl,
  waitForBlockedSession,
} from "../common/testing/db-spec";
import { DuplicateMatchService } from "../import/duplicate-match.service";
import { ProductAliasService } from "../import/product-alias.service";
import { InventoryService } from "../inventory/inventory.service";
import { foldStory } from "../inventory/ledger-story";
import { applyStockMovements } from "../inventory/stock-movements";
import { PlatformConfigService } from "../platform-admin/platform-config.service";
import { PrismaService } from "../prisma/prisma.service";
import { applyPackIntroduction } from "../products/pack-intro-apply";
import { packIntrosOf } from "../products/pack-intro-undo";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { StorageService } from "../storage/storage.service";
import { SettingsController } from "../system-config/settings.controller";
import { SystemConfigService } from "../system-config/system-config.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { VendorBillsService } from "./vendor-bills.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let seq = 0;

const today = new Date();
const BILL_Y = today.getUTCMonth() === 0 ? today.getUTCFullYear() - 1 : today.getUTCFullYear();
const BILL_M = today.getUTCMonth() === 0 ? 12 : today.getUTCMonth();
const BILL_DATE = `${BILL_Y}-${String(BILL_M).padStart(2, "0")}-15`;
const MONTH_START = new Date(Date.UTC(BILL_Y, BILL_M - 1, 1));
const MONTH_END_EXCL = new Date(Date.UTC(BILL_Y, BILL_M, 1));

describeDb("SA-1093: a bill's void after a Boxes answer", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let bills: VendorBillsService;
  let inventory: InventoryService;
  const tenantIds: string[] = [];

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
    for (const tenantId of tenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await (async () => {
        const vb = await prisma.vendorBill.findMany({ where: { tenantId }, select: { id: true } });
        await prisma.vendorBillItem.deleteMany({
          where: { vendorBillId: { in: vb.map((b) => b.id) } },
        });
        await prisma.vendorBill.deleteMany({ where: { tenantId } });
        await prisma.auditLog.deleteMany({ where: { tenantId } });
        await prisma.tobaccoReport.deleteMany({ where: { tenantId } });
        await prisma.stockLot.deleteMany({ where: { tenantId } });
        await prisma.stockMovement.deleteMany({ where: { tenantId } });
        await prisma.product.deleteMany({ where: { tenantId } });
        await prisma.supplier.deleteMany({ where: { tenantId } });
        await prisma.user.deleteMany({ where: { tenantId } });
        await prisma.tenant.delete({ where: { id: tenantId } });
      })().catch((e: unknown) => {
        // eslint-disable-next-line no-console
        console.error(`void-after-pack cleanup failed for tenant ${tenantId}:`, e);
      });
    }
    await prisma.$disconnect();
  });

  interface World {
    tenantId: string;
    userId: string;
    supplierId: string;
    productId: string;
  }

  async function seedWorld(label: string, product: Record<string, unknown> = {}): Promise<World> {
    seq += 1;
    const slug = assertTestTenant(
      `qa-voidpack-${RUN}-${seq}-${label}`,
      "void-after-pack.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: slug } });
    tenantIds.push(tenant.id);
    const user = await prisma.user.create({
      data: {
        email: `${slug}@example.invalid`,
        username: slug,
        role: "OPERATOR",
        tenantId: tenant.id,
      },
    });
    const supplier = await prisma.supplier.create({
      data: { name: `Acme ${slug}`, tenantId: tenant.id },
    });
    const p = await prisma.product.create({
      data: {
        name: `Widget ${slug}`,
        unit: "ea",
        pricePerUnit: 10,
        currentStock: 0,
        costingMethod: "AVCO",
        tenantId: tenant.id,
        ...product,
      } as any,
    });
    return { tenantId: tenant.id, userId: user.id, supplierId: supplier.id, productId: p.id };
  }

  const inTenant = <T>(w: World, fn: () => Promise<T>) => tenantCtx.run(w.tenantId, fn);

  /** No date: its stock counts from the moment it's received. */
  async function createBill(
    w: World,
    qty: number,
    unitCost: number,
    date: string | null = BILL_DATE,
    packSize?: number,
  ) {
    const bill: any = await inTenant(w, () =>
      bills.create({
        supplierId: w.supplierId,
        ...(date ? { billDate: date } : {}),
        items: [{ productId: w.productId, description: "Widget", qty, unitCost, packSize }],
      } as never),
    );
    return { id: bill.id as string, billNumber: bill.billNumber as string };
  }
  async function receivedBill(
    w: World,
    qty: number,
    unitCost: number,
    date: string | null = BILL_DATE,
    packSize?: number,
  ) {
    const bill = await createBill(w, qty, unitCost, date, packSize);
    await inTenant(w, () => bills.receive(bill.id, undefined, w.userId) as Promise<unknown>);
    return bill;
  }
  /** A legacy received bill: the counter and the lot hold the stock, but no PURCHASE row exists. */
  async function legacyReceivedBill(w: World, qty: number, lots = 1) {
    const bill = await createBill(w, qty, 2);
    await prisma.vendorBill.update({
      where: { id: bill.id },
      data: {
        status: "RECEIVED",
        receivedDate: new Date(`${BILL_DATE}T12:00:00.000Z`),
        items: { updateMany: { where: {}, data: { qtyReceived: qty } } },
      },
    });
    for (let i = 0; i < lots; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await prisma.stockLot.create({
        data: {
          tenantId: w.tenantId,
          productId: w.productId,
          reference: bill.billNumber,
          qty,
          remainingQty: qty,
          unitCost: 2,
          purchaseDate: new Date(`${BILL_DATE}T00:00:00.000Z`),
        },
      });
    }
    await prisma.product.update({
      where: { id: w.productId },
      data: { currentStock: qty, averageCost: 2 },
    });
    return bill;
  }
  const answer = (
    w: World,
    to: number,
    reading: "box" | "piece" = "box",
    from: number | null = null,
    whileOpen?: () => Promise<void>,
    costAnswer?: "box" | "piece",
  ) =>
    inTenant(w, () =>
      prisma.tenantTransaction(async (tx) => {
        const data: Record<string, unknown> = { unitsPerBox: to };
        await applyPackIntroduction(tx as any, {
          tenantId: w.tenantId,
          productId: w.productId,
          from,
          to,
          reading,
          costAnswer,
          mayPinCost: true,
          data,
          actorId: null,
        });
        await tx.product.update({ where: { id: w.productId }, data });
        await whileOpen?.();
      }),
    );
  const fileMonth = (w: World) =>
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
  const sell = (w: World, qty: number) =>
    inTenant(w, () =>
      prisma.tenantTransaction((tx) =>
        applyStockMovements(tx as any, w.tenantId, [
          {
            productId: w.productId,
            type: MovementType.SALE,
            quantity: -qty,
            average: "keep",
            reference: "acme-sale",
          },
        ]),
      ),
    );
  const voidIt = (w: World, id: string) =>
    inTenant(w, () => bills.voidBill(id, w.userId) as Promise<any>);

  const product = (w: World) => prisma.product.findUniqueOrThrow({ where: { id: w.productId } });
  const stock = async (w: World) => Number((await product(w)).currentStock);
  const average = async (w: World) => Number((await product(w)).averageCost);
  const lots = (w: World) =>
    prisma.stockLot.findMany({ where: { productId: w.productId }, orderBy: { qty: "asc" } });
  const movements = (w: World, reference: string) =>
    prisma.stockMovement.findMany({
      where: { productId: w.productId, reference },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
  /** The rows the void wrote: everything carrying the bill number but the receipt itself. */
  const voidRows = async (w: World, billNumber: string) =>
    (await movements(w, billNumber))
      .filter((m) => !(m.type === MovementType.PURCHASE && Number(m.quantity) > 0))
      .map((m) => [m.type, Number(m.quantity), m.unitCost == null ? null : Number(m.unitCost)]);
  const replay = (w: World) =>
    inTenant(w, () =>
      prisma.tenantTransaction((tx) =>
        inventory.recomputeProductInTx(tx, w.productId, {
          throwOnGap: false,
          trigger: "spec",
          performedById: null,
        }),
      ),
    );
  const foldOf = async (w: World) => {
    const rows = await prisma.stockMovement.findMany({
      where: { productId: w.productId },
      orderBy: [{ effectiveAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    });
    const answers = await packIntrosOf(prisma as any, w.productId);
    return foldStory(rows, answers, { isStandard: false, averageCost: null });
  };

  /** Case A: bill 10 @ 2, Boxes x24. */
  async function caseA(label: string) {
    const w = await seedWorld(label);
    const bill = await receivedBill(w, 10, 2);
    await answer(w, 24);
    return { w, bill };
  }
  /** Case B: 5 @ 1 on hand, bill 10 @ 2, Boxes x24. */
  async function caseB(label: string) {
    const w = await seedWorld(label);
    await receivedBill(w, 5, 1);
    const bill = await receivedBill(w, 10, 2);
    await answer(w, 24);
    return { w, bill };
  }

  it("V-1: case A goes 240 to 0, the lot goes, and the rows are the pair, the remainder and the cost", async () => {
    const { w, bill } = await caseA("v1");
    expect(await stock(w)).toBe(240);

    const out = await voidIt(w, bill.id);

    expect(out.status).toBe("VOID");
    expect(await stock(w)).toBe(0);
    expect(await average(w)).toBe(0.0833);
    expect(await lots(w)).toHaveLength(0);
    expect(await voidRows(w, bill.billNumber)).toEqual([
      [MovementType.PURCHASE, -10, 2],
      [MovementType.ADJUSTMENT, -230, null],
      [MovementType.COST_BASIS, 0, 0.0833],
    ]);
  });

  it("V-2: case B goes to 120 at 0.0417, and the other bill's lot is untouched", async () => {
    const { w, bill } = await caseB("v2");
    expect(await stock(w)).toBe(360);

    await voidIt(w, bill.id);

    expect(await stock(w)).toBe(120);
    expect(await average(w)).toBe(0.0417);
    const left = await lots(w);
    expect(left.map((l) => [Number(l.qty), Number(l.remainingQty), Number(l.unitCost)])).toEqual([
      [120, 120, 0.0417],
    ]);
  });

  it("V-1 (SA-1093 G5): a void that arrives while the answer is open waits for it: 240 to 0", async () => {
    const w = await seedWorld("v1open");
    const bill = await receivedBill(w, 10, 2);

    let voiding: Promise<unknown> | undefined;
    await answer(w, 24, "box", null, async () => {
      voiding = voidIt(w, bill.id);
      await waitForBlockedSession(prisma);
    });
    await voiding;

    expect(await stock(w)).toBe(0);
    expect(await voidRows(w, bill.billNumber)).toEqual([
      [MovementType.PURCHASE, -10, 2],
      [MovementType.ADJUSTMENT, -230, null],
      [MovementType.COST_BASIS, 0, 0.0833],
    ]);
  });

  it("V-3: case A with 4 sold before the pack goes to -96", async () => {
    const w = await seedWorld("v3");
    const bill = await receivedBill(w, 10, 2);
    await sell(w, 4);
    await answer(w, 24);

    await voidIt(w, bill.id);

    expect(await stock(w)).toBe(-96);
    expect(await average(w)).toBe(0.0833);
  });

  it("V-4: case B with 48 pieces sold after the pack goes to 72 at 0.0417", async () => {
    const { w, bill } = await caseB("v4");
    await sell(w, 48);

    await voidIt(w, bill.id);

    expect(await stock(w)).toBe(72);
    expect(await average(w)).toBe(0.0417);
  });

  it.each([
    ["no pack", null],
    ["a Pieces answer", "piece"],
  ] as const)("V-5: %s writes exactly one pair row, and nothing more", async (name, reading) => {
    const w = await seedWorld(`v5${reading ?? "none"}`);
    const bill = await receivedBill(w, 10, 2);
    if (reading) await answer(w, 24, reading);

    await voidIt(w, bill.id);

    expect(await stock(w)).toBe(0);
    expect(await voidRows(w, bill.billNumber)).toEqual([[MovementType.PURCHASE, -10, 2]]);
  });

  // W-3360: 50 at 10 and 50 at 12, then Boxes x5 with what the cost was for.
  it.each([
    ["for a piece", "piece", 12, 10],
    ["for a box", "box", 2.4, 2],
    ["not asked", undefined, 2.4, 2],
  ] as const)(
    "V-14: the cost was %s (%s): voiding the first bill leaves 250 at %d, the second 250 at %d, both 0",
    async (name, costAnswer, firstGone, secondGone) => {
      const world = async (label: string) => {
        const w = await seedWorld(`v14${label}${costAnswer ?? "none"}`);
        const first = await receivedBill(w, 50, 10);
        const second = await receivedBill(w, 50, 12);
        await answer(w, 5, "box", null, undefined, costAnswer);
        expect(await stock(w)).toBe(500);
        return { w, first, second };
      };
      const a = await world("a");
      await voidIt(a.w, a.first.id);
      expect([await stock(a.w), await average(a.w)]).toEqual([250, firstGone]);
      const b = await world("b");
      await voidIt(b.w, b.second.id);
      expect([await stock(b.w), await average(b.w)]).toEqual([250, secondGone]);
      await voidIt(b.w, b.first.id);
      expect(await stock(b.w)).toBe(0);
    },
  );

  // W-3360: pieces@cost after each step. "Master" is the same story on master, run.
  describe("W-3458, W-3360, W-3520: a void, a put-back and a late receipt add no error of their own", () => {
    type Bill = { id: string; billNumber: string };
    type Story = (w: World, show: () => Promise<void>) => Promise<void>;
    const two = async (w: World, a = [50, 10], b = [50, 12]): Promise<[Bill, Bill]> => [
      await receivedBill(w, a[0], a[1]),
      await receivedBill(w, b[0], b[1]),
    ];
    const say = (w: World, stockAnswer: "box" | "piece", costAnswer?: "box" | "piece") =>
      answer(w, 5, stockAnswer, null, undefined, costAnswer);
    const boxed = async (w: World) => {
      const made = await two(w);
      await say(w, "box", "piece");
      return made;
    };
    const clearPack = (w: World) =>
      prisma.product.update({ where: { id: w.productId }, data: { unitsPerBox: null } });
    const corrected = async (w: World) => {
      const made = await two(w);
      await say(w, "box", "piece");
      await clearPack(w);
      await say(w, "piece", "box");
      return made;
    };
    const setCost = (w: World, unitCost: number) =>
      inTenant(w, () => inventory.setCostBasis(w.productId, { unitCost } as any, w.userId));
    const putBack = (w: World, id: string) =>
      inTenant(w, () => bills.revertToDraft(id, w.userId) as Promise<unknown>);
    const deleted = async (w: World, bill: Bill) => {
      await putBack(w, bill.id);
      await inTenant(w, () => bills.delete(bill.id, w.userId));
    };
    /** The draft line saved on the bill page. */
    const edit = (w: World, id: string, line: Record<string, number>) =>
      inTenant(w, async () => {
        const [old] = await prisma.vendorBillItem.findMany({ where: { vendorBillId: id } });
        const { qty, unitCost, packSize } = old;
        const was = {
          qty: Number(qty),
          unitCost: Number(unitCost),
          packSize: packSize ?? undefined,
        };
        const items = [
          { id: old.id, productId: w.productId, description: "Widget", ...was, ...line },
        ];
        await bills.update(id, { items }, w.userId);
      });
    const redate = (id: string, billDate: Date | null) =>
      prisma.vendorBill.update({ where: { id }, data: { billDate } });
    const receiveAgain = (w: World, id: string) =>
      inTenant(w, () => bills.receive(id, undefined, w.userId) as Promise<unknown>);

    /** One bill with a line per cost, 10 of each. */
    const tens = async (w: World, ...costs: number[]): Promise<Bill> => {
      const items = costs.map((unitCost) => ({
        productId: w.productId,
        description: "Widget",
        qty: 10,
        unitCost,
      }));
      const dto = { supplierId: w.supplierId, billDate: BILL_DATE, items };
      const made: any = await inTenant(w, () => bills.create(dto as never));
      await receiveAgain(w, made.id);
      return made;
    };
    const count = (w: World, quantity: number) => {
      const dto = { productId: w.productId, quantity, reason: "OTHER", notes: "Shelf count" };
      return inTenant(w, () => inventory.recordAdjustment(dto as any, w.userId));
    };
    const listDelete = async (w: World, bill: Bill) => {
      await putBack(w, bill.id);
      await inTenant(w, () => bills.bulkDelete([bill.id], w.userId));
    };
    const clearAll = async (w: World, bill: Bill) => {
      await putBack(w, bill.id);
      const door = new SettingsController({} as never, prisma, {} as never, {} as never);
      await inTenant(w, () => door.clearFinancialData({ confirmTenantId: w.tenantId }));
    };
    /** 10 at 4, 10 counted up, the bill gone through `door`: its number goes to 10 at 30, dated today. */
    const reused = async (w: World, door = deleted) => {
      const first = await tens(w, 4);
      await count(w, 10);
      await door(w, first);
      const next = await receivedBill(w, 10, 30, null);
      expect(next.billNumber).toBe(first.billNumber);
      return next;
    };
    const box2 = (w: World) => answer(w, 2, "box", null, undefined, "box");

    // prettier-ignore
    const STORIES: [string, string[], Story][] = [
      // Master 500@2.2, 250@2.4.
      ["One piece, corrected with Pieces and A box, first voided", ["500@2.2", "250@2.4"], async (w, show) => {
        const [first] = await corrected(w);
        await show();
        await voidIt(w, first.id);
      }],
      // Master 250@2.
      ["the same, second voided", ["250@2"], async (w) => {
        const [, second] = await corrected(w);
        await voidIt(w, second.id);
      }],
      // Master 1500@2.3333, 1250@2.4.
      ["the same, a later bill, first voided", ["1500@2.3333", "1250@2.4"], async (w, show) => {
        const [first] = await corrected(w);
        await receivedBill(w, 200, 12, null, 5);
        await show();
        await voidIt(w, first.id);
      }],
      // Master 500@2.2, 250@2.4.
      ["Pieces and A box, corrected with Boxes and One piece, first voided", ["500@2.2", "250@2.4"], async (w, show) => {
        const [first] = await two(w);
        await say(w, "piece", "box");
        await clearPack(w);
        await say(w, "box", "piece");
        await show();
        await voidIt(w, first.id);
      }],
      // Master 250@2.4.
      ["One piece, corrected with Set cost, first voided", ["250@2.4"], async (w) => {
        const [first] = await two(w);
        await say(w, "box", "piece");
        await setCost(w, 2.2);
        await voidIt(w, first.id);
      }],
      // Master 1250@2.4.
      ["the same, a later bill, first voided", ["1250@2.4"], async (w) => {
        const [first] = await two(w);
        await say(w, "box", "piece");
        await setCost(w, 2.2);
        await receivedBill(w, 200, 12, null, 5);
        await voidIt(w, first.id);
      }],
      // Master 250@2.4.
      ["Set cost to a piece's cost before Boxes and One piece, first voided", ["250@2.4"], async (w) => {
        const [first] = await two(w);
        await setCost(w, 2.2);
        await say(w, "box", "piece");
        await voidIt(w, first.id);
      }],
      // Master 500@11, 250@20.
      ["Set cost before any bill, first voided", ["500@11", "250@12"], async (w, show) => {
        await setCost(w, 9);
        const first = await receivedBill(w, 50, 10, null);
        await receivedBill(w, 50, 12, null);
        await say(w, "box", "piece");
        await show();
        await voidIt(w, first.id);
      }],
      // Master 250@20 after the put-back.
      ["back to draft, received again with the same date", ["250@12", "500@11"], async (w, show) => {
        const [first] = await two(w);
        await say(w, "box", "piece");
        await putBack(w, first.id);
        await show();
        await receiveAgain(w, first.id);
      }],
      ["the same, with a later date", ["250@12", "500@11"], async (w, show) => {
        const [first] = await two(w);
        await say(w, "box", "piece");
        await putBack(w, first.id);
        await show();
        await redate(first.id, new Date(Date.UTC(BILL_Y, BILL_M - 1, 20, 12)));
        await receiveAgain(w, first.id);
      }],
      // Master 250@20, 500@11.
      ["the same, with no date", ["250@12", "500@11"], async (w, show) => {
        const [first] = await two(w);
        await say(w, "box", "piece");
        await putBack(w, first.id);
        await show();
        await redate(first.id, null);
        await receiveAgain(w, first.id);
      }],
      ["the same, twice in a row, then voided", ["250@12", "500@11", "250@12", "500@11", "250@12"], async (w, show) => {
        const [first] = await two(w);
        await say(w, "box", "piece");
        for (let i = 0; i < 2; i++) {
          await putBack(w, first.id);
          await show();
          await receiveAgain(w, first.id);
          await show();
        }
        await voidIt(w, first.id);
      }],
      ["the same, 100 sold in between", ["150@12", "400@11"], async (w, show) => {
        const [first] = await two(w);
        await say(w, "box", "piece");
        await putBack(w, first.id);
        await sell(w, 100);
        await show();
        await receiveAgain(w, first.id);
      }],
      ["the only bill back to draft, its cost corrected, received again", ["0@2", "250@4"], async (w, show) => {
        const only = await receivedBill(w, 50, 10);
        await say(w, "box", "box");
        await putBack(w, only.id);
        await show();
        await edit(w, only.id, { unitCost: 20 });
        await receiveAgain(w, only.id);
      }],
      // Master 450@11.7778, 500@11.7778.
      ["a small dear bill back to draft, received again", ["450@10", "500@11"], async (w, show) => {
        const [, small] = await two(w, [90, 10], [10, 20]);
        await say(w, "box", "piece");
        await putBack(w, small.id);
        await show();
        await receiveAgain(w, small.id);
      }],
      // Master 150@26.
      ["100 sold, first voided", ["150@12"], async (w) => {
        const [first] = await two(w);
        await say(w, "box", "piece");
        await sell(w, 100);
        await voidIt(w, first.id);
      }],
      // Master 230@20.7826.
      ["counted at 480, first voided", ["230@12"], async (w) => {
        const [first] = await two(w);
        await say(w, "box", "piece");
        await count(w, -20);
        await voidIt(w, first.id);
      }],
      // Master 750@14.6667.
      ["a third bill later, first voided", ["750@12"], async (w) => {
        const [first] = await two(w);
        await say(w, "box", "piece");
        await receivedBill(w, 100, 60, null, 5);
        await voidIt(w, first.id);
      }],
      // Master 1000@11, 750@14.
      ["a third bill entered late, first voided", ["1000@11.5", "750@12"], async (w, show) => {
        const [first] = await two(w);
        await say(w, "box", "piece");
        await receivedBill(w, 100, 60, BILL_DATE, 5);
        await show();
        await voidIt(w, first.id);
      }],
      ["a dearer third bill entered late, first voided", ["1000@15", "750@16.6667"], async (w, show) => {
        const [first] = await two(w, [50, 10], [50, 10]);
        await say(w, "box", "piece");
        await receivedBill(w, 100, 100, BILL_DATE, 5);
        await show();
        await voidIt(w, first.id);
      }],
      ["a dearer third bill entered late and voided", ["1000@15", "500@10"], async (w, show) => {
        await two(w, [50, 10], [50, 10]);
        await say(w, "box", "piece");
        const late = await receivedBill(w, 100, 100, BILL_DATE, 5);
        await show();
        await voidIt(w, late.id);
      }],
      ["a stock purchase entered late", ["1000@15"], async (w) => {
        await two(w, [50, 10], [50, 10]);
        await say(w, "box", "piece");
        const dto = { productId: w.productId, quantity: 500, unitCost: 20, effectiveDate: BILL_DATE };
        await inTenant(w, () => inventory.recordPurchase(dto as any, w.userId));
      }],
      // Master 250@20.
      ["not asked, the cost was for a piece, Set cost 11, first voided", ["250@12"], async (w) => {
        const [first] = await two(w);
        await say(w, "box");
        await setCost(w, 11);
        await voidIt(w, first.id);
      }],
      // Master 250@21. A typed price holds for the pieces that are there.
      ["One piece, a new price of 11.50 typed, first voided", ["250@11.5"], async (w) => {
        const [first] = await two(w);
        await say(w, "box", "piece");
        await setCost(w, 11.5);
        await voidIt(w, first.id);
      }],
      // Master 250@4.4.
      ["bills at 0, Boxes, Set cost 2.20, first voided", ["250@2.2"], async (w) => {
        const [first] = await two(w, [50, 0], [50, 0]);
        await say(w, "box");
        await setCost(w, 2.2);
        await voidIt(w, first.id);
      }],
      // Master 250@23.6.
      ["three bills, first voided, 13 typed, second voided", ["250@13"], async (w) => {
        const [first, second] = await two(w);
        await receivedBill(w, 50, 14);
        await say(w, "box", "piece");
        await voidIt(w, first.id);
        await setCost(w, 13);
        await voidIt(w, second.id);
      }],
      // Master 500@17, 250@31.6.
      ["three bills, first and then second voided", ["500@13", "250@14"], async (w, show) => {
        const [first, second] = await two(w);
        await receivedBill(w, 50, 14);
        await say(w, "box", "piece");
        await voidIt(w, first.id);
        await show();
        await voidIt(w, second.id);
      }],
      // Master 250@31.6. The void before this release left 17 behind.
      ["three bills, first voided before this release", ["250@14"], async (w) => {
        const [first, second] = await two(w);
        await receivedBill(w, 50, 14);
        await say(w, "box", "piece");
        await voidIt(w, first.id);
        await prisma.stockMovement.updateMany({
          where: { productId: w.productId, type: "COST_BASIS", reference: first.billNumber },
          data: { unitCost: 17, avgCostAfter: 17 },
        });
        await prisma.product.update({ where: { id: w.productId }, data: { averageCost: 17 } });
        await voidIt(w, second.id);
      }],
      // The numbers are the cases of the decision (section 5). 9: master 500@11.1 with a later date, 500@20 with its own.
      ["9 back to draft, 10 corrected to 11, received again", ["500@7.1"], async (w) => {
        const [first] = await boxed(w);
        await putBack(w, first.id);
        await edit(w, first.id, { unitCost: 11 });
        await receiveAgain(w, first.id);
      }],
      ["9 the same with today's date", ["500@7.1"], async (w) => {
        const [first] = await boxed(w);
        await putBack(w, first.id);
        await edit(w, first.id, { unitCost: 11 });
        await redate(first.id, null);
        await receiveAgain(w, first.id);
      }],
      // Master 500@11.05.
      ["10 corrected to 10.50, today's date", ["500@7.05"], async (w) => {
        const [first] = await boxed(w);
        await putBack(w, first.id);
        await edit(w, first.id, { unitCost: 10.5 });
        await redate(first.id, null);
        await receiveAgain(w, first.id);
      }],
      // Master 500@11.7778.
      ["11 a small dear bill corrected from 20 to 21", ["500@9.42"], async (w) => {
        const [, small] = await two(w, [90, 10], [10, 20]);
        await say(w, "box", "piece");
        await putBack(w, small.id);
        await edit(w, small.id, { unitCost: 21 });
        await receiveAgain(w, small.id);
      }],
      // Master 500@20.
      ["the line stated as 250 pieces at 2.00", ["500@7"], async (w) => {
        const [first] = await boxed(w);
        await putBack(w, first.id);
        await edit(w, first.id, { qty: 250, unitCost: 2, packSize: 1 });
        await receiveAgain(w, first.id);
      }],
      ["5 300 sold in between", ["200@11"], async (w) => {
        const [first] = await boxed(w);
        await sell(w, 300);
        await putBack(w, first.id);
        await receiveAgain(w, first.id);
      }],
      ["6 the same, the cost for a box", ["200@2.2"], async (w) => {
        const [first] = await two(w);
        await say(w, "box", "box");
        await sell(w, 300);
        await putBack(w, first.id);
        await receiveAgain(w, first.id);
      }],
      ["7 a dear bill, the cost for a box, 200 sold", ["300@4"], async (w) => {
        const [, dear] = await two(w, [50, 10], [50, 30]);
        await say(w, "box", "box");
        await sell(w, 200);
        await putBack(w, dear.id);
        await receiveAgain(w, dear.id);
      }],
      // Master 30@11.
      ["8 a late bill while the count is below 0", ["30@11.8182"], async (w) => {
        await boxed(w);
        await sell(w, 520);
        await receivedBill(w, 10, 100, BILL_DATE, 5);
      }],
      // Master 1000@2.5.
      ["13 switched to average after Boxes, the first bill voided", ["1000@2.4"], async (w) => {
        const costing = (costingMethod: string) =>
          prisma.product.update({ where: { id: w.productId }, data: { costingMethod } as any });
        await costing("STANDARD");
        const first = await receivedBill(w, 50, 10);
        await say(w, "box");
        await costing("AVCO");
        await receivedBill(w, 1000, 2.4, null);
        await voidIt(w, first.id);
      }],
      ["14 all sold, back to draft, received again", ["0@11"], async (w) => {
        const [first] = await boxed(w);
        await sell(w, 500);
        await putBack(w, first.id);
        await receiveAgain(w, first.id);
      }],
      // Master 50@2.2.
      ["22 Pieces and A box, first voided", ["50@2.4"], async (w) => {
        const [first] = await two(w);
        await say(w, "piece", "box");
        await voidIt(w, first.id);
      }],
      // A figure that merely equals another one, and a number that is given out again, prove nothing.
      ["put back and deleted, its number on a new bill of 250 at 2.50", ["250@10", "500@6.25", "500@6.25"], async (w, show) => {
        const [, second] = await boxed(w);
        await deleted(w, second);
        await show();
        const next = await receivedBill(w, 250, 2.5);
        expect(next.billNumber).toBe(second.billNumber);
        await show();
        await putBack(w, next.id);
        await receiveAgain(w, next.id);
      }],
      ["the only bill put back and deleted, its number used again", ["250@2.5"], async (w) => {
        const only = await receivedBill(w, 50, 10);
        await say(w, "box", "piece");
        await deleted(w, only);
        expect((await receivedBill(w, 250, 2.5)).billNumber).toBe(only.billNumber);
      }],
      ["a voided bill keeps its number: the next one has its own", ["500@6.25"], async (w) => {
        const [, second] = await boxed(w);
        await voidIt(w, second.id);
        await expect(inTenant(w, () => bills.delete(second.id, w.userId))).rejects.toThrow();
        expect((await receivedBill(w, 250, 2.5)).billNumber).not.toBe(second.billNumber);
      }],
      // Master 50@6: a typed cost was lost when its bill came back with today's date.
      ["Set cost 10 on 50 at 6, back and again today", ["50@10"], async (w) => {
        const only = await receivedBill(w, 50, 6);
        await setCost(w, 10);
        await putBack(w, only.id);
        await redate(only.id, null);
        await receiveAgain(w, only.id);
      }],
      // This change's first version 100@12: a cost typed while the bill was back in draft was put on its goods too.
      ...["no date", "a later date", "its month filed", "its own date"].map((when): [string, string[], Story] => [
        `Set cost 12 while a bill is back in draft, received again with ${when}`, ["100@9"], async (w) => {
          const [first] = await two(w, [50, 6], [50, 14]);
          if (when === "its month filed") {
            await prisma.product.update({ where: { id: w.productId }, data: { isTobacco: true } });
            await fileMonth(w);
          } else if (when !== "its own date")
            await redate(first.id, when === "no date" ? null : new Date(Date.now() + 86_400_000));
          await putBack(w, first.id);
          await setCost(w, 12);
          await receiveAgain(w, first.id);
        }]),
      // The other way round: the goods were in stock when 12 was typed. Master 100@9 today, 100@12 on its own date.
      ...["today", "on its own date"].map((when): [string, string[], Story] => [
        `Set cost 12 while both bills are in stock, one back and again ${when}`, ["100@12"], async (w) => {
          const [first] = await two(w, [50, 6], [50, 14]);
          await setCost(w, 12);
          await putBack(w, first.id);
          if (when === "today") await redate(first.id, null);
          await receiveAgain(w, first.id);
        }]),
      ["Set cost at the average, then Boxes and A box, back and again today", ["250@2"], async (w) => {
        const only = await receivedBill(w, 50, 10);
        await setCost(w, 10);
        await say(w, "box", "box");
        await putBack(w, only.id);
        await redate(only.id, null);
        await receiveAgain(w, only.id);
      }],
      ...[[[10, 2], [50, 10]], [[50, 10], [10, 2]]].map((lines): [string, string[], Story] => [
        `one bill with lines ${JSON.stringify(lines)}, back and again`, ["300@8.6667", "300@8.6667"], async (w, show) => {
          const items = lines.map(([qty, unitCost]) => ({ productId: w.productId, description: "Widget", qty, unitCost }));
          const dto = { supplierId: w.supplierId, billDate: BILL_DATE, items };
          const made: any = await inTenant(w, () => bills.create(dto as never));
          await receiveAgain(w, made.id);
          await say(w, "box", "piece");
          await show();
          await putBack(w, made.id);
          await receiveAgain(w, made.id);
        }]),
    ];
    // Counted pieces cost the average of their day while no other cost is known before them (ruling of 2026-12-29).
    // prettier-ignore
    const COUNTED: [string, string, (w: World) => Promise<unknown>][] = [
      ["4 and 8 on one bill, Boxes, voided", "20@3", async (w) => { const a = await tens(w, 4, 8); await count(w, 10); await box2(w); await voidIt(w, a.id); }],
      ["the same, the lines turned round", "20@3", async (w) => { const a = await tens(w, 8, 4); await count(w, 10); await box2(w); await voidIt(w, a.id); }],
      ["4 and 8 on one bill, Boxes, back and again today", "60@3", async (w) => { const a = await tens(w, 4, 8); await count(w, 10); await box2(w); await putBack(w, a.id); await redate(a.id, null); await receiveAgain(w, a.id); }],
      ["no box size, voided", "10@6", async (w) => { const a = await tens(w, 4, 8); await count(w, 10); await voidIt(w, a.id); }],
      ["no box size, the lines turned round", "10@6", async (w) => { const a = await tens(w, 8, 4); await count(w, 10); await voidIt(w, a.id); }],
      ["no box size, back and again today", "30@6", async (w) => { const a = await tens(w, 4, 8); await count(w, 10); await putBack(w, a.id); await redate(a.id, null); await receiveAgain(w, a.id); }],
      ["voided, then 10 at 10 arrive", "20@8", async (w) => { const a = await tens(w, 4, 8); await count(w, 10); await voidIt(w, a.id); await receivedBill(w, 10, 10, null); }],
      ["10 at 10 arrive, then voided", "20@8", async (w) => { const a = await tens(w, 4, 8); await count(w, 10); await receivedBill(w, 10, 10, null); await voidIt(w, a.id); }],
      ["two bills, both voided", "10@6", async (w) => { const a = await tens(w, 4); const b = await tens(w, 8); await count(w, 10); await voidIt(w, a.id); await voidIt(w, b.id); }],
      ["two bills, both voided, Boxes", "20@3", async (w) => { const a = await tens(w, 4); const b = await tens(w, 8); await count(w, 10); await box2(w); await voidIt(w, a.id); await voidIt(w, b.id); }],
      ["counted up 10 and down 4, voided", "6@6", async (w) => { const a = await tens(w, 4, 8); await count(w, 10); await count(w, -4); await voidIt(w, a.id); }],
      ["100 back as 20, Set cost 17.50, back and again", "20@17.5", async (w) => { const a = await receivedBill(w, 100, 4.5); await putBack(w, a.id); await edit(w, a.id, { qty: 20 }); await redate(a.id, null); await receiveAgain(w, a.id); await setCost(w, 17.5); await putBack(w, a.id); await receiveAgain(w, a.id); }],
      // A bill put right counts as it last was, also on the day of the count, whatever its date is now.
      ["80 typed for 8, put right on its own date, voided", "10@8", async (w) => { const a = await tens(w, 80); await count(w, 10); await putBack(w, a.id); await edit(w, a.id, { unitCost: 8 }); await receiveAgain(w, a.id); await voidIt(w, a.id); }],
      ["the same, counted while the bill is in draft", "10@8", async (w) => { const a = await tens(w, 80); await putBack(w, a.id); await count(w, 10); await edit(w, a.id, { unitCost: 8 }); await receiveAgain(w, a.id); await voidIt(w, a.id); }],
      ["the same with Boxes", "20@4", async (w) => { const a = await tens(w, 80); await count(w, 10); await box2(w); await putBack(w, a.id); await edit(w, a.id, { unitCost: 8 }); await receiveAgain(w, a.id); await voidIt(w, a.id); }],
      ["put right to 30 pieces at 4, with 10 at 8 on another bill, both voided", "10@5", async (w) => { const a = await tens(w, 4); const b = await tens(w, 8); await count(w, 10); await putBack(w, a.id); await edit(w, a.id, { qty: 30 }); await receiveAgain(w, a.id); await voidIt(w, a.id); await voidIt(w, b.id); }],
      ["80 typed for 8, put right with the date of today", "20@8", async (w) => { const a = await tens(w, 80); await count(w, 10); await putBack(w, a.id); await edit(w, a.id, { unitCost: 8 }); await redate(a.id, null); await receiveAgain(w, a.id); }],
      ["the same with the date of today, voided", "10@8", async (w) => { const a = await tens(w, 80); await count(w, 10); await putBack(w, a.id); await edit(w, a.id, { unitCost: 8 }); await redate(a.id, null); await receiveAgain(w, a.id); await voidIt(w, a.id); }],
      // Each deletion is on record, so a new bill with the number of a deleted one is never read as that one put right.
      ["its bill deleted, the number to 10 at 30", "20@17", (w) => reused(w)],
      ["the same, that one deleted too", "10@4", async (w) => { await deleted(w, await reused(w)); await replay(w); }],
      ["the same, and the number to 10 at 10", "20@7", async (w) => { await deleted(w, await reused(w)); await receivedBill(w, 10, 10, null); }],
      ["the same, both deleted from the list", "20@7", async (w) => { await listDelete(w, await reused(w, listDelete)); await receivedBill(w, 10, 10, null); }],
      ["the same, with a count between", "30@10.3333", async (w) => { const b = await reused(w); await count(w, 10); await deleted(w, b); await receivedBill(w, 10, 10, null); }],
      ["no record of the deletions: the older ones as one", "20@20", async (w) => { await deleted(w, await reused(w)); await receivedBill(w, 10, 10, null); await prisma.auditLog.deleteMany({ where: { tenantId: w.tenantId, action: "supplier-bill.deleted" } }); await replay(w); }],
      // The same with everything cleared instead: that is on record as one row. Live gives these four too.
      ["all financial data cleared", "10@4", async (w) => { const a = await tens(w, 4); await count(w, 10); await clearAll(w, a); await replay(w); }],
      ["cleared, the number to 10 at 30", "20@17", (w) => reused(w, clearAll)],
      ["cleared, the number to 10 at 30, that one deleted", "10@4", async (w) => { await deleted(w, await reused(w, clearAll)); await replay(w); }],
      ["cleared, the number to 10 at 30, deleted, to 10 at 10", "20@7", async (w) => { await deleted(w, await reused(w, clearAll)); await receivedBill(w, 10, 10, null); }],
      // Right before too.
      ["two bills, only the first voided, Boxes", "40@4", async (w) => { const a = await tens(w, 4); await tens(w, 8); await count(w, 10); await box2(w); await voidIt(w, a.id); }],
      ["two bills, only the first voided", "20@8", async (w) => { const a = await tens(w, 4); await tens(w, 8); await count(w, 10); await voidIt(w, a.id); }],
      ["5 typed after the count, Boxes, voided", "20@5", async (w) => { const a = await tens(w, 4, 8); await count(w, 10); await box2(w); await setCost(w, 5); await voidIt(w, a.id); }],
      ["one line, voided", "10@4", async (w) => { const a = await tens(w, 4); await count(w, 10); await voidIt(w, a.id); }],
    ];
    it.each(COUNTED)(
      "10 counted up, %s: %s, and working it out again moves nothing",
      async (_name, right, story) => {
        const w = await seedWorld("w3458count");
        const now = async () => `${await stock(w)}@${await average(w)}`;
        await story(w);
        const first = await now();
        await replay(w);
        expect([first, await now()]).toEqual([right, right]);
      },
    );

    it.each(STORIES)("%s: %j", async (_name, expected, story) => {
      const w = await seedWorld("w3360");
      const got: string[] = [];
      const show = async () => {
        got.push(`${await stock(w)}@${await average(w)}`);
      };
      await story(w, show);
      await show();
      expect(got).toEqual(expected);
    });

    const purchases = async (w: World) =>
      (
        await prisma.stockMovement.findMany({
          where: { productId: w.productId, type: "PURCHASE" },
          orderBy: { createdAt: "asc" },
        })
      ).map((m) => ({ n: Number(m.quantity), cost: Number(m.unitCost), on: m.effectiveAt }));

    it.each([
      [undefined, 2, 500, 10],
      [11, 2.2, 550, 2.2],
    ] as const)(
      "a regulated product, put back and received again (typed: %s): the row keeps the bill's own %d, its month $%d",
      async (typed, own, value, average_) => {
        const w = await seedWorld("w3458reg", { isTobacco: true });
        const only = await receivedBill(w, 50, 10);
        await say(w, "box", "piece");
        await putBack(w, only.id);
        if (typed) await edit(w, only.id, { unitCost: typed });
        await receiveAgain(w, only.id);

        const rows = await purchases(w);
        expect(rows.at(-1)).toMatchObject({ n: 250, cost: own });
        expect(rows.reduce((t, m) => t + m.n * m.cost, 0)).toBeCloseTo(value, 6);
        expect((await lots(w)).map((l) => [Number(l.qty), Number(l.unitCost)])).toEqual([
          [250, own],
        ]);
        expect([await stock(w), await average(w)]).toEqual([250, average_]);
      },
    );

    it("a filed month, the price corrected, received again: dated now at the bill's money, the closed month holds", async () => {
      const w = await seedWorld("w3458filed", { isTobacco: true });
      const [first] = await boxed(w);
      await fileMonth(w);
      const month = async () => (await purchases(w)).filter((m) => m.on < MONTH_END_EXCL);
      const closed = await month();
      await putBack(w, first.id);
      expect([await stock(w), await average(w)]).toEqual([250, 12]);
      await edit(w, first.id, { unitCost: 11 });
      await receiveAgain(w, first.id);

      expect(await month()).toEqual(closed);
      expect((await purchases(w)).at(-1)).toMatchObject({ n: 250, cost: 2.2 });
      expect([await stock(w), await average(w)]).toEqual([500, 7.1]);
    });

    it("freight on the product, a bill put back and received again: saved, and the freight stays in the average", async () => {
      const w = await seedWorld("w3458freight");
      const [first] = await boxed(w);
      await inTenant(w, () =>
        prisma.tenantTransaction((tx) =>
          applyStockMovements(tx as any, w.tenantId, [
            {
              productId: w.productId,
              type: MovementType.LANDED_COST,
              quantity: 0,
              costValue: new Prisma.Decimal(500),
              reference: "acme-freight",
            },
          ]),
        ),
      );
      await replay(w);
      expect(await average(w)).toBe(12);
      await putBack(w, first.id);
      await receiveAgain(w, first.id);
      expect([await stock(w), await average(w)]).toEqual([500, 12]);
    });

    it("21 two products on one bill, only one answered: each keeps its own average", async () => {
      const w = await seedWorld("w3458two");
      const other = await prisma.product.create({
        data: {
          ...{ name: "Gadget", unit: "ea", pricePerUnit: 10, currentStock: 0 },
          ...{ costingMethod: "AVCO", tenantId: w.tenantId },
        } as any,
      });
      const made: any = await inTenant(w, () =>
        bills.create({
          supplierId: w.supplierId,
          billDate: BILL_DATE,
          items: [w.productId, other.id].map((productId) => ({
            ...{ productId, description: "Line", qty: 50, unitCost: 10 },
          })),
        } as never),
      );
      await receiveAgain(w, made.id);
      await receivedBill(w, 50, 12);
      await receivedBill({ ...w, productId: other.id }, 50, 12);
      await say(w, "box", "piece");
      const both = async () => [
        ...[await stock(w), await average(w)],
        ...[
          await stock({ ...w, productId: other.id }),
          await average({ ...w, productId: other.id }),
        ],
      ];
      await putBack(w, made.id);
      expect(await both()).toEqual([250, 12, 50, 12]);
      await receiveAgain(w, made.id);
      expect(await both()).toEqual([500, 11, 100, 11]);
    });
  });

  it("V-6: a bill received after Boxes and backdated before it takes out its own 10, one pair row", async () => {
    const w = await seedWorld("v6");
    await receivedBill(w, 1, 24, BILL_DATE);
    await answer(w, 24);
    const earlier = new Date(Date.UTC(BILL_Y, BILL_M - 2, 15)).toISOString().slice(0, 10);
    const bill = await receivedBill(w, 10, 2, earlier);
    expect(await stock(w)).toBe(34);

    await voidIt(w, bill.id);

    expect(await stock(w)).toBe(24);
    expect(await voidRows(w, bill.billNumber)).toEqual([[MovementType.PURCHASE, -10, 2]]);
  });

  it("V-7: x3, the pack cleared, x8 gives factor 24, and the lot is found by the two-step shape", async () => {
    const w = await seedWorld("v7");
    const bill = await receivedBill(w, 10, 2.0003);
    await answer(w, 3);
    await prisma.product.update({ where: { id: w.productId }, data: { unitsPerBox: null } });
    await answer(w, 8);
    expect(await stock(w)).toBe(240);
    // 2.0003 / 3 / 8 rounds to 0.0834 and a single / 24 to 0.0833, so a single division wouldn't find this lot.
    expect((await lots(w)).map((l) => Number(l.unitCost))).toEqual([0.0834]);

    await voidIt(w, bill.id);

    expect(await stock(w)).toBe(0);
    expect(await lots(w)).toHaveLength(0);
    expect(await voidRows(w, bill.billNumber)).toEqual([
      [MovementType.PURCHASE, -10, 2.0003],
      [MovementType.ADJUSTMENT, -230, null],
      [MovementType.COST_BASIS, 0, 0.0834],
    ]);
  });

  it("V-8: a STANDARD product: stock right, no cost row, average untouched", async () => {
    const w = await seedWorld("v8", {
      costingMethod: "STANDARD",
      standardCost: "2.4000",
      averageCost: "2.4000",
    });
    const bill = await receivedBill(w, 10, 2);
    await answer(w, 24);
    const before = await average(w);

    await voidIt(w, bill.id);

    expect(await stock(w)).toBe(0);
    expect(await average(w)).toBe(before);
    expect(await voidRows(w, bill.billNumber)).toEqual([
      [MovementType.PURCHASE, -10, 2],
      [MovementType.ADJUSTMENT, -230, null],
    ]);
  });

  describe("V-9: a regulated product's filing", () => {
    const inMonth = (d: Date) => d >= MONTH_START && d < MONTH_END_EXCL;
    /** What a filing sums for this bill: signed PURCHASE rows, quantity and quantity x unit cost. */
    const filed = async (w: World, billNumber: string) => {
      const rows = (await movements(w, billNumber)).filter((m) => m.type === MovementType.PURCHASE);
      return [
        rows.reduce((t, m) => t + Number(m.quantity), 0),
        rows.reduce((t, m) => t + Number(m.quantity) * Number(m.unitCost), 0),
      ];
    };
    const ledgerSum = async (w: World) =>
      (await prisma.stockMovement.findMany({ where: { productId: w.productId } })).reduce(
        (t, m) => t + Number(m.quantity),
        0,
      );

    it("open period: the bill's filed quantity and value net 0 in its month, and ending stock is right", async () => {
      const w = await seedWorld("v9open", { isTobacco: true });
      const bill = await receivedBill(w, 10, 2);
      await answer(w, 24);

      await voidIt(w, bill.id);

      expect(await filed(w, bill.billNumber)).toEqual([0, 0]);
      const pair = (await movements(w, bill.billNumber)).find(
        (m) => m.type === MovementType.PURCHASE && Number(m.quantity) < 0,
      )!;
      expect(inMonth(pair.effectiveAt)).toBe(true);
      expect(await stock(w)).toBe(0);
      expect(await ledgerSum(w)).toBe(0);
    });

    it("filed period: the pair is dated now and says so; the bill's total still nets 0, ending stock is right", async () => {
      const w = await seedWorld("v9filed", { isTobacco: true });
      const bill = await receivedBill(w, 10, 2);
      await answer(w, 24);
      await fileMonth(w);

      await voidIt(w, bill.id);

      expect(await filed(w, bill.billNumber)).toEqual([0, 0]);
      const rows = await movements(w, bill.billNumber);
      const pair = rows.find((m) => m.type === MovementType.PURCHASE && Number(m.quantity) < 0)!;
      expect(inMonth(pair.effectiveAt)).toBe(false);
      expect(pair.notes).toContain("(filed through ");
      for (const m of rows.filter((r) => r.type !== MovementType.PURCHASE)) {
        expect(inMonth(m.effectiveAt)).toBe(false);
      }
      expect(await stock(w)).toBe(0);
      expect(await ledgerSum(w)).toBe(0);
      expect(await average(w)).toBe(0.0833);
    });
  });

  it("V-10: a spent lot was never converted, so it's matched at its original shape", async () => {
    const w = await seedWorld("v10");
    const bill = await receivedBill(w, 10, 2);
    await prisma.stockLot.updateMany({
      where: { productId: w.productId },
      data: { remainingQty: 0 },
    });
    await answer(w, 24);

    const out = await voidIt(w, bill.id);

    const [lot] = await lots(w);
    expect([Number(lot.qty), Number(lot.remainingQty), Number(lot.unitCost)]).toEqual([10, 0, 2]);
    expect(lot.notes).toContain("(bill reversed;");
    expect(out.gapsDetected).toEqual([]);
  });

  it("V-11: two same-shape lots are left standing and named in the audit row", async () => {
    const w = await seedWorld("v11");
    const bill = await legacyReceivedBill(w, 10, 2);
    await answer(w, 24);
    const before = await lots(w);

    await voidIt(w, bill.id);

    const after = await lots(w);
    expect(after.map((l) => Number(l.remainingQty))).toEqual(
      before.map((l) => Number(l.remainingQty)),
    );
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: {
        tenantId: w.tenantId,
        entityId: bill.id,
        action: "vendor-bill.void-without-receipt",
      },
    });
    // W-1504 PR-4: the adopted row keeps its old keys under the v1 envelope's `extra`.
    const left = (audit.meta as { extra: { lotsLeft: { lotIds: string[] }[] } }).extra.lotsLeft;
    expect(left[0].lotIds.sort()).toEqual(before.map((l) => l.id).sort());
  });

  it("V-12: stock with no receipt row is taken out x24 at its cost / 24, and the void succeeds", async () => {
    const w = await seedWorld("v12");
    const bill = await legacyReceivedBill(w, 10);
    await answer(w, 24);
    expect(await stock(w)).toBe(240);

    const out = await voidIt(w, bill.id);

    expect(out.status).toBe("VOID");
    expect(await stock(w)).toBe(0);
    expect(await lots(w)).toHaveLength(0);
    expect(out.gapsDetected).toEqual([expect.objectContaining({ noReceiptQty: 240 })]);
    const [adjustment, ...rest] = await voidRows(w, bill.billNumber);
    expect(adjustment).toEqual([MovementType.ADJUSTMENT, -240, 0.0833]);
    expect(rest).toEqual([[MovementType.COST_BASIS, 0, 0.0833]]);
  });

  it.each([
    ["case A", caseA],
    ["case B", caseB],
  ] as const)(
    "V-13: a replay after the void of %s finds no gap and folds to the counter",
    async (name, make) => {
      const { w, bill } = await make(`v13${name.slice(-1)}`);
      await voidIt(w, bill.id);
      const counter = await stock(w);
      const avg = await average(w);

      const out = await replay(w);

      expect(out?.gapDetected).toBe(false);
      const fold = await foldOf(w);
      expect(Number(fold.stock)).toBe(counter);
      expect(Number(fold.avg)).toBe(avg);
      expect(await stock(w)).toBe(counter);
      expect(await average(w)).toBe(avg);
    },
  );

  it("Rule 1: an answer with no readable pack size throws, and nothing is written", async () => {
    const w = await seedWorld("unreadable");
    const bill = await receivedBill(w, 10, 2);
    await prisma.auditLog.create({
      data: {
        tenantId: w.tenantId,
        action: "product.pack_introduced",
        entityType: "Product",
        entityId: w.productId,
        meta: { reading: "box", to: "24" },
      },
    });
    const rows = await prisma.stockMovement.count({ where: { productId: w.productId } });

    await expect(voidIt(w, bill.id)).rejects.toThrow("no readable pack size");

    expect(await stock(w)).toBe(10);
    expect(await prisma.stockMovement.count({ where: { productId: w.productId } })).toBe(rows);
    const row = await prisma.vendorBill.findUniqueOrThrow({ where: { id: bill.id } });
    expect(row.status).not.toBe("VOID");
  });

  describe("SA-1093 Rule 3: revert to draft", () => {
    const revert = (w: World, id: string) =>
      inTenant(w, () => bills.revertToDraft(id, w.userId) as Promise<any>);

    // W-2212 (amends SA-1093 Rule 3): a bill received before a Boxes answer reverts at its own pack: the stock comes out
    // in today's pieces and the lines are stamped with the factor. Money on the lines never moves.
    const items = (id: string) =>
      prisma.vendorBillItem.findMany({
        where: { vendorBillId: id },
        orderBy: { createdAt: "asc" },
      });
    const receive = (w: World, id: string, dto?: object) =>
      inTenant(w, () => bills.receive(id, dto as never, w.userId) as Promise<any>);
    const codeOf = (p: Promise<unknown>) =>
      p.then(
        () => "ok",
        (e) => e?.response?.code ?? e?.message,
      );
    /** Everything a refused revert must leave alone. */
    const snapshot = async (w: World, id: string) => ({
      stock: await stock(w),
      rows: await prisma.stockMovement.count({ where: { productId: w.productId } }),
      lots: (await lots(w)).length,
      bill: await prisma.vendorBill.findUniqueOrThrow({ where: { id } }),
      items: await items(id),
    });
    const refusedUntouched = async (w: World, id: string, code: string) => {
      const before = await snapshot(w, id);
      expect(await codeOf(revert(w, id))).toBe(code);
      expect(await snapshot(w, id)).toEqual(before);
    };

    it("R-1: case A reverts to DRAFT, the line says 24, the money stays, 240 goes to 0", async () => {
      const { w, bill } = await caseA("r1");
      const before = await prisma.vendorBill.findUniqueOrThrow({ where: { id: bill.id } });
      const [lineBefore] = await items(bill.id);

      const out = await revert(w, bill.id);

      expect(out.status).toBe("DRAFT");
      expect(out.receivedDate).toBeNull();
      const [line] = await items(bill.id);
      expect([line.packSize, Number(line.qty), Number(line.unitCost)]).toEqual([24, 10, 2]);
      expect(line.lineTotal).toEqual(lineBefore.lineTotal);
      expect(line.qtyReceived).toBeNull();
      const after = await prisma.vendorBill.findUniqueOrThrow({ where: { id: bill.id } });
      expect([after.totalOwed, after.totalPaid]).toEqual([before.totalOwed, before.totalPaid]);
      expect(await stock(w)).toBe(0);
      expect(await lots(w)).toHaveLength(0);
      expect(await voidRows(w, bill.billNumber)).toEqual([
        [MovementType.PURCHASE, -10, 2],
        [MovementType.ADJUSTMENT, -230, null],
        [MovementType.COST_BASIS, 0, 0.0833],
      ]);
      const audit = await prisma.auditLog.findFirstOrThrow({
        where: { tenantId: w.tenantId, entityId: bill.id, action: "supplier-bill.reverted" },
      });
      expect((audit.meta as any).extra.packStamped).toEqual([
        { productId: w.productId, factor: 24, lines: 1 },
      ]);
      const replayed = await replay(w);
      expect(replayed?.gapDetected).toBe(false);
    });

    it("R-2: revert then Receive posts 240 at 0.0833 once, one lot, and a second revert works", async () => {
      const { w, bill } = await caseA("r2x");
      await revert(w, bill.id);

      await receive(w, bill.id);

      expect(await stock(w)).toBe(240);
      expect(await average(w)).toBe(0.0833);
      expect((await lots(w)).map((l) => [Number(l.qty), Number(l.unitCost)])).toEqual([
        [240, 0.0833],
      ]);
      expect((await revert(w, bill.id)).status).toBe("DRAFT");
      expect(await stock(w)).toBe(0);
    });

    it("R-3: 4 sold before the pack: -96 after the revert, 144 after Receive", async () => {
      const w = await seedWorld("r3");
      const bill = await receivedBill(w, 10, 2);
      await sell(w, 4);
      await answer(w, 24);

      await revert(w, bill.id);
      expect(await stock(w)).toBe(-96);

      await receive(w, bill.id);
      expect(await stock(w)).toBe(144);
    });

    it("R-4: x3 then x8 stamps 24, the product of the factors", async () => {
      const w = await seedWorld("r4");
      const bill = await receivedBill(w, 10, 2.0003);
      await answer(w, 3);
      await prisma.product.update({ where: { id: w.productId }, data: { unitsPerBox: null } });
      await answer(w, 8);

      await revert(w, bill.id);

      expect((await items(bill.id)).map((i) => i.packSize)).toEqual([24]);
      expect(await stock(w)).toBe(0);
    });

    it("R-4b: the stamp is the receipt's factor, not today's units per box", async () => {
      const { w, bill } = await caseA("r4b");
      await prisma.product.update({ where: { id: w.productId }, data: { unitsPerBox: 12 } });

      await revert(w, bill.id);

      expect((await items(bill.id)).map((i) => i.packSize)).toEqual([24]);
      expect(await stock(w)).toBe(0);
    });

    it("R-5: receipts on both sides of one answer (top-up) refuse, nothing written", async () => {
      const w = await seedWorld("r5");
      const bill = await createBill(w, 10, 2);
      const [line] = await items(bill.id);
      await receive(w, bill.id, { items: [{ itemId: line.id, qty: 6 }] });
      await answer(w, 24);
      await receive(w, bill.id);

      await refusedUntouched(w, bill.id, "RECEIVED_BEFORE_PACK");
    });

    it("R-6: a line that already has a pack refuses", async () => {
      const w = await seedWorld("r6");
      const made: any = await inTenant(w, () =>
        bills.create({
          supplierId: w.supplierId,
          billDate: BILL_DATE,
          items: [
            { productId: w.productId, description: "Widget", qty: 10, unitCost: 2, packSize: 12 },
          ],
        } as never),
      );
      await receive(w, made.id);
      await answer(w, 24);

      await refusedUntouched(w, made.id, "RECEIVED_BEFORE_PACK");
    });

    it("R-7: a line with its own unit label refuses", async () => {
      const { w, bill } = await caseA("r7");
      await prisma.vendorBillItem.updateMany({
        where: { vendorBillId: bill.id },
        data: { unitLabel: "Case" },
      });

      await refusedUntouched(w, bill.id, "RECEIVED_BEFORE_PACK");
    });

    it("R-8: a credit draw stays on the bill, the credit balance does not move", async () => {
      const w = await seedWorld("r8");
      await prisma.supplierCredit.create({
        data: {
          tenantId: w.tenantId,
          supplierId: w.supplierId,
          amount: 5,
          balance: 5,
          method: "CHECK",
        },
      });
      const bill = await receivedBill(w, 10, 2);
      await answer(w, 24);
      const pay = () => prisma.billPayment.findMany({ where: { vendorBillId: bill.id } });
      const credit = () => prisma.supplierCredit.findMany({ where: { supplierId: w.supplierId } });
      const [payBefore, creditBefore] = [await pay(), await credit()];
      expect(payBefore).toHaveLength(1);
      const billBefore = await prisma.vendorBill.findUniqueOrThrow({ where: { id: bill.id } });

      await revert(w, bill.id);

      expect(await pay()).toEqual(payBefore);
      expect(await credit()).toEqual(creditBefore);
      const billAfter = await prisma.vendorBill.findUniqueOrThrow({ where: { id: bill.id } });
      expect([billAfter.totalPaid, billAfter.totalOwed]).toEqual([
        billBefore.totalPaid,
        billBefore.totalOwed,
      ]);
    });

    it("R-9: a partial receipt reverses what arrived, stamps, and a full re-receive posts qty x factor", async () => {
      const w = await seedWorld("r9");
      const bill = await createBill(w, 10, 2);
      const [line] = await items(bill.id);
      await receive(w, bill.id, { items: [{ itemId: line.id, qty: 6 }] });
      await answer(w, 24);
      expect(await stock(w)).toBe(144);

      await revert(w, bill.id);
      expect(await stock(w)).toBe(0);
      expect((await items(bill.id)).map((i) => i.packSize)).toEqual([24]);

      await receive(w, bill.id);
      expect(await stock(w)).toBe(240);
    });

    it("R-10: only the answered product's lines are stamped; the other reverts as today", async () => {
      const w = await seedWorld("r10");
      const other = await prisma.product.create({
        data: {
          name: "Other",
          unit: "ea",
          pricePerUnit: 10,
          currentStock: 0,
          costingMethod: "AVCO",
          tenantId: w.tenantId,
        } as any,
      });
      const made: any = await inTenant(w, () =>
        bills.create({
          supplierId: w.supplierId,
          billDate: BILL_DATE,
          items: [
            { productId: w.productId, description: "Widget", qty: 10, unitCost: 2 },
            { productId: other.id, description: "Other", qty: 5, unitCost: 3 },
          ],
        } as never),
      );
      await receive(w, made.id);
      await answer(w, 24);

      await revert(w, made.id);

      const rows = await items(made.id);
      expect(
        rows.map((i) => [i.productId === w.productId ? "answered" : "other", i.packSize]),
      ).toEqual(
        expect.arrayContaining([
          ["answered", 24],
          ["other", null],
        ]),
      );
      expect(await stock(w)).toBe(0);
      expect(
        Number((await prisma.product.findUniqueOrThrow({ where: { id: other.id } })).currentStock),
      ).toBe(0);
    });

    it("R-11: no pack or a Pieces answer stamps nothing", async () => {
      const w = await seedWorld("r11");
      const bill = await receivedBill(w, 10, 2);
      await answer(w, 24, "piece");

      await revert(w, bill.id);

      expect((await items(bill.id)).map((i) => i.packSize)).toEqual([null]);
      const audit = await prisma.auditLog.findFirstOrThrow({
        where: { tenantId: w.tenantId, entityId: bill.id, action: "supplier-bill.reverted" },
      });
      expect((audit.meta as any).extra?.packStamped ?? []).toEqual([]);
    });

    it("R-12: STANDARD costing: no cost row, average untouched, Receive posts 240", async () => {
      const w = await seedWorld("r12", {
        costingMethod: "STANDARD",
        standardCost: "2.4000",
        averageCost: "2.4000",
      });
      const bill = await receivedBill(w, 10, 2);
      await answer(w, 24);
      const before = await average(w);

      await revert(w, bill.id);

      expect(await stock(w)).toBe(0);
      expect(await average(w)).toBe(before);
      expect(await voidRows(w, bill.billNumber)).toEqual([
        [MovementType.PURCHASE, -10, 2],
        [MovementType.ADJUSTMENT, -230, null],
      ]);
      await receive(w, bill.id);
      expect(await stock(w)).toBe(240);
    });

    it("R-13: cash on the bill refuses, nothing written", async () => {
      const { w, bill } = await caseA("r13");
      await prisma.billPayment.create({
        data: { vendorBillId: bill.id, tenantId: w.tenantId, amount: 5, method: "CASH" },
      });

      await refusedUntouched(w, bill.id, "BILL_HAS_PAYMENTS");
    });

    it("R-14: a second revert refuses on status and stamps nothing again", async () => {
      const { w, bill } = await caseA("r14");
      await revert(w, bill.id);
      const rows = await prisma.stockMovement.count({ where: { productId: w.productId } });

      await expect(revert(w, bill.id)).rejects.toThrow("Only RECEIVED or PARTIAL");

      expect((await items(bill.id)).map((i) => i.packSize)).toEqual([24]);
      expect(await prisma.stockMovement.count({ where: { productId: w.productId } })).toBe(rows);
    });

    it.each([
      ["no pack", null],
      ["a Pieces answer", "piece"],
    ] as const)("R-2: %s reverts as it always did", async (_name, reading) => {
      const w = await seedWorld(`r2${reading ?? "none"}`);
      const bill = await receivedBill(w, 10, 2);
      if (reading) await answer(w, 24, reading);

      const out = await revert(w, bill.id);

      expect(out.status).toBe("DRAFT");
      expect(await stock(w)).toBe(0);
    });

    it("R-2: a bill received after the answer reverts too", async () => {
      const w = await seedWorld("r2after");
      await receivedBill(w, 1, 24);
      await answer(w, 24);
      const bill = await receivedBill(w, 10, 2);

      expect((await revert(w, bill.id)).status).toBe("DRAFT");
      expect(await stock(w)).toBe(24);
    });
  });
});
