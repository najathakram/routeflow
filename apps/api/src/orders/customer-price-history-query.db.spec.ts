/**
 * W-1870 PR-1 (A3, A4) on real Postgres: the remembered price (`loadCustomerPriceHistory`, behind
 * GET /orders/price-history) carries the day and the pack of the SAME winning row, and the invoice being
 * edited, with its order, is not its own memory.
 *
 * Collected only by jest.db.config.js (npm run local:test:db). One throwaway `qa-ph-<run>` tenant approved
 * by `assertTestTenant`; afterAll deletes exactly what it made.
 */
import { randomUUID } from "crypto";
import { resolveHistoryExclusion } from "../customers/price-history-exclusion";
import { describeDb } from "../common/testing/db-spec";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { loadCustomerPriceHistory } from "./customer-price-history-query";
import { buyerRememberedPrices } from "./units-prices-v2";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

describeDb("W-1870 the remembered price carries its day and pack — real Postgres", () => {
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(`qa-ph-${run}`, "customer-price-history-query.db.spec.ts");
  let tenantCtx: TenantContextService;
  let prisma: PrismaService;
  let tenantId = "";
  let customerId = "";
  let userId = "";
  const p: Record<"pack" | "loose" | "edit" | "linked", string> = {
    pack: "",
    loose: "",
    edit: "",
    linked: "",
  };
  const inv: Record<string, string> = {};
  let seq = 0;
  const day = (d: string) => new Date(`${d}T00:00:00.000Z`);

  async function invoice(opts: {
    productId: string;
    price: number;
    original: number;
    issued: string;
    unitsPerBox?: number;
    orderId?: string;
  }) {
    seq += 1;
    return (
      await prisma.invoice.create({
        data: {
          tenantId,
          customerId,
          orderId: opts.orderId,
          invoiceNumber: `W1870Q-${run}-${seq}`,
          status: "SENT",
          issueDate: day(opts.issued),
          subtotal: opts.price,
          total: opts.price,
          items: {
            create: [
              {
                tenantId,
                productId: opts.productId,
                description: "Cola",
                qty: 1,
                unitPrice: opts.price,
                originalPrice: opts.original,
                priceType: "DISCOUNTED",
                unitsPerBox: opts.unitsPerBox,
                subtotal: opts.price,
              } as never,
            ],
          },
        },
      })
    ).id;
  }

  async function order(opts: {
    productId: string;
    price: number;
    original: number;
    dated: string;
    unitsPerBox?: number;
    priceType?: "MANUAL" | "DISCOUNTED";
  }) {
    seq += 1;
    return (
      await prisma.order.create({
        data: {
          tenantId,
          customerId,
          status: "DELIVERED",
          total: 0,
          orderNumber: `ORD-W1870Q-${run}-${seq}`,
          orderDate: day(opts.dated),
          lineItems: {
            create: [
              {
                tenantId,
                productId: opts.productId,
                qty: 1,
                unitPrice: opts.price,
                originalPrice: opts.original,
                unitsPerBox: opts.unitsPerBox,
                priceType: opts.priceType ?? "DISCOUNTED",
                subtotal: opts.price,
              } as never,
            ],
          },
        },
      })
    ).id;
  }

  beforeAll(async () => {
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    tenantId = (await prisma.tenant.create({ data: { slug, name: `PH ${slug}` } })).id;
    for (const k of Object.keys(p) as (keyof typeof p)[]) {
      p[k] = (
        await prisma.product.create({
          data: { tenantId, name: `Acme cola ${k} ${run}`, unit: "pc", pricePerUnit: 4 },
        })
      ).id;
    }
    const user = await prisma.user.create({
      data: {
        email: `q1-${run}@example.invalid`,
        username: `q1-${run}`,
        role: "CUSTOMER",
        tenantId,
      },
    });
    userId = user.id;
    customerId = (
      await prisma.customer.create({
        data: { userId, businessName: "Acme Foods", contactName: "q1", tenantId },
      })
    ).id;
    // A3: a pack product won by an ORDER line (day 06-10, pack 12); a pre-snapshot product won by a PLAIN invoice line
    await order({
      productId: p.pack,
      price: 9,
      original: 10,
      dated: "2026-06-10",
      unitsPerBox: 12,
      priceType: "MANUAL",
    });
    await invoice({ productId: p.loose, price: 3, original: 3.5, issued: "2026-06-12" });
    // A4 (b): an older invoice at 4.00, and the order-less invoice being edited at 4.50 (the newest sale)
    await invoice({ productId: p.edit, price: 4, original: 5, issued: "2026-06-01" });
    inv.edit = await invoice({ productId: p.edit, price: 4.5, original: 5, issued: "2026-06-15" });
    // A4 (c): an older invoice at 4.00, and an order at 4.80 with the invoice being edited billed from it
    await invoice({ productId: p.linked, price: 4, original: 5, issued: "2026-06-01" });
    const linkedOrder = await order({
      productId: p.linked,
      price: 4.8,
      original: 5,
      dated: "2026-06-20",
    });
    inv.linked = await invoice({
      productId: p.linked,
      price: 4.8,
      original: 5,
      issued: "2026-06-20",
      orderId: linkedOrder,
    });
  }, 120_000);

  afterAll(async () => {
    await prisma?.invoiceItem.deleteMany({ where: { tenantId } });
    await prisma?.invoice.deleteMany({ where: { tenantId } });
    await prisma?.orderItem.deleteMany({ where: { tenantId } });
    await prisma?.order.deleteMany({ where: { tenantId } });
    await prisma?.customer.deleteMany({ where: { tenantId } });
    await prisma?.user.deleteMany({ where: { id: userId } });
    await prisma?.product.deleteMany({ where: { tenantId } });
    await prisma?.tenant.deleteMany({ where: { id: tenantId } });
    await prisma?.$disconnect();
  }, 120_000);

  const load = (excludeInvoiceId?: string) =>
    tenantCtx.run(tenantId, async () => {
      const db = prisma.forTenant();
      const ex = excludeInvoiceId
        ? await resolveHistoryExclusion(db, tenantId, { excludeInvoiceId })
        : undefined;
      return loadCustomerPriceHistory(db, customerId, ex);
    });

  it("the remembered price carries the day and the pack of the same winning row", async () => {
    const h = await load();
    expect(h[p.pack]).toMatchObject({
      lastPrice: 9,
      stickyPrice: 9,
      lastDay: "2026-06-10",
      lastUnitsPerBox: 12,
    });
    // a pre-snapshot row: its pack is unknown, never a guess
    expect(h[p.loose]).toMatchObject({
      lastPrice: 3,
      lastDay: "2026-06-12",
      lastUnitsPerBox: null,
    });
  });

  it("the endpoint's own reader returns the two fields too (the layer filter keeps them)", async () => {
    const svc = { prisma, entitlements: undefined } as never;
    const h = await tenantCtx.run(tenantId, () => buyerRememberedPrices(svc, customerId));
    expect(h[p.pack]).toMatchObject({ lastDay: "2026-06-10", lastUnitsPerBox: 12 });
  });

  it("excludeInvoiceId drops the edited invoice and its order from both memory parents", async () => {
    // master: the edited invoice's own line is the memory
    expect((await load())[p.edit]).toMatchObject({ lastPrice: 4.5 });
    expect((await load())[p.linked]).toMatchObject({ lastPrice: 4.8 });
    // an order-less invoice leaves the invoice parent
    expect((await load(inv.edit))[p.edit]).toMatchObject({ lastPrice: 4, lastDay: "2026-06-01" });
    // an order-linked invoice takes its order's line out of the order parent
    expect((await load(inv.linked))[p.linked]).toMatchObject({
      lastPrice: 4,
      lastDay: "2026-06-01",
    });
    // other products are untouched
    expect((await load(inv.edit))[p.pack]).toMatchObject({ lastPrice: 9 });
    // an unknown id changes nothing
    expect(JSON.stringify(await load(randomUUID()))).toBe(JSON.stringify(await load()));
  });
});
