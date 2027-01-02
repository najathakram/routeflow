/**
 * Row 497 (SA ruling, option B) + row 496 — real-Postgres pins THROUGH OrdersService.updateOrderItems(): a buyer's
 * FULL-LIST replace of PACK lines keeps the stored price, type, original price, reason and stamp of an UNCHANGED
 * override line (DISCOUNTED / MANUAL, or SPECIAL with a stored reason), recomputes the subtotal from the kept
 * price (boxed proration), re-prices a PLAIN tier line at the current tier (SA-507b), and prices a new line or a
 * changed product fresh. A staff edit with a formula-led overrideReason is refused 400 with zero writes.
 *
 * Builds a REAL OrdersService via `Object.create` (no Nest DI), as buyer-edit-cancelled-line.db.spec.ts does.
 * NOT RUN by the lane that wrote it (DB specs are the prover's).
 *
 * SAFETY: one throwaway `qa-497-<run>` tenant approved by `assertTestTenant`; `afterAll` deletes exactly the rows
 * this run created.
 */
jest.mock("../invoices/invoices.service", () => ({
  InvoicesService: jest.fn().mockImplementation(() => ({})),
}));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { Logger } from "@nestjs/common";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { EncryptionService } from "../common/encryption.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { OrdersService } from "./orders.service";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { INVOICE_EDIT_STUBS } from "./testing/invoice-edit-stubs";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

describeDb("row 497 — a buyer's full-list replace keeps unchanged overrides, real Postgres", () => {
  let pool: Pool;
  let raw: PrismaClient;
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let orders: any;
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(`qa-497-${run}`, "buyer-replace-keeps-override.db.spec.ts");
  let tenantId = "";
  let buyerUserId = "";
  let staffUserId = "";
  let customerId = "";
  let otherUserId = "";
  let otherCustomerId = "";
  let activePromos: any[] = [];
  const productIds: string[] = [];
  const orderIds: string[] = [];

  const principal = (role: "CUSTOMER" | "OPERATOR", sub: string): JwtPayload =>
    ({
      sub,
      username: `${role.toLowerCase()}-${run}`,
      role,
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    }) as JwtPayload;

  /** A boxed product: 12 pieces a box, $12.00 a box (tier 1). */
  async function product(tag: string) {
    const p = await raw.product.create({
      data: {
        name: `${tag} cola ${run}`,
        unit: "Box",
        pricePerUnit: "12.00",
        unitsPerBox: 12,
        currentStock: "10000",
        tenantId,
      },
    });
    productIds.push(p.id);
    return p.id;
  }

  /** One stored pack line: 1 box + 6 pieces (18 pieces), shaped as an OrderItem create. */
  const packLine = (productId: string, over: Record<string, unknown> = {}) => ({
    productId,
    qty: 18,
    boxes: 1,
    pieces: 6,
    unitsPerBox: 12,
    unitPrice: "12.00",
    subtotal: "18.00",
    priceType: "STANDARD",
    ...over,
  });
  const OVERRIDE = {
    unitPrice: "8.00",
    subtotal: "12.00",
    priceType: "DISCOUNTED",
    originalPrice: "12.00",
    overrideReason: "damaged cartons",
    overriddenBy: "staff-user-497",
  };

  async function order(lines: any[]) {
    const o = await raw.order.create({
      data: {
        customerId,
        tenantId,
        status: "PENDING",
        subtotal: "0.00",
        total: "0.00",
        lineItems: { create: lines.map((l) => ({ tenantId, ...l })) },
      },
      include: { lineItems: true },
    });
    orderIds.push(o.id);
    return o;
  }

  const buyerEdit = (orderId: string, items: any[]) =>
    tenantCtx.run(tenantId, () =>
      orders.updateOrderItems(
        orderId,
        { items, namesLines: true },
        principal("CUSTOMER", buyerUserId),
        {
          buyerLineIds: true,
        },
      ),
    );
  const rows = (orderId: string) =>
    raw.orderItem.findMany({
      where: { orderId },
      orderBy: { position: "asc" },
    });
  const shape = (r: any) => ({
    productId: r.productId,
    qty: Number(r.qty),
    unitPrice: Number(r.unitPrice),
    subtotal: Number(r.subtotal),
    priceType: r.priceType,
    originalPrice: r.originalPrice == null ? null : Number(r.originalPrice),
    overrideReason: r.overrideReason ?? null,
    overriddenBy: r.overriddenBy ?? null,
  });
  const KEPT = {
    unitPrice: 8,
    priceType: "DISCOUNTED",
    originalPrice: 12,
    overrideReason: "damaged cartons",
    overriddenBy: "staff-user-497",
  };

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    raw = new PrismaClient({ adapter: new PrismaPg(pool) });
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const systemConfig = new SystemConfigService(
      prisma,
      new EncryptionService({ get: () => undefined } as any),
    );
    orders = Object.assign(Object.create(OrdersService.prototype), {
      prisma,
      gateway: { emitOrderStatusChanged: jest.fn(), emitOrderCreated: jest.fn() },
      systemConfig,
      entitlements: { hasFlag: async () => true },
      sellingRestrictions: {
        getPolicy: async () => ({ enabled: false, addressPrecedence: "BILLING_FIRST" }),
        assertLinesSellable: async () => undefined,
      },
      authGuard: { assertAuthorizedOrThrow: async () => undefined },
      promotionsService: { activeForCatalog: async () => activePromos },
      tenantCtx,
      invoicesService: {
        revertLinkedInvoicesForOrderEdit: async () => undefined,
        resyncOrderInvoicesForEdit: async () => [],
        ...INVOICE_EDIT_STUBS,
        reconcileOrderDraftInvoice: async () => undefined,
      },
      logger: new Logger(OrdersService.name),
      inlineReturns: {},
      creditNotes: { settleOrderCreditsInTx: async () => ({ applied: 0, unapplied: 0 }) },
    });
    tenantId = (await raw.tenant.create({ data: { slug, name: `497 ${slug}` } })).id;
    buyerUserId = (
      await raw.user.create({
        data: { email: `b-${run}@example.test`, username: `b-${run}`, role: "CUSTOMER", tenantId },
      })
    ).id;
    staffUserId = (
      await raw.user.create({
        data: { email: `s-${run}@example.test`, username: `s-${run}`, role: "OPERATOR", tenantId },
      })
    ).id;
    otherUserId = (
      await raw.user.create({
        data: { email: `o-${run}@example.test`, username: `o-${run}`, role: "CUSTOMER", tenantId },
      })
    ).id;
    otherCustomerId = (
      await raw.customer.create({
        data: { userId: otherUserId, businessName: "497 other", contactName: "Other", tenantId },
      })
    ).id;
    customerId = (
      await raw.customer.create({
        data: { userId: buyerUserId, businessName: "497 co", contactName: "Tester", tenantId },
      })
    ).id;
  }, 120_000);

  afterAll(async () => {
    await raw.orderRevision?.deleteMany?.({ where: { orderId: { in: orderIds } } });
    await raw.orderItem.deleteMany({ where: { orderId: { in: orderIds } } });
    await raw.order.deleteMany({ where: { id: { in: orderIds } } });
    await raw.stockMovement.deleteMany({ where: { productId: { in: productIds } } });
    await raw.product.deleteMany({ where: { id: { in: productIds } } });
    await raw.customer.deleteMany({ where: { id: { in: [customerId, otherCustomerId] } } });
    await raw.user.deleteMany({ where: { id: { in: [buyerUserId, staffUserId, otherUserId] } } });
    await raw.tenant.deleteMany({ where: { id: tenantId } });
    await prisma?.$disconnect();
    await raw?.$disconnect();
    await pool?.end();
  }, 120_000);

  it("R1: an overridden line re-sent unchanged keeps price, type, original price, reason and stamp", async () => {
    const p = await product("r1");
    const o = await order([packLine(p, OVERRIDE)]);
    await buyerEdit(o.id, [{ productId: p, qty: 18, orderItemId: o.lineItems[0].id }]);
    const live = await rows(o.id);
    expect(live).toHaveLength(1);
    // hand: 1 box x $8 + 6 pieces x ($8 / 12) = $12.00
    expect(shape(live[0])).toMatchObject({ ...KEPT, subtotal: 12 });
  });

  it("R2: the same line with a changed qty keeps the price and recomputes the subtotal", async () => {
    const p = await product("r2");
    const o = await order([packLine(p, OVERRIDE)]);
    await buyerEdit(o.id, [{ productId: p, qty: 30, orderItemId: o.lineItems[0].id }]);
    const live = await rows(o.id);
    // hand: 30 pieces = 2 boxes + 6 pieces: 2 x $8 + 6 x ($8 / 12) = $20.00 (the tier price would give $30.00)
    expect(shape(live[0])).toMatchObject({ ...KEPT, qty: 30, subtotal: 20 });
    expect(live[0].boxes).toBe(2);
    expect(live[0].pieces).toBe(6);
  });

  it("R3: a MANUAL override and a SPECIAL line with a stored reason are kept", async () => {
    const a = await product("r3a");
    const b = await product("r3b");
    const o = await order([
      packLine(a, {
        unitPrice: "15.00",
        subtotal: "22.50",
        priceType: "MANUAL",
        originalPrice: "12.00",
        overrideReason: "upsell",
        overriddenBy: "staff-user-497",
        position: 0,
      }),
      packLine(b, {
        unitPrice: "9.00",
        subtotal: "13.50",
        priceType: "SPECIAL",
        originalPrice: "12.00",
        overrideReason: "contract price",
        overriddenBy: "staff-user-497",
        position: 1,
      }),
    ]);
    const ids = Object.fromEntries(o.lineItems.map((l) => [l.productId, l.id]));
    await buyerEdit(o.id, [
      { productId: a, qty: 18, orderItemId: ids[a] },
      { productId: b, qty: 18, orderItemId: ids[b] },
    ]);
    const live = (await rows(o.id)).map(shape);
    expect(live[0]).toMatchObject({
      unitPrice: 15,
      priceType: "MANUAL",
      overrideReason: "upsell",
      subtotal: 22.5,
    });
    expect(live[1]).toMatchObject({
      unitPrice: 9,
      priceType: "SPECIAL",
      overrideReason: "contract price",
      subtotal: 13.5,
    });
  });

  it("R4: an untouched PLAIN tier line stays as stored; a raised one keeps its price (W-3131, W-2973)", async () => {
    const a = await product("r4a");
    const b = await product("r4b");
    const o = await order([
      packLine(a, { unitPrice: "11.00", subtotal: "16.50", priceType: "STANDARD", position: 0 }),
      packLine(b, {
        unitPrice: "9.00",
        subtotal: "13.50",
        priceType: "SPECIAL",
        originalPrice: "12.00",
        position: 1,
      }),
    ]);
    const ids = Object.fromEntries(o.lineItems.map((l) => [l.productId, l.id]));
    await buyerEdit(o.id, [
      { productId: a, qty: 18, orderItemId: ids[a] },
      { productId: b, qty: 18, orderItemId: ids[b] },
    ]);
    // W-3131: nothing changed, so neither line gets dearer (the tier would give $18.00 each)
    expect((await rows(o.id)).map(shape)).toMatchObject([
      { unitPrice: 11, priceType: "STANDARD", subtotal: 16.5 },
      { unitPrice: 9, priceType: "SPECIAL", originalPrice: 12, subtotal: 13.5 },
    ]);
    const kept = Object.fromEntries((await rows(o.id)).map((l) => [l.productId, l.id]));
    await buyerEdit(o.id, [
      { productId: a, qty: 30, orderItemId: kept[a] },
      { productId: b, qty: 30, orderItemId: kept[b] },
    ]);
    // hand: 30 pieces are 2.5 boxes: x $11 = $27.50, x $9 = $22.50 (the $12 tier would give $30.00 each)
    expect((await rows(o.id)).map(shape)).toMatchObject([
      { unitPrice: 11, priceType: "STANDARD", subtotal: 27.5 },
      { unitPrice: 9, priceType: "SPECIAL", originalPrice: 12, subtotal: 22.5 },
    ]);
  });

  it("R5: a changed product prices at the tier; a new line beside a kept override carries no stamp", async () => {
    const a = await product("r5a");
    const b = await product("r5b");
    const o = await order([packLine(a, OVERRIDE)]);
    await buyerEdit(o.id, [
      { productId: a, qty: 18, orderItemId: o.lineItems[0].id },
      { productId: b, qty: 12 },
    ]);
    const live = (await rows(o.id)).map(shape);
    expect(live).toHaveLength(2);
    expect(live[0]).toMatchObject(KEPT);
    expect(live[1]).toMatchObject({
      productId: b,
      unitPrice: 12,
      priceType: "STANDARD",
      overrideReason: null,
      overriddenBy: null,
    });

    // the old product dropped, a different product added: the override does not follow the sale
    const o2 = await order([packLine(a, OVERRIDE)]);
    await buyerEdit(o2.id, [{ productId: b, qty: 12 }]);
    const live2 = (await rows(o2.id)).map(shape);
    expect(live2).toHaveLength(1);
    expect(live2[0]).toMatchObject({
      productId: b,
      unitPrice: 12,
      priceType: "STANDARD",
      overriddenBy: null,
    });
  });

  it("R7 (W-3100): a box-split override keeps its price and its box once the product's box size changed (12 to 6)", async () => {
    const p = await product("r7");
    // stored: 2 boxes of 12 (24 pieces) at the kept $8 box price = $16.00
    const o = await order([
      packLine(p, { ...OVERRIDE, qty: 24, boxes: 2, pieces: 0, subtotal: "16.00" }),
    ]);
    await raw.product.update({ where: { id: p }, data: { unitsPerBox: 6 } });
    await buyerEdit(o.id, [{ productId: p, qty: 24, orderItemId: o.lineItems[0].id }]);
    const live = await rows(o.id);
    // hand: still 2 boxes of 12 at $8 = $16.00 (never 4 boxes of 6 at $8 = $32.00, nor $48.00 at today's $12)
    expect(shape(live[0])).toMatchObject({ ...KEPT, subtotal: 16 });
    expect(live[0].boxes).toBe(2);
    expect(live[0].pieces).toBe(0);
  });

  it("R8 (must 3): a kept override stays out of the split-promo group; the plain line of the same product keeps its free units", async () => {
    // BUY 4 GET 1 (blocks of 5 whole units), unboxed product at $10; an older override line of 10 at $8 beside a
    // plain tier line of 10. hand: the plain line alone is 10 units: floor(10 / 5) = 2 free, 8 billed x $10 = $80.00
    // (with the override in the group: 20 units, 4 free, all allocated to the OLDER override line).
    const p = (
      await raw.product.create({
        data: {
          name: `r8 plain ${run}`,
          unit: "Each",
          pricePerUnit: "10.00",
          currentStock: "10000",
          tenantId,
        },
      })
    ).id;
    productIds.push(p);
    const base = { productId: p, qty: 10, boxes: null, pieces: null, unitsPerBox: null };
    const o = await order([
      {
        ...base,
        ...OVERRIDE,
        unitPrice: "8.00",
        subtotal: "80.00",
        originalPrice: "10.00",
        position: 0,
        createdAt: new Date("2026-01-01"),
      },
      {
        ...base,
        unitPrice: "10.00",
        subtotal: "100.00",
        priceType: "STANDARD",
        position: 1,
        createdAt: new Date("2026-02-01"),
      },
    ]);
    activePromos = [
      {
        id: "promo-bogo",
        type: "BUY_N_GET_M",
        value: 1,
        minQty: 4,
        scope: "ALL",
        category: null,
        productIds: [],
      },
    ];
    try {
      await buyerEdit(o.id, [
        { productId: p, qty: 10, orderItemId: o.lineItems.find((l) => l.position === 0)!.id },
        { productId: p, qty: 10, orderItemId: o.lineItems.find((l) => l.position === 1)!.id },
      ]);
    } finally {
      activePromos = [];
    }
    const live = await rows(o.id);
    expect(shape(live[0])).toMatchObject({ unitPrice: 8, priceType: "DISCOUNTED", subtotal: 80 });
    expect(shape(live[1])).toMatchObject({ priceType: "PROMO", subtotal: 80 });
    expect(Number(live[1].promoFreeUnits)).toBe(2);
  });

  it("R9 (must 1): the fold path (sourceLineId) keeps an override with a '-'-led stored reason, no 400", async () => {
    const p = await product("r9");
    const o = await order([packLine(p, { ...OVERRIDE, overrideReason: "-5 courtesy" })]);
    await tenantCtx.run(tenantId, () =>
      orders.updateOrderItems(
        o.id,
        {
          replaceAll: true,
          items: [
            {
              productId: p,
              qty: 18,
              sourceLineId: o.lineItems[0].id,
              overrideReason: "-5 courtesy",
            },
          ],
        },
        principal("CUSTOMER", buyerUserId),
      ),
    );
    expect(shape((await rows(o.id))[0])).toMatchObject({
      ...KEPT,
      overrideReason: "-5 courtesy",
      subtotal: 12,
    });
  });

  it("R10: two lines of the same product with different overrides each keep their own", async () => {
    const p = await product("r10");
    const o = await order([
      packLine(p, { ...OVERRIDE, position: 0, createdAt: new Date("2026-01-01") }),
      packLine(p, {
        unitPrice: "15.00",
        subtotal: "22.50",
        priceType: "MANUAL",
        originalPrice: "12.00",
        overrideReason: "upsell",
        overriddenBy: "staff-user-497b",
        position: 1,
        createdAt: new Date("2026-02-01"),
      }),
    ]);
    const [a, b] = [...o.lineItems].sort((x, y) => (x.position ?? 0) - (y.position ?? 0));
    await buyerEdit(o.id, [
      { productId: p, qty: 18, orderItemId: a.id },
      { productId: p, qty: 18, orderItemId: b.id },
    ]);
    const live = (await rows(o.id)).map(shape);
    expect(live[0]).toMatchObject(KEPT);
    expect(live[1]).toMatchObject({
      unitPrice: 15,
      priceType: "MANUAL",
      overrideReason: "upsell",
      overriddenBy: "staff-user-497b",
    });
  });

  it("R11 (must 4): a non-owner buyer gets the 403 (never a 400) even with a formula-led reason, and nothing is written", async () => {
    const p = await product("r11");
    const o = await order([packLine(p, OVERRIDE)]);
    const before = (await rows(o.id)).map(shape);
    await expect(
      tenantCtx.run(tenantId, () =>
        orders.updateOrderItems(
          o.id,
          { items: [{ id: o.lineItems[0].id, qty: 18, overrideReason: "=1+1" }] },
          principal("CUSTOMER", otherUserId),
        ),
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect((await rows(o.id)).map(shape)).toEqual(before);
  });

  it("R12: a legacy box-split override (unitsPerBox null) stays as stored untouched; a changed quantity re-prices", async () => {
    const p = await product("r12");
    const o = await order([packLine(p, { ...OVERRIDE, unitsPerBox: null })]);
    await buyerEdit(o.id, [{ productId: p, qty: 18, orderItemId: o.lineItems[0].id }]);
    // W-3131: untouched, so it keeps the stored $8: 1 box + 6 pieces = $12.00
    expect(shape((await rows(o.id))[0])).toMatchObject({ ...KEPT, subtotal: 12 });

    const y = await order([packLine(p, { ...OVERRIDE, unitsPerBox: null })]);
    await buyerEdit(y.id, [{ productId: p, qty: 30, orderItemId: y.lineItems[0].id }]);
    // hand: 2 boxes + 6 pieces at the tier $12 box price: 24 + 6 = $30.00, no stamp
    expect(shape((await rows(y.id))[0])).toMatchObject({
      unitPrice: 12,
      priceType: "STANDARD",
      subtotal: 30,
      overrideReason: null,
      overriddenBy: null,
    });
  });

  it("R6 (row 496): a staff edit with a formula-led overrideReason is a 400 and writes nothing", async () => {
    const p = await product("r6");
    const o = await order([packLine(p, OVERRIDE)]);
    const before = (await rows(o.id)).map(shape);
    await expect(
      tenantCtx.run(tenantId, () =>
        orders.updateOrderItems(
          o.id,
          {
            items: [
              {
                id: o.lineItems[0].id,
                action: "UPDATE",
                qty: 18,
                unitPrice: 7,
                overrideReason: "=1+1",
              },
            ],
          },
          principal("OPERATOR", staffUserId),
        ),
      ),
    ).rejects.toMatchObject({ response: { code: "TEXT_CELL_FORMULA_LEAD" } });
    expect((await rows(o.id)).map(shape)).toEqual(before);
  });
});
