/**
 * W-3422 (real Postgres, throwaway `qa-*` tenants, dummy data): a first box size of 5 on a product priced 15.00. "One
 * piece" makes the box 75.00 in the same save, so 10 pieces bill 150.00 and not 30.00. No answer: 30.00, as before. Every
 * case is saved once more without anything new, and the figures stay. Collected only by `jest.db.config.js`.
 */
import { Test } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { computeLineSubtotal } from "@routeflow/pricing";
import { AuditService } from "../audit/audit.service";
import { AddonService } from "../billing/addon.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { FeatureConfigService } from "../billing/feature-config.service";
import { FeatureOverrideService } from "../billing/feature-override.service";
import { PlanCatalogService } from "../billing/plan-catalog.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { PrismaService } from "../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { entitlementAuthorityFromEntitlements } from "../testing/entitlement-authority-provider";
import { ProductsService } from "./products.service";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const run = randomUUID().slice(0, 8);
let seq = 0;
/** What the page sends when somebody pressed "One piece": the prices they saw, which are the prices of a piece. */
const onePiece = (seen: Record<string, string>) => ({ pricesPerPiece: seen });
const seen15 = onePiece({ pricePerUnit: "15" });
const stays15 = { size: 5, levels: [15, null, null], tenPieces: 30 };
const BOX_75 = "A box of 5 now costs $75.00.";
const CHANGED = "The price stays: it was changed in the meantime.";

describeDb("W-3422: the price when a first box size is set", () => {
  let prisma: PrismaService;
  let ctx: TenantContextService;
  let products: ProductsService;
  let familyPricing: "on" | "off";
  const tenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    ctx = new TenantContextService();
    prisma = new PrismaService(ctx);
    await prisma.$connect();
    const none = jest.fn().mockResolvedValue(null);
    const module = await Test.createTestingModule({
      providers: [
        ProductsService,
        entitlementAuthorityFromEntitlements,
        { provide: PrismaService, useValue: prisma },
        { provide: AuditService, useValue: { log: none } },
        { provide: StorageService, useValue: { presignedUrls: async () => [] } },
        { provide: AddonService, useValue: { hasAddon: async () => false } },
        { provide: SystemConfigService, useValue: { get: none, getAll: async () => ({}) } },
        { provide: EntitlementsService, useValue: { hasFlag: async () => true } },
        { provide: FeatureOverrideService, useValue: { get: none } },
        { provide: PlanCatalogService, useValue: { upgradeTargetForFlag: none } },
        { provide: RouteFlowGateway, useValue: { emitProductUpdated: jest.fn() } },
        {
          provide: FeatureConfigService,
          useValue: { getEffectiveMode: async () => familyPricing },
        },
      ],
    }).compile();
    products = module.get(ProductsService);
  });
  beforeEach(() => {
    familyPricing = "off";
  });
  afterAll(async () => {
    for (const tenantId of tenantIds) {
      const where = { tenantId };
      /* eslint-disable no-await-in-loop */
      await prisma.promotion.deleteMany({ where });
      await prisma.recipe.deleteMany({ where });
      await prisma.orderTemplateItem.deleteMany({ where });
      await prisma.orderTemplate.deleteMany({ where });
      await prisma.orderItem.deleteMany({ where });
      await prisma.order.deleteMany({ where });
      await prisma.customerUnitPrice.deleteMany({ where });
      await prisma.customer.deleteMany({ where });
      await prisma.user.deleteMany({ where });
      await prisma.auditLog.deleteMany({ where });
      await prisma.stockMovement.deleteMany({ where });
      await prisma.product.deleteMany({ where: { tenantId, parentProductId: { not: null } } });
      await prisma.product.deleteMany({ where });
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
      /* eslint-enable no-await-in-loop */
    }
    await prisma?.$disconnect();
  });

  async function tenant(): Promise<string> {
    const slug = assertTestTenant(`qa-size-${run}-${++seq}`, "first-size-price.db.spec.ts");
    const { id } = await prisma.tenant.create({ data: { slug, name: slug } });
    tenantIds.push(id);
    return id;
  }
  const product = (tenantId: string, data: object = {}) =>
    prisma.product.create({
      data: {
        ...{ tenantId, name: `Widget ${randomUUID().slice(0, 6)}`, unit: "each", pricePerUnit: 15 },
        ...data,
      },
    });
  const save = (tenantId: string, id: string, dto: object) =>
    ctx.run(tenantId, () =>
      products.update(id, dto as any, {
        packPrecondition: "client",
        actorId: null,
        costVia: "STAFF",
        reparentVia: "editor",
      }),
    );
  async function prices(id: string) {
    const p = await prisma.product.findUniqueOrThrow({ where: { id } });
    const at = (v: unknown) => Number(v) || null; // the database keeps an empty level as 0
    return {
      size: p.unitsPerBox,
      levels: [p.pricePerUnit, p.priceTier2, p.priceTier3].map(at),
      tenPieces: computeLineSubtotal({
        unitPrice: Number(p.pricePerUnit),
        qty: 10,
        boxes: 2,
        pieces: 0,
        unitsPerBox: p.unitsPerBox,
      }),
    };
  }
  /** The first save, then the same page saved again without a change. Gives what the first one said about the price. */
  async function saveTwice(tenantId: string, id: string, dto: object, after: object) {
    const saved: any = await save(tenantId, id, {
      unitsPerBox: 5,
      expectedUnitsPerBox: null,
      ...dto,
    });
    expect(await prices(id)).toEqual(after);
    await save(tenantId, id, { unitsPerBox: 5, expectedUnitsPerBox: 5 });
    expect(await prices(id)).toEqual(after);
    return saved.priceNote;
  }
  async function customer(tenantId: string) {
    const email = `buyer-${run}-${++seq}@example.test`;
    const user = await prisma.user.create({
      data: { tenantId, email, username: email, role: "CUSTOMER" },
    });
    return prisma.customer.create({
      data: { tenantId, userId: user.id, businessName: "Acme Corner", contactName: "Pat" },
    });
  }
  /** An order of 10 of the product, on a line without a box size unless `line` says one. */
  const order = async (tenantId: string, productId: string, status: any, line: object = {}) =>
    prisma.order.create({
      data: {
        tenantId,
        customerId: (await customer(tenantId)).id,
        orderNumber: `T-${run}-${++seq}`,
        status,
        lineItems: {
          create: { tenantId, productId, qty: 10, unitPrice: 15, subtotal: 150, ...line },
        },
      },
    });

  it("size 5, 'one piece': 10 pieces bill 150.00, a set level too, an empty level stays empty", async () => {
    const t = await tenant();
    const p = await product(t, { priceTier2: "13.33" });
    const seen = onePiece({ pricePerUnit: "15", priceTier2: "13.33" });
    const after = { size: 5, levels: [75, 66.65, null], tenPieces: 150 };
    expect(await saveTwice(t, p.id, seen, after)).toBe(BOX_75);
    const lines = await prisma.auditLog.count({
      where: { tenantId: t, action: { contains: "price" } },
    });
    expect(lines).toBe(1);
  });

  it("not answered: 30.00 as before, and no price line is written", async () => {
    const t = await tenant();
    const p = await product(t, { priceTier2: "13.33" });
    const after = { size: 5, levels: [15, 13.33, null], tenPieces: 30 };
    const note = await saveTwice(t, p.id, {}, after);
    expect(note).toBe("$15.00 is now the price of a box of 5.");
    const lines = await prisma.auditLog.count({
      where: { tenantId: t, action: { contains: "price" } },
    });
    expect(lines).toBe(0);
  });

  it("price changed to 80.00 in between: size saved, 80.00 stays", async () => {
    const t = await tenant();
    const p = await product(t);
    await prisma.product.update({ where: { id: p.id }, data: { pricePerUnit: 80 } });
    const after = { size: 5, levels: [80, null, null], tenPieces: 160 };
    expect(await saveTwice(t, p.id, seen15, after)).toBe(CHANGED);
  });

  it("customer's own price of 14.00 a piece: unchanged and named", async () => {
    const t = await tenant();
    const p = await product(t);
    const c = await customer(t);
    await prisma.customerUnitPrice.create({
      data: { tenantId: t, customerId: c.id, productId: p.id, unitRef: "base", price: 14 },
    });
    const after = { size: 5, levels: [75, null, null], tenPieces: 150 };
    expect(await saveTwice(t, p.id, seen15, after)).toBe(
      `${BOX_75} Customers with a price of their own: 1. Check them.`,
    );
    const own = await prisma.customerUnitPrice.findFirstOrThrow({ where: { productId: p.id } });
    expect(Number(own.price)).toBe(14);
  });

  it("family joined in the same save: the family's price stays", async () => {
    familyPricing = "on";
    const t = await tenant();
    const family = await product(t, { kind: "FAMILY", pricePerUnit: 60, unitsPerBox: 5 });
    const p = await product(t);
    const seen = { ...seen15, parentProductId: family.id };
    await saveTwice(t, p.id, seen, { size: 5, levels: [60, null, null], tenPieces: 120 });
  });

  it("a level the person did not see: the prices stay", async () => {
    const t = await tenant();
    const p = await product(t, { priceTier2: "13.33" });
    const after = { size: 5, levels: [15, 13.33, null], tenPieces: 30 };
    expect(await saveTwice(t, p.id, seen15, after)).toBe(CHANGED);
  });

  it("together with the stock answer 'Boxes': 5 become 25 pieces and 15.00 becomes 75.00", async () => {
    const t = await tenant();
    const p = await product(t, { currentStock: 5 });
    const after = { size: 5, levels: [75, null, null], tenPieces: 150 };
    await saveTwice(t, p.id, { ...seen15, packReading: "box" }, after);
    const { currentStock } = await prisma.product.findUniqueOrThrow({ where: { id: p.id } });
    expect(Number(currentStock)).toBe(25);
  });

  it("on a standing order: size saved, price stays, the order is named", async () => {
    const t = await tenant();
    const p = await product(t);
    const items = { create: { tenantId: t, productId: p.id, qty: 10 } };
    await prisma.orderTemplate.create({
      data: { tenantId: t, customerId: (await customer(t)).id, name: "Monday", items },
    });
    const note = await saveTwice(t, p.id, seen15, stays15);
    expect(note).toBe(
      'The price stays: the standing order "Monday" would bill each piece as a box.',
    );
  });

  it("a stopped standing order is no reason", async () => {
    const t = await tenant();
    const p = await product(t);
    const items = { create: { tenantId: t, productId: p.id, qty: 10 } };
    await prisma.orderTemplate.create({
      data: {
        ...{ tenantId: t, customerId: (await customer(t)).id, name: "Old" },
        ...{ items, isActive: false },
      },
    });
    await saveTwice(t, p.id, seen15, { size: 5, levels: [75, null, null], tenPieces: 150 });
  });

  it("an order the customer can still change: price stays, so 12 bill 180.00 and not 900.00", async () => {
    const t = await tenant();
    const p = await product(t);
    const o = await order(t, p.id, "CONFIRMED");
    const note = await saveTwice(t, p.id, seen15, stays15);
    expect(note).toBe(
      `The price stays: the customer can still change order ${o.orderNumber}, which has no box size.`,
    );
    const { pricePerUnit } = await prisma.product.findUniqueOrThrow({ where: { id: p.id } });
    const twelve = { qty: 12, boxes: null, pieces: null, unitsPerBox: null };
    expect(computeLineSubtotal({ unitPrice: Number(pricePerUnit), ...twelve })).toBe(180);
  });

  it.each([
    ["on its way", "OUT_FOR_DELIVERY", {}],
    ["cancelled", "CANCELLED", {}],
    ["with a size on its line", "CONFIRMED", { unitsPerBox: 5, boxes: 2, pieces: 0 }],
    ["that holds a delivered line", "CONFIRMED", { status: "DELIVERED", deliveredQty: 10 }],
  ])("an order %s is no reason", async (_what, status, line) => {
    const t = await tenant();
    const p = await product(t);
    await order(t, p.id, status, line);
    const after = { size: 5, levels: [75, null, null], tenPieces: 150 };
    expect(await saveTwice(t, p.id, seen15, after)).toBe(BOX_75);
  });

  it.each(["the set", "the family"])(
    "family pricing on, a set that takes the family's price, size on %s: saved, both prices stay",
    async (which) => {
      familyPricing = "on";
      const t = await tenant();
      const family = await product(t, { kind: "FAMILY" });
      const set = await product(t, { kind: "RECIPE" });
      await prisma.recipe.create({
        data: {
          ...{ tenantId: t, productId: set.id, familyProductId: family.id },
          // An open recipe refuses every new box size, as before. A retired one still shares the price.
          ...{ version: 1, unitsPerPack: 1, status: "RETIRED" },
        },
      });
      const [sized, other] = which === "the set" ? [set, family] : [family, set];
      const note = await saveTwice(t, sized.id, seen15, stays15);
      expect(note).toBe("The price stays: a set and its family share it.");
      expect(await prices(other.id)).toEqual({ ...stays15, size: null, tenPieces: 150 });
    },
  );

  it("a box price too large to store: size saved, price stays", async () => {
    const t = await tenant();
    const p = await product(t, { pricePerUnit: 30_000_000 });
    const note = await saveTwice(t, p.id, onePiece({ pricePerUnit: "30000000" }), {
      ...{ size: 5, levels: [30_000_000, null, null], tenPieces: 60_000_000 },
    });
    expect(note).toBe("The price stays: a box would cost too much to store.");
  });

  it("a discount of a fixed amount that runs on it is named", async () => {
    const t = await tenant();
    const p = await product(t);
    const day = 86_400_000;
    const at = { startsAt: new Date(Date.now() - day), endsAt: new Date(Date.now() + day) };
    await prisma.promotion.create({
      data: { tenantId: t, name: "Two off", type: "FIXED", value: 2, ...at },
    });
    const after = { size: 5, levels: [75, null, null], tenPieces: 150 };
    expect(await saveTwice(t, p.id, seen15, after)).toBe(
      `${BOX_75} The discount "Two off" now comes off a box.`,
    );
  });

  it.each(["dozen", "box"])("a %s says nothing about the price", async (unit) => {
    const t = await tenant();
    const p = await product(t, { unit });
    expect(await saveTwice(t, p.id, {}, stays15)).toBeUndefined();
  });

  it("a price typed in the same save wins", async () => {
    const t = await tenant();
    const p = await product(t);
    const after = { size: 5, levels: [90, null, null], tenPieces: 180 };
    expect(await saveTwice(t, p.id, { ...seen15, pricePerUnit: "90" }, after)).toBeUndefined();
  });
});
