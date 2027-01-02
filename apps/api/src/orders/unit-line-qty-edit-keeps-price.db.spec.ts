/**
 * H3 — DB lane: a qty-only edit of a stored unit line keeps its stored price and decision, read back from
 * real Postgres. Tier-3 customer, Case list $24 / tier $20; the stored line is a MANUAL $24 override with a
 * reason and a stamp. `updateUnitLine` (the writer behind the per-line UPDATE) runs against the real row:
 *
 *  Q1 a qty-only edit keeps unitPrice, priceType, originalPrice, overrideReason and overriddenBy; the
 *     subtotal is the new count x the KEPT price (never the $20 tier price)
 *  Q2 an explicit price change without a reason saves (W-2854)
 *  Q3 a STANDARD (tier-priced) stored line keeps its stored price on a qty-only edit, as a pack line does
 *  Q4 the BUYER's count diff keeps that line's 19, below the current tier's 20 (W-2973)
 *  Q5 the BUYER's count diff keeps an override: price, type, reason and stamp
 *
 * Run via `npm run local:test:db` (compose Postgres); collected only by jest.db.config.js. Test tenant only
 * (`qa-*`, enforced by assertTestTenant).
 */
import { randomUUID } from "crypto";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import type { LadderUnit } from "@routeflow/pricing";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { resolveLineUnits } from "../products/line-units";
import { updateUnitLine, type UnitWriteContext } from "./unit-line-edit";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

describeDb("H3 qty-only unit edit keeps the stored price — real Postgres", () => {
  let pool: Pool;
  let raw: PrismaClient;
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(`qa-h3qty-${run}`, "unit-line-qty-edit-keeps-price.db.spec.ts");
  let tenantId = "";
  let userId = "";
  let customerId = "";
  let orderId = "";
  let productId = "";

  async function seedLine(over: Record<string, unknown>) {
    return raw.orderItem.create({
      data: {
        orderId,
        productId,
        tenantId,
        qty: 864,
        boxes: 3,
        pieces: 0,
        unitsPerBox: 288,
        unitLabel: "Case",
        unitPrice: "24.00",
        subtotal: "72.00",
        priceType: "MANUAL",
        originalPrice: "24.00",
        overrideReason: "agreed at list",
        overriddenBy: "stamp-user",
        ...over,
      } as never,
    });
  }

  /** Run the real writer against the real row, the way updateOrderItems wires it. */
  async function qtyEdit(lineId: string, item: Record<string, unknown>, buyer = false) {
    const row = await raw.product.findUniqueOrThrow({ where: { id: productId } });
    const product = { ...row, pricePerUnit: String(row.pricePerUnit) } as never;
    const ladder = (await raw.productUnit.findMany({
      where: { productId },
    })) as unknown as LadderUnit[];
    const held = new Map(
      (await raw.orderItem.findMany({ where: { orderId } })).map((l) => [l.id, l]),
    );
    const ctx = {
      tx: raw,
      orderId,
      ladders: new Map([[productId, ladder]]),
      tenantId,
      tier: () => 3,
      overriddenBy: userId,
      held,
      flooredDelivered: new Map(),
      repriceTierOnQtyOnly: buyer, // the buyer's count diff (SA-507b)
      categoryMap: new Map(),
      priceEditAllowed: true,
    } as unknown as UnitWriteContext;
    await updateUnitLine(
      ctx,
      lineId,
      product,
      resolveLineUnits(product, ladder, { unitLabel: "Case" }),
      { productId, unitLabel: "Case", ...item },
      false,
    );
    return raw.orderItem.findUniqueOrThrow({ where: { id: lineId } });
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    raw = new PrismaClient({ adapter: new PrismaPg(pool) });
    tenantId = (await raw.tenant.create({ data: { slug, name: `H3 ${slug}` } })).id;
    userId = (
      await raw.user.create({
        data: {
          email: `h3q-${run}@example.test`,
          username: `h3q-${run}`,
          role: "CUSTOMER",
          tenantId,
        },
      })
    ).id;
    customerId = (
      await raw.customer.create({
        data: { userId, businessName: "H3 co", contactName: "Tester", pricingTier: 3, tenantId },
      })
    ).id;
    orderId = (await raw.order.create({ data: { customerId, tenantId, total: "0.00" } })).id;
    productId = (
      await raw.product.create({
        data: {
          name: `Widget ${run}`,
          unit: "Box",
          pricePerUnit: "1.00",
          unitsPerBox: 24,
          tenantId,
        },
      })
    ).id;
    await raw.productUnit.create({
      data: {
        tenantId,
        productId,
        label: "Case",
        factorToBase: 288,
        price: "24.00",
        priceTier3: "20.00",
      },
    });
  }, 120_000);

  afterAll(async () => {
    await raw?.orderItem.deleteMany({ where: { orderId } });
    await raw?.order.deleteMany({ where: { id: orderId } });
    await raw?.productUnit.deleteMany({ where: { productId } });
    await raw?.product.deleteMany({ where: { id: productId } });
    await raw?.customer.deleteMany({ where: { id: customerId } });
    await raw?.user.deleteMany({ where: { id: userId } });
    await raw?.tenant.deleteMany({ where: { id: tenantId } });
    await raw?.$disconnect();
    await pool?.end();
  }, 120_000);

  it("Q1: a qty-only edit keeps price, type, original, reason and stamp; subtotal = 5 x the kept $24", async () => {
    const line = await seedLine({});
    const row = await qtyEdit(line.id, { id: line.id, qty: 5 });
    expect(row).toMatchObject({
      priceType: "MANUAL",
      overrideReason: "agreed at list",
      overriddenBy: "stamp-user",
      boxes: 5,
    });
    expect(Number(row.unitPrice)).toBe(24);
    expect(Number(row.originalPrice)).toBe(24);
    expect(Number(row.subtotal)).toBe(120);
    expect(Number(row.qty)).toBe(1440);
  });

  it("Q2 (W-2854): an explicit price change without a reason saves and drops the old text", async () => {
    const line = await seedLine({});
    const row = await qtyEdit(line.id, { id: line.id, qty: 3, unitPrice: 22 });
    expect(Number(row.unitPrice)).toBe(22);
    expect(row.overrideReason).toBeNull();
  });

  it("Q3: a STANDARD stored line keeps its stored price on a qty-only edit (the tier price has moved on)", async () => {
    const line = await seedLine({
      unitPrice: "19.00",
      subtotal: "57.00",
      priceType: "STANDARD",
      originalPrice: null,
      overrideReason: null,
      overriddenBy: null,
    });
    const row = await qtyEdit(line.id, { id: line.id, qty: 2 });
    expect(Number(row.unitPrice)).toBe(19);
    expect(Number(row.subtotal)).toBe(38);
    expect(row.priceType).toBe("STANDARD");
    expect(row.overriddenBy).toBeNull();
  });

  it("Q4: the BUYER's count diff keeps a plain tier line's price below the current tier (W-2973)", async () => {
    const line = await seedLine({
      unitPrice: "19.00",
      subtotal: "57.00",
      priceType: "STANDARD",
      originalPrice: null,
      overrideReason: null,
      overriddenBy: null,
    });
    const row = await qtyEdit(line.id, { id: line.id, qty: 2 }, true);
    expect(Number(row.unitPrice)).toBe(19);
    expect(Number(row.subtotal)).toBe(38);
    expect(row.priceType).toBe("STANDARD");
  });

  it("Q5: the BUYER's count diff keeps an override: price, type, reason and stamp", async () => {
    const line = await seedLine({});
    const row = await qtyEdit(line.id, { id: line.id, qty: 5 }, true);
    expect(Number(row.unitPrice)).toBe(24);
    expect(Number(row.subtotal)).toBe(120);
    expect(row).toMatchObject({
      priceType: "MANUAL",
      overrideReason: "agreed at list",
      overriddenBy: "stamp-user",
    });
  });
});
