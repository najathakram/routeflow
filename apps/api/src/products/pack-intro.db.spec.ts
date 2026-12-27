/**
 * SA-946 / SA-961 R1, W-867 (real Postgres, throwaway `qa-*` tenants). Collected only by `jest.db.config.js`;
 * `requireLocalDatabaseUrl()` refuses any non-local host.
 *
 * A product's first units per box: a person says what the stock number meant, and "boxes" turns the per-piece numbers
 * into pieces in the same write. Rows PI-1 to PI-14 of the test plan. Prices are never touched (L-332).
 */
import { MovementType, Prisma } from "@prisma/client";
import type { PackAsk } from "@routeflow/types";
import { Test, TestingModule } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { AuditService } from "../audit/audit.service";
import { AddonService } from "../billing/addon.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { FeatureConfigService } from "../billing/feature-config.service";
import { FeatureOverrideService } from "../billing/feature-override.service";
import { PlanCatalogService } from "../billing/plan-catalog.service";
import { estimateCogs, fetchCostIndex } from "../common/invoiced-sales";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { withImportPackReading } from "../import/import-pack-reading";
import { plainOrder } from "./testing/plain-order";
import { foldLedger } from "../inventory/fold-ledger";
import { applyStockMovements } from "../inventory/stock-movements";
import { PrismaService } from "../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { entitlementAuthorityFromEntitlements } from "../testing/entitlement-authority-provider";
import { ProductsService } from "./products.service";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const FILE = "pack-intro.db.spec.ts";
const run = randomUUID().slice(0, 8);
let seq = 0;

describeDb("SA-946 / SA-961: a product's first units per box", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let products: ProductsService;
  let mode: "on" | "off" = "off";
  const tenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProductsService,
        { provide: PrismaService, useValue: prisma },
        { provide: AuditService, useValue: { log: jest.fn().mockResolvedValue(undefined) } },
        { provide: StorageService, useValue: { presignedUrls: jest.fn().mockResolvedValue([]) } },
        { provide: AddonService, useValue: { hasAddon: jest.fn().mockResolvedValue(false) } },
        {
          provide: SystemConfigService,
          useValue: {
            get: jest.fn().mockResolvedValue(null),
            getAll: jest.fn().mockResolvedValue({}),
          },
        },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn(async () => true) } },
        entitlementAuthorityFromEntitlements,
        { provide: FeatureOverrideService, useValue: { get: jest.fn().mockResolvedValue(null) } },
        {
          provide: PlanCatalogService,
          useValue: { upgradeTargetForFlag: jest.fn().mockResolvedValue(null) },
        },
        { provide: RouteFlowGateway, useValue: { emitProductUpdated: jest.fn() } },
        {
          provide: FeatureConfigService,
          useValue: { getEffectiveMode: jest.fn(async () => mode) },
        },
      ],
    }).compile();
    products = module.get(ProductsService);
  });

  afterAll(async () => {
    for (const tenantId of tenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await (async () => {
        await prisma.stockLot.deleteMany({ where: { product: { tenantId } } });
        await prisma.stockCountLine.deleteMany({ where: { tenantId } });
        await prisma.stockCountSession.deleteMany({ where: { tenantId } });
        await prisma.stockMovement.deleteMany({ where: { tenantId } });
        await prisma.auditLog.deleteMany({ where: { tenantId } });
        await prisma.orderItem.deleteMany({ where: { tenantId } });
        await prisma.order.deleteMany({ where: { tenantId } });
        await prisma.customer.deleteMany({ where: { tenantId } });
        await prisma.user.deleteMany({ where: { tenantId } });
        await prisma.vendorBill.deleteMany({ where: { tenantId } });
        await prisma.product.deleteMany({ where: { tenantId, parentProductId: { not: null } } });
        await prisma.product.deleteMany({ where: { tenantId } });
        await prisma.tenant.delete({ where: { id: tenantId } });
      })().catch(() => {
        // Best-effort cleanup must never mask a test's own result.
      });
    }
    await prisma?.$disconnect();
  });

  beforeEach(() => {
    mode = "off";
  });

  async function tenantOf(label: string): Promise<string> {
    seq += 1;
    const slug = assertTestTenant(`qa-pack-${run}-${seq}-${label}`, FILE);
    const tenant = await prisma.tenant.create({ data: { slug, name: slug } });
    tenantIds.push(tenant.id);
    return tenant.id;
  }

  const productIn = (tenantId: string, data: Record<string, unknown> = {}) =>
    prisma.product.create({
      data: {
        tenantId,
        name: `Pack ${randomUUID().slice(0, 6)}`,
        sku: `PI-${randomUUID().slice(0, 8)}`,
        unit: "Box",
        pricePerUnit: "24.00",
        priceTier2: "22.00",
        ...data,
      } as any,
    });
  /** Today's shape of the case the rulings name: 50 on hand, cost 2.00, no pack. */
  const stocked = (tenantId: string, data: Record<string, unknown> = {}) =>
    productIn(tenantId, { currentStock: 50, averageCost: "2.0000", ...data });

  const saveEditor = (tenantId: string, id: string, dto: Record<string, unknown>) =>
    tenantCtx.run(tenantId, () =>
      products.update(
        id,
        { expectedUnitsPerBox: null, ...dto } as any,
        {
          packPrecondition: "client",
          actorId: null,
          // W-1504 R9: the editor is the STAFF cost door, as products.controller.ts passes it
          costVia: "STAFF",
        } as any,
      ),
    );
  const saveImport = (tenantId: string, id: string, unitsPerBox: number) =>
    tenantCtx.run(tenantId, () =>
      products.update(
        id,
        withImportPackReading({ unitsPerBox }) as any,
        {
          packPrecondition: "internal",
          suppressEmit: true,
        } as any,
      ),
    );

  const row = (id: string) => prisma.product.findUniqueOrThrow({ where: { id } });
  const money = async (id: string) => {
    const p = await row(id);
    return [Number(p.pricePerUnit), Number(p.priceTier2)];
  };
  const movements = (id: string) =>
    prisma.stockMovement.findMany({
      where: { productId: id },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
  const audits = (id: string) =>
    prisma.auditLog.findMany({
      where: { entityId: id, action: AUDIT_ACTIONS.PRODUCT_PACK_INTRODUCED },
      orderBy: { createdAt: "asc" },
    });
  const refusalCode = (saving: Promise<unknown>) =>
    saving.then(
      () => "saved",
      (e) => e?.response?.code ?? e?.message,
    );

  it("PI-1: a pack on a product holding stock, no answer: 409, and nothing is written", async () => {
    const tenantId = await tenantOf("pi1");
    const p = await stocked(tenantId);

    expect(await refusalCode(saveEditor(tenantId, p.id, { unitsPerBox: 10 }))).toBe(
      API_ERROR_CODES.PACK_READING_REQUIRED,
    );

    const after = await row(p.id);
    expect(after.unitsPerBox).toBeNull();
    expect(Number(after.currentStock)).toBe(50);
    expect(await movements(p.id)).toHaveLength(0);
    expect(await audits(p.id)).toHaveLength(0);
  });

  it("PI-2: the box answer turns stock, reorder levels, cost and open lots into pieces; prices stay", async () => {
    const tenantId = await tenantOf("pi2");
    const p = await stocked(tenantId, {
      standardCost: "3.0000",
      reorderPoint: 5,
      reorderQty: 7,
    });
    const open = await prisma.stockLot.create({
      data: { tenantId, productId: p.id, qty: 60, remainingQty: 50, unitCost: "2.0000" },
    });
    const usedUp = await prisma.stockLot.create({
      data: { tenantId, productId: p.id, qty: 40, remainingQty: 0, unitCost: "1.5000" },
    });

    await saveEditor(tenantId, p.id, { unitsPerBox: 10, packReading: "box" });

    const after = await row(p.id);
    expect(after.unitsPerBox).toBe(10);
    expect(Number(after.currentStock)).toBe(500);
    expect(Number(after.averageCost)).toBe(0.2);
    expect(Number(after.standardCost)).toBe(0.3);
    expect([after.reorderPoint, after.reorderQty]).toEqual([50, 70]);
    expect(await money(p.id)).toEqual([24, 22]);

    const lot = await prisma.stockLot.findUniqueOrThrow({ where: { id: open.id } });
    expect([Number(lot.qty), Number(lot.remainingQty), Number(lot.unitCost)]).toEqual([
      600, 500, 0.2,
    ]);
    const spent = await prisma.stockLot.findUniqueOrThrow({ where: { id: usedUp.id } });
    expect([Number(spent.qty), Number(spent.remainingQty), Number(spent.unitCost)]).toEqual([
      40, 0, 1.5,
    ]);

    // W-1504 R9 (#4702 R-588): the box answer's scaled standard cost writes ONE cost row, in the save's transaction.
    const costRows = await prisma.auditLog.findMany({
      where: { entityId: p.id, action: "product.cost-changed" },
    });
    expect(costRows).toHaveLength(1);
    expect(costRows[0]).toMatchObject({ userId: null, impersonatedBy: null });
    expect(costRows[0].meta).toMatchObject({
      via: "STAFF",
      before: { standardCost: 3 },
      after: { standardCost: 0.3 },
    });
  });

  it("PI-3: the box answer appends one adjustment and one cost row, and one audit row", async () => {
    const tenantId = await tenantOf("pi3");
    const p = await stocked(tenantId);

    await saveEditor(tenantId, p.id, { unitsPerBox: 10, packReading: "box" });

    const rows = await movements(p.id);
    expect(rows.map((m) => m.type)).toEqual([MovementType.ADJUSTMENT, MovementType.COST_BASIS]);
    expect(Number(rows[0].quantity)).toBe(450);
    expect(Number(rows[0].stockAfter)).toBe(500);
    expect(rows[0].reason).toBe("OTHER");
    expect(rows[0].reasonNote).toBe("Units per box set to 10");
    expect(Number(rows[1].quantity)).toBe(0);
    expect(Number(rows[1].unitCost)).toBe(0.2);
    expect(Number(rows[1].avgCostAfter)).toBe(0.2);

    const [audit, ...more] = await audits(p.id);
    expect(more).toHaveLength(0);
    expect(audit.meta).toEqual({
      from: null,
      to: 10,
      reading: "box",
      stockBefore: 50,
      stockAfter: 500,
      costBefore: 2,
      costAfter: 0.2,
    });
  });

  it("PI-4: the piece answer changes nothing but the pack, and says so in the audit row", async () => {
    const tenantId = await tenantOf("pi4");
    const p = await stocked(tenantId, { reorderPoint: 5 });

    await saveEditor(tenantId, p.id, { unitsPerBox: 10, packReading: "piece" });

    const after = await row(p.id);
    expect(after.unitsPerBox).toBe(10);
    expect(Number(after.currentStock)).toBe(50);
    expect(Number(after.averageCost)).toBe(2);
    expect(after.reorderPoint).toBe(5);
    expect(await movements(p.id)).toHaveLength(0);
    const [audit] = await audits(p.id);
    expect(audit.meta).toEqual({
      from: null,
      to: 10,
      reading: "piece",
      stockBefore: 50,
      stockAfter: 50,
      costBefore: 2,
      costAfter: 2,
    });
  });

  it("PI-5 (SA-961 R1): the import reads as pieces: 50 and 2.0000 stay, one audit row says piece", async () => {
    const tenantId = await tenantOf("pi5");
    const p = await stocked(tenantId);

    await saveImport(tenantId, p.id, 10);

    const after = await row(p.id);
    expect(after.unitsPerBox).toBe(10);
    expect(Number(after.currentStock)).toBe(50);
    expect(Number(after.averageCost)).toBe(2);
    const [audit, ...more] = await audits(p.id);
    expect(more).toHaveLength(0);
    expect((audit.meta as { reading: string }).reading).toBe("piece");
  });

  it("PI-6: nothing held: no question, no conversion", async () => {
    const tenantId = await tenantOf("pi6");
    const p = await productIn(tenantId, { reorderPoint: 5 });

    await saveEditor(tenantId, p.id, { unitsPerBox: 10 });

    const after = await row(p.id);
    expect(after.unitsPerBox).toBe(10);
    expect(after.reorderPoint).toBe(5);
    expect(await movements(p.id)).toHaveLength(0);
  });

  it("PI-7: a cost and no stock still asks; the box answer moves only the cost", async () => {
    const tenantId = await tenantOf("pi7");
    const p = await productIn(tenantId, { averageCost: "2.0000" });

    expect(await refusalCode(saveEditor(tenantId, p.id, { unitsPerBox: 10 }))).toBe(
      API_ERROR_CODES.PACK_READING_REQUIRED,
    );
    await saveEditor(tenantId, p.id, { unitsPerBox: 10, packReading: "box" });

    const after = await row(p.id);
    expect(Number(after.currentStock)).toBe(0);
    expect(Number(after.averageCost)).toBe(0.2);
    expect((await movements(p.id)).map((m) => m.type)).toEqual([MovementType.COST_BASIS]);
  });

  it("PI-8: a pack of 1 or a pack already set is not an introduction: no question, no conversion", async () => {
    const tenantId = await tenantOf("pi8");
    const one = await stocked(tenantId);
    await saveEditor(tenantId, one.id, { unitsPerBox: 1 });
    expect(Number((await row(one.id)).currentStock)).toBe(50);
    expect(await audits(one.id)).toHaveLength(0);

    const set = await stocked(tenantId, { unitsPerBox: 10 });
    await saveEditor(tenantId, set.id, {
      unitsPerBox: 12,
      expectedUnitsPerBox: 10,
      packReading: "box",
    });
    expect(Number((await row(set.id)).currentStock)).toBe(50);
    expect(await audits(set.id)).toHaveLength(0);
  });

  it("PI-9: a stored pack of 1 behaves as blank, so 1 to N is an introduction", async () => {
    const tenantId = await tenantOf("pi9");
    const p = await stocked(tenantId, { unitsPerBox: 1 });

    expect(
      await refusalCode(saveEditor(tenantId, p.id, { unitsPerBox: 10, expectedUnitsPerBox: 1 })),
    ).toBe(API_ERROR_CODES.PACK_READING_REQUIRED);
    await saveEditor(tenantId, p.id, {
      unitsPerBox: 10,
      expectedUnitsPerBox: 1,
      packReading: "box",
    });
    expect(Number((await row(p.id)).currentStock)).toBe(500);
  });

  it("PI-10: a replay and a double-tap convert once", async () => {
    const tenantId = await tenantOf("pi10");
    const p = await stocked(tenantId);

    const box = { unitsPerBox: 10, packReading: "box" };
    await Promise.all(
      [1, 2].map(() =>
        tenantCtx.run(tenantId, () =>
          products.update(p.id, box as any, { packPrecondition: "internal" } as any),
        ),
      ),
    );
    await tenantCtx.run(tenantId, () =>
      products.update(p.id, box as any, { packPrecondition: "internal" } as any),
    );

    expect(Number((await row(p.id)).currentStock)).toBe(500);
    expect(Number((await row(p.id)).averageCost)).toBe(0.2);
    expect(await audits(p.id)).toHaveLength(1);
  });

  it("PI-11: stock that wouldn't fit its column refuses the save and writes nothing", async () => {
    const tenantId = await tenantOf("pi11");
    const p = await stocked(tenantId, { currentStock: 5_000_000 });

    expect(
      await refusalCode(saveEditor(tenantId, p.id, { unitsPerBox: 10, packReading: "box" })),
    ).toBe(API_ERROR_CODES.PACK_CONVERSION_TOO_LARGE);

    const after = await row(p.id);
    expect(after.unitsPerBox).toBeNull();
    expect(Number(after.currentStock)).toBe(5_000_000);
    expect(await movements(p.id)).toHaveLength(0);
  });

  it("PI-12: the ledger's own fold agrees with the converted product, so a cost recompute can't undo it", async () => {
    const tenantId = await tenantOf("pi12");
    const p = await productIn(tenantId);
    await prisma.$transaction((tx) =>
      applyStockMovements(tx, tenantId, [
        {
          productId: p.id,
          type: MovementType.PURCHASE,
          quantity: 50,
          unitCost: 2 as any,
          average: { receive: 2 as any },
        },
      ]),
    );

    await saveEditor(tenantId, p.id, { unitsPerBox: 10, packReading: "box" });

    const fold = foldLedger(
      (await movements(p.id)).map((m) => ({
        type: m.type,
        quantity: m.quantity,
        unitCost: m.unitCost,
        reference: m.reference,
      })),
      { isStandard: false, averageCost: null },
    );
    expect(Number(fold.stock)).toBe(500);
    expect(Number(fold.avg)).toBe(0.2);
    expect(Number((await row(p.id)).averageCost)).toBe(0.2);
  });

  it("PI-13: a reorder level or standard cost typed in the same save is kept as typed", async () => {
    const tenantId = await tenantOf("pi13");
    const p = await stocked(tenantId, { reorderPoint: 5, standardCost: "3.0000" });

    await saveEditor(tenantId, p.id, {
      unitsPerBox: 10,
      packReading: "box",
      reorderPoint: 99,
      standardCost: "1.2500",
    });

    const after = await row(p.id);
    expect(after.reorderPoint).toBe(99);
    expect(Number(after.standardCost)).toBe(1.25);
    expect(Number(after.currentStock)).toBe(500);
  });

  it.each(["on", "off"] as const)(
    "PI-14 (family mode %s): a family's or variant's first pack moves no price",
    async (familyMode) => {
      mode = familyMode;
      const tenantId = await tenantOf(`pi14${familyMode}`);
      const family = await stocked(tenantId, { kind: "FAMILY" });
      const variant = await stocked(tenantId, {
        kind: "VARIANT",
        parentProductId: family.id,
      });

      await saveEditor(tenantId, family.id, { unitsPerBox: 12, packReading: "box" });
      expect(await money(family.id)).toEqual([24, 22]);
      expect(await money(variant.id)).toEqual([24, 22]);
      expect(Number((await row(variant.id)).currentStock)).toBe(50);
      expect((await row(variant.id)).unitsPerBox).toBeNull();

      await saveEditor(tenantId, variant.id, { unitsPerBox: 6, packReading: "box" });
      expect(await money(variant.id)).toEqual([24, 22]);
      expect(await money(family.id)).toEqual([24, 22]);
      expect(Number((await row(variant.id)).currentStock)).toBe(300);
      expect(Number((await row(family.id)).currentStock)).toBe(600);
    },
  );

  describe("W-2159: the cost answer", () => {
    const admin = (tenantId: string) => ({ sub: randomUUID(), tenantId, role: "TENANT_ADMIN" });
    const saveAs = (tenantId: string, id: string, dto: Record<string, unknown>, viewer?: object) =>
      tenantCtx.run(tenantId, () =>
        products.update(
          id,
          { expectedUnitsPerBox: null, ...dto } as any,
          { packPrecondition: "client", actorId: null, costVia: "STAFF", viewer } as any,
        ),
      );
    const costBasisRows = async (id: string) =>
      (await movements(id)).filter((m) => m.type === MovementType.COST_BASIS);

    it("Pieces + box cost writes one hand-set COST_BASIS in the pack transaction", async () => {
      const tenantId = await tenantOf("ca1");
      const p = await productIn(tenantId, { currentStock: 40, averageCost: "37.5000" });
      const lot = await prisma.stockLot.create({
        data: { tenantId, productId: p.id, qty: 40, remainingQty: 40, unitCost: "37.5000" },
      });

      await saveAs(
        tenantId,
        p.id,
        { unitsPerBox: 5, packReading: "piece", costAnswer: "box" },
        admin(tenantId),
      );

      const after = await row(p.id);
      expect(Number(after.averageCost)).toBe(7.5);
      expect(Number(after.currentStock)).toBe(40);
      const pins = await costBasisRows(p.id);
      expect(pins).toHaveLength(1);
      expect(pins[0].notes).not.toMatch(/^Units per box set to /);
      const [audit] = await audits(p.id);
      expect(audit.meta).toMatchObject({ reading: "piece", costAnswer: "box", costPinned: 7.5 });
      const kept = await prisma.stockLot.findUniqueOrThrow({ where: { id: lot.id } });
      expect(Number(kept.unitCost)).toBe(37.5);
    });

    it("Boxes + piece cost restores the exact cost the customer typed", async () => {
      const tenantId = await tenantOf("ca2");
      const p = await productIn(tenantId, { currentStock: 4, averageCost: "10.0000" });
      await saveAs(
        tenantId,
        p.id,
        { unitsPerBox: 3, packReading: "box", costAnswer: "piece" },
        admin(tenantId),
      );
      const after = await row(p.id);
      expect(Number(after.currentStock)).toBe(12);
      expect(Number(after.averageCost)).toBe(10);
    });

    it("a STANDARD product's pin is not overwritten by the scaled standard cost", async () => {
      const tenantId = await tenantOf("ca3");
      const p = await productIn(tenantId, {
        currentStock: 4,
        costingMethod: "STANDARD",
        standardCost: "10.0000",
      });
      await saveAs(
        tenantId,
        p.id,
        { unitsPerBox: 5, packReading: "box", costAnswer: "piece" },
        admin(tenantId),
      );
      expect(Number((await row(p.id)).standardCost)).toBe(10);
    });

    it("costAnswer that pins is refused for a caller who may not see cost", async () => {
      const tenantId = await tenantOf("ca4");
      const p = await productIn(tenantId, { currentStock: 40, averageCost: "37.5000" });
      // An operator with no permissions row holds no group: PRICING is denied (fail closed).
      const operator = { sub: randomUUID(), tenantId, role: "OPERATOR" };
      const dto = { unitsPerBox: 5, packReading: "piece", costAnswer: "box" };

      await expect(saveAs(tenantId, p.id, dto, operator)).rejects.toMatchObject({ status: 403 });
      await expect(saveAs(tenantId, p.id, dto)).rejects.toMatchObject({ status: 403 });

      const after = await row(p.id);
      expect(after.unitsPerBox).toBeNull();
      expect(Number(after.averageCost)).toBe(37.5);
      expect(await movements(p.id)).toHaveLength(0);
      expect(await audits(p.id)).toHaveLength(0);
    });

    it("costAnswer without packReading still asks", async () => {
      const tenantId = await tenantOf("ca5");
      const p = await productIn(tenantId, { currentStock: 40, averageCost: "37.5000" });
      expect(
        await refusalCode(
          saveAs(tenantId, p.id, { unitsPerBox: 5, costAnswer: "box" }, admin(tenantId)),
        ),
      ).toBe(API_ERROR_CODES.PACK_READING_REQUIRED);
      expect(await movements(p.id)).toHaveLength(0);
      expect((await row(p.id)).unitsPerBox).toBeNull();
    });
  });

  /** W-2213: bills and sales entered in different units. A box holds 5 and sells for 55.00 unless a row says so. */
  describe("W-2213: one answer per source", () => {
    const admin = (tenantId: string) => ({ sub: randomUUID(), tenantId, role: "TENANT_ADMIN" });
    const save = (
      tenantId: string,
      id: string,
      dto: Record<string, unknown> = {},
      viewer: object | undefined = admin(tenantId),
    ) =>
      tenantCtx.run(tenantId, () =>
        products.update(
          id,
          { expectedUnitsPerBox: null, unitsPerBox: 5, ...dto } as any,
          { packPrecondition: "client", actorId: null, costVia: "STAFF", viewer } as any,
        ),
      );
    const askOf = (...args: Parameters<typeof save>): Promise<PackAsk> =>
      save(...args).then(
        () => Promise.reject(new Error("saved without asking")),
        (e) => e.response.ask,
      );
    const answers = (received: string, sold: string) => ({
      receivedReading: received,
      packReading: sold,
    });
    const figures = async (id: string) => {
      const p = await row(id);
      return [Number(p.currentStock), Number(p.averageCost)];
    };
    const move = (tenantId: string, rows: object[]) =>
      tenantCtx.run(tenantId, () =>
        prisma.tenantTransaction((tx) => applyStockMovements(tx as any, tenantId, rows as any)),
      );
    type Bill = { qty: number; cost: number; packSize?: number };
    /** Received bills, then one delivered order of `sold` at `price`. */
    async function history(
      label: string,
      bills: Bill[],
      sold: number,
      price = 55,
      data: Record<string, unknown> = {},
    ) {
      const tenantId = await tenantOf(label);
      const p = await productIn(tenantId, { pricePerUnit: "55.00", ...data });
      for (const [i, b] of bills.entries()) {
        const billNumber = `BILL-${label}-${i}`;
        // eslint-disable-next-line no-await-in-loop
        await prisma.vendorBill.create({
          data: {
            tenantId,
            billNumber,
            totalOwed: b.qty * b.cost,
            items: {
              create: {
                tenantId,
                productId: p.id,
                description: "Widget",
                qty: b.qty,
                unitCost: b.cost,
                packSize: b.packSize,
              },
            },
          },
        });
        const unitCost = new Prisma.Decimal(b.cost).div(b.packSize ?? 1);
        // eslint-disable-next-line no-await-in-loop
        await move(tenantId, [
          {
            productId: p.id,
            type: MovementType.PURCHASE,
            quantity: b.qty * (b.packSize ?? 1),
            unitCost,
            average: { receive: unitCost },
            reference: billNumber,
          },
        ]);
      }
      if (sold > 0) await sell(tenantId, p.id, sold, price);
      return { tenantId, id: p.id };
    }
    /** `moved`: what the stock row says went out, when a size was set at the time. */
    async function sell(tenantId: string, id: string, qty: number, price: number, moved = qty) {
      const reference = await plainOrder(prisma, tenantId, id, qty, price);
      await move(tenantId, [
        { productId: id, type: MovementType.SALE, quantity: -moved, average: "keep", reference },
      ]);
    }
    const openCount = async (tenantId: string, productId: string) => {
      const slug = randomUUID().slice(0, 8);
      const user = await prisma.user.create({
        data: { tenantId, email: `${slug}@example.invalid`, username: slug, role: "TENANT_ADMIN" },
      });
      const line = { tenantId, productId, countedQty: 60, expectedQty: 92, countedById: user.id };
      await prisma.stockCountSession.create({
        data: { tenantId, startedById: user.id, lines: { create: line } } as any,
      });
    };
    const PIECES = { qty: 100, cost: 10 };
    const BOXES = { qty: 20, cost: 50 };

    it("PI-15: 100 pieces in at 10.00, 8 boxes out: the question holds both, filled in, and 60 at 10.0000", async () => {
      const { tenantId, id } = await history("pi15", [PIECES], 8);
      const ask = await askOf(tenantId, id);
      expect(ask.boxPrice).toBe(55);
      expect(ask.rows).toEqual([
        { side: "received", qty: 100, each: 10, suggested: "piece" },
        { side: "sold", qty: 8, each: 55, suggested: "box" },
      ]);
      expect(ask.outcomes).toHaveLength(4);
      expect(ask.outcomes).toContainEqual({
        received: "piece",
        sold: "box",
        stock: 60,
        average: 10,
      });
      expect(await figures(id)).toEqual([92, 10]);
    });

    it("PI-16: the answer piece / box saves 60 at 10.0000 and records each source", async () => {
      const { tenantId, id } = await history("pi16", [PIECES], 8);
      await save(tenantId, id, answers("piece", "box"));
      expect(await figures(id)).toEqual([60, 10]);
      const [audit] = await audits(id);
      expect(audit.meta).toMatchObject({
        reading: "box",
        receivedReading: "piece",
        stockBefore: 92,
        stockAfter: 60,
      });
    });

    it("PI-17: 20 boxes in, 8 singles out, answer box / piece: 92 at 10.0000", async () => {
      const { tenantId, id } = await history("pi17", [BOXES], 8, 12);
      await save(tenantId, id, answers("box", "piece"));
      expect(await figures(id)).toEqual([92, 10]);
    });

    it("PI-18: a bill that stated 20 boxes of 5 came in as pieces, and is filled in so: 60 at 10.0000", async () => {
      const { tenantId, id } = await history("pi18", [{ ...BOXES, packSize: 5 }], 8);
      const ask = await askOf(tenantId, id);
      expect(ask.rows.map((r) => [r.side, r.qty, r.suggested])).toEqual([
        ["received", 100, "piece"],
        ["sold", 8, "box"],
      ]);
      await save(tenantId, id, answers("piece", "box"));
      expect(await figures(id)).toEqual([60, 10]);
    });

    it("PI-19: bought again dearer: 160, and the average stays today's 11.0417", async () => {
      const { tenantId, id } = await history("pi19", [PIECES], 8);
      await move(tenantId, [
        {
          productId: id,
          type: MovementType.PURCHASE,
          quantity: 100,
          unitCost: 12,
          average: { receive: new Prisma.Decimal(12) },
          reference: "BILL-pi19-1",
        },
      ]);
      await save(tenantId, id, answers("piece", "box"));
      expect(await figures(id)).toEqual([160, 11.0417]);
    });

    it("PI-20: every outcome shown is the one saved", async () => {
      const shown = await history("pi20", [PIECES], 8);
      const ask = await askOf(shown.tenantId, shown.id);
      expect(ask.stock).toBe(92);
      expect(ask.outcomes.map((o) => o.stock)).toEqual([92, 60, 492, 460]);
      for (const [i, o] of ask.outcomes.entries()) {
        // eslint-disable-next-line no-await-in-loop
        const { tenantId, id } = await history(`pi20-${i}`, [PIECES], 8);
        // eslint-disable-next-line no-await-in-loop
        await save(tenantId, id, answers(o.received, o.sold));
        // eslint-disable-next-line no-await-in-loop
        expect(await figures(id)).toEqual([o.stock, o.average]);
      }
    });

    it("PI-21: without cost access the question has no cost figure, and its answer saves", async () => {
      const { tenantId, id } = await history("pi21", [PIECES], 8);
      const operator = { sub: randomUUID(), tenantId, role: "OPERATOR" };
      const ask = await askOf(tenantId, id, {}, operator);
      expect(JSON.stringify(ask)).not.toMatch(/average|cost/);
      expect(ask.rows[0]).not.toHaveProperty("each");
      await save(tenantId, id, answers("piece", "box"), operator);
      expect((await figures(id))[0]).toBe(60);
    });

    it("PI-33: an operator's question differs only in the price, for ten prices", async () => {
      const { tenantId, id } = await history("pi33", [PIECES], 0);
      const operator = { sub: randomUUID(), tenantId, role: "OPERATOR" };
      const bodies = new Set<string>();
      for (const price of [1, 5, 10, 20, 40, 55, 80, 160, 320, 640]) {
        // eslint-disable-next-line no-await-in-loop
        const { boxPrice, ...body } = await askOf(tenantId, id, { pricePerUnit: price }, operator);
        expect(boxPrice).toBe(price);
        bodies.add(JSON.stringify(body));
      }
      expect(bodies.size).toBe(1);
    });

    /** Today's question: a 409 with nothing in it to tell the sources apart, then one answer for everything. */
    async function today(build: () => Promise<{ tenantId: string; id: string }>, want: number[]) {
      for (const [i, reading] of ["piece", "box"].entries()) {
        // eslint-disable-next-line no-await-in-loop
        const { tenantId, id } = await build();
        // eslint-disable-next-line no-await-in-loop
        expect(await askOf(tenantId, id)).toBeUndefined();
        // eslint-disable-next-line no-await-in-loop
        await save(tenantId, id, { packReading: reading });
        // eslint-disable-next-line no-await-in-loop
        expect((await figures(id))[0]).toBe(want[i]);
      }
    }

    it("PI-34: size 1 on a delivered line, 20 boxes in, 19 out: today's question, 1 or 5", () =>
      today(async () => {
        const w = await history("pi34", [BOXES], 19);
        await prisma.orderItem.updateMany({
          where: { productId: w.id },
          data: { unitsPerBox: 1 },
        });
        return w;
      }, [1, 5]));

    it("PI-35: 10 at 10.00 and 20 at 50.00, 4 boxes out: today's question, 26 or 130", () =>
      today(() => history("pi35", [{ qty: 10, cost: 10 }, BOXES], 4), [26, 130]));

    it("PI-36: 100 at 10.00 and 20 at 50.00, 8 out: today's question, 112 or 560", () =>
      today(() => history("pi36", [PIECES, BOXES], 8), [112, 560]));

    it("PI-37: 30 pieces in, 20 singles and 1 box out: today's question, 9 or 45", () =>
      today(async () => {
        const w = await history("pi37", [{ qty: 30, cost: 10 }], 20, 11);
        await sell(w.tenantId, w.id, 1, 55);
        return w;
      }, [9, 45]));

    it("PI-38: 20 boxes put back and received again as 100 pieces: both filled in, 60 at 10.0000", async () => {
      const { tenantId, id } = await history("pi38", [BOXES], 0);
      const receipt = { productId: id, type: MovementType.PURCHASE, reference: "BILL-pi38-0" };
      const [was, is] = [new Prisma.Decimal(50), new Prisma.Decimal(10)];
      await move(tenantId, [
        { ...receipt, quantity: -20, unitCost: was, average: { reverse: was } },
        { ...receipt, quantity: 100, unitCost: is, average: { receive: is } },
      ]);
      await sell(tenantId, id, 8, 55);
      const ask = await askOf(tenantId, id);
      expect(ask.rows.map((r) => [r.side, r.qty, r.suggested])).toEqual([
        ["received", 100, "piece"],
        ["sold", 8, "box"],
      ]);
      await save(tenantId, id, answers("piece", "box"));
      expect(await figures(id)).toEqual([60, 10]);
    });

    /** What a save leaves, without the ids and times that differ between two products. */
    const left = async (id: string) => {
      const p = await row(id);
      const strip = ({ meta }: { meta: unknown }) => meta;
      const lots = await prisma.stockLot.findMany({ where: { productId: id } });
      return {
        product: [p.unitsPerBox, p.currentStock, p.averageCost, p.reorderPoint].map(String),
        lots: lots.map((l) => [l.qty, l.remainingQty, l.unitCost].map(Number)),
        rows: (await movements(id)).map((m) =>
          [m.type, m.quantity, m.unitCost, m.notes].map(String),
        ),
        audit: (await audits(id)).map(strip),
      };
    };
    type Shape = (w: { tenantId: string; id: string }) => Promise<unknown>;
    const adjust =
      (over: object): Shape =>
      ({ tenantId, id }) =>
        move(tenantId, [
          { productId: id, type: MovementType.ADJUSTMENT, quantity: -2, average: "keep", ...over },
        ]);
    const opening: Shape = ({ id }) =>
      prisma.stockMovement.updateMany({
        where: { productId: id, type: MovementType.PURCHASE },
        data: { reference: null },
      });
    it.each([
      ["an opening stock", opening, 92, 460],
      ["a return", adjust({ type: MovementType.RETURN, quantity: 1 }), 93, 465],
      ["a count", adjust({ quantity: -32, notes: "mode=REPLACE counted=60" }), 60, 300],
      ["a correction", adjust({}), 90, 450],
      [
        "a typed cost",
        adjust({
          type: MovementType.COST_BASIS,
          quantity: 0,
          unitCost: new Prisma.Decimal(9),
          average: { set: new Prisma.Decimal(9) },
        }),
        92,
        460,
      ],
      [
        "an open own-unit line",
        ({ id }) =>
          prisma.orderItem.updateMany({
            where: { productId: id },
            data: { unitLabel: "Case" },
          }),
        92,
        API_ERROR_CODES.PACK_OPEN_LINES,
      ],
      [
        "an open count",
        ({ tenantId, id }) => openCount(tenantId, id),
        92,
        API_ERROR_CODES.PRODUCT_IN_OPEN_COUNT,
      ],
      [
        "a product asked before",
        async ({ tenantId, id }) => {
          await save(tenantId, id, { packReading: "piece" });
          await prisma.product.update({ where: { id }, data: { unitsPerBox: null } });
        },
        92,
        460,
      ],
    ] as [string, Shape, number, number | string][])(
      "PI-39: off the list is today's save: %s",
      async (name, shape, pieces, boxes) => {
        for (const [reading, want] of [
          ["piece", pieces],
          ["box", boxes],
        ] as const) {
          const ends: unknown[] = [];
          for (const dto of [{ packReading: reading }, answers(reading, reading)]) {
            // eslint-disable-next-line no-await-in-loop
            const w = await history(`pi39${name.replace(/\W/g, "")}`.slice(0, 20), [PIECES], 8);
            // eslint-disable-next-line no-await-in-loop
            await prisma.stockLot.create({
              data: {
                ...{ tenantId: w.tenantId, productId: w.id },
                qty: 100,
                remainingQty: 92,
                unitCost: 10,
              },
            });
            // eslint-disable-next-line no-await-in-loop
            await prisma.order.updateMany({
              where: { tenantId: w.tenantId },
              data: { status: "CONFIRMED" },
            });
            // eslint-disable-next-line no-await-in-loop
            await shape(w);
            // eslint-disable-next-line no-await-in-loop
            expect(await askOf(w.tenantId, w.id)).toBeUndefined();
            // eslint-disable-next-line no-await-in-loop
            const code = await refusalCode(save(w.tenantId, w.id, dto));
            // eslint-disable-next-line no-await-in-loop
            expect(code === "saved" ? (await figures(w.id))[0] : code).toBe(want);
            // eslint-disable-next-line no-await-in-loop
            ends.push(await left(w.id));
          }
          expect(ends[1]).toEqual(ends[0]);
        }
      },
    );

    it("PI-39: an opening stock of 100 pieces, its cost typed for a box: 100 at 10.0000", async () => {
      const w = await history("pi39cost", [{ qty: 100, cost: 50 }], 0);
      await opening(w);
      expect(await askOf(w.tenantId, w.id)).toBeUndefined();
      await save(w.tenantId, w.id, { packReading: "piece", costAnswer: "box" });
      expect(await figures(w.id)).toEqual([100, 10]);
    });

    it.each([
      ["a count is posted", adjust({ quantity: -32, notes: "mode=REPLACE counted=60" })],
      ["an open count takes the product", ({ tenantId, id }) => openCount(tenantId, id)],
      [
        "the only bill is put back",
        ({ tenantId, id }) => {
          const unitCost = new Prisma.Decimal(10);
          const receipt = { productId: id, type: MovementType.PURCHASE, reference: "BILL-pi40-0" };
          return move(tenantId, [
            { ...receipt, quantity: -100, unitCost, average: { reverse: unitCost } },
          ]);
        },
      ],
    ] as [string, Shape][])(
      "PI-40: %s between the question and Save: asked again, nothing written",
      async (_, meanwhile) => {
        const w = await history("pi40", [PIECES], 8);
        expect((await askOf(w.tenantId, w.id)).rows).toHaveLength(2);
        await meanwhile(w);
        const before = await left(w.id);
        const again = save(w.tenantId, w.id, answers("piece", "box"));
        expect(await refusalCode(again)).toBe(API_ERROR_CODES.PACK_READING_REQUIRED);
        expect(await left(w.id)).toEqual(before);
      },
    );

    it.each([
      ["box", [460, 2]],
      ["piece", [92, 10]],
    ])("PI-22: only packReading %s sent keeps the one answer for everything", async (r, want) => {
      const { tenantId, id } = await history(`pi22${r}`, [PIECES], 8);
      await save(tenantId, id, { packReading: r });
      expect(await figures(id)).toEqual(want);
      expect((await audits(id))[0].meta).not.toHaveProperty("receivedReading");
    });

    it("PI-22: a product answered before gets the single question, and today's result", async () => {
      const { tenantId, id } = await history("pi22again", [PIECES], 8);
      await save(tenantId, id, answers("piece", "box"));
      await prisma.product.update({ where: { id }, data: { unitsPerBox: null } });
      expect(await askOf(tenantId, id)).toBeUndefined();
      await save(tenantId, id, answers("box", "box"));
      expect(await figures(id)).toEqual([300, 2]);
    });

    it("PI-27: pieces in, boxes out, 4 boxes sold the next day: profit cost 200", async () => {
      const { tenantId, id } = await history("pi27", [PIECES], 8);
      await save(tenantId, id, answers("piece", "box"));
      const issueDate = new Date(Date.now() + 86_400_000);
      const index = await fetchCostIndex(prisma as any, [id], issueDate);
      const line = { productId: id, qty: 20, issueDate, isTobacco: false };
      expect(estimateCogs([line], index, new Map())).toBe(200);
    });
  });
});
