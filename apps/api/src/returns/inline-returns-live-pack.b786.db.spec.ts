/**
 * B786 (bundled with the F8 fix, INV-RET record point 7): the inline matching set resolved a null-snapshot, box-unaware invoice
 * line's pack from the product's LIVE `unitsPerBox` (`fetchMatchingSet`'s last fallback). A product repacked after the sale
 * then counts the sold line, and the return typed in boxes, at the NEW pack.
 *
 * SA plan-w1475 Lens ruling (12-02): the pack order is the invoice line's `unitsPerBox`, then the line's own split
 * (`packFromOwnSplit`), then the ORDER line's pack. Never the live product pack. When none resolves and the product is packed
 * above 1 today, the quote refuses with 409 INLINE_RETURN_PACK_UNKNOWN; a loose product prices as pieces.
 *
 * Fixtures (test tenant, acme placeholders): a SENT invoice line that stores no pack and no split (`unitsPerBox`, `boxes`,
 * `pieces` all null).
 *
 *   LP-1 (red): 1 box of 12 sold, the order line kept 12, repacked to 24, 1 box back: the quote covers 12 pieces, never 24.
 *   LP-2 (red): the same, but the order line stored no pack either: 409 INLINE_RETURN_PACK_UNKNOWN (today: 24 pieces).
 *   LP-3 (pin): a loose product (no pack anywhere, none today), 5 sold at 1.00, 3 back: 3 pieces at 3.00.
 *
 * SA Amendment 1 (12-02): when nothing above resolves, the product's pack introductions (`packIntrosOf`, SA-1093) decide.
 * An answer dated after the line gives `packFactor(introsAfterLine(...))`; with none, a pack above 1 today is the 409.
 *   LP-2 is test (b): a repack with no introduction row refuses.
 *   LP-4 (a, red): sold loose, a Pieces answer to 24 after the sale: the line counted pieces, 3 back price 3 pieces at 3.00.
 *   LP-5 (c, red): sold loose at 24.00, Boxes x6, cleared, Boxes x4 after the sale: the answers multiply, the line was a
 *     box of 24, and 24 pieces back price 24.00.
 *
 * Run via `npm run local:test:db` (compose Postgres) - collected only by jest.db.config.js.
 */
import { randomUUID } from "crypto";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { EncryptionService } from "../common/encryption.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { InlineReturnsQuoteService } from "./inline-returns-quote.service";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

describeDb("B786 - a null-snapshot line never takes the product's live pack, real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let quoteService: InlineReturnsQuoteService;
  const tenantIds: string[] = [];
  let seq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const systemConfig = new SystemConfigService(
      prisma,
      new EncryptionService({ get: () => undefined } as any),
    );
    quoteService = new InlineReturnsQuoteService(prisma, systemConfig);
  }, 120_000);

  afterAll(async () => {
    const swallow = () => undefined; // a failed cleanup must never mask a test's result
    for (const tenantId of tenantIds) {
      const where = { where: { tenantId } };
      await prisma.auditLog.deleteMany(where).catch(swallow);
      await prisma.invoiceItem.deleteMany(where).catch(swallow);
      await prisma.invoice.deleteMany(where).catch(swallow);
      await prisma.orderItem.deleteMany(where).catch(swallow);
      await prisma.order.deleteMany(where).catch(swallow);
      await prisma.product.deleteMany(where).catch(swallow);
      await prisma.customer.deleteMany(where).catch(swallow);
      await prisma.user.deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
  });

  /** One sale of `qty` selling units at `price` on a null-snapshot invoice line; the product is then repacked to `packNow`. */
  async function seed(o: {
    label: string;
    packAtSale: number | null;
    orderLinePack: number | null;
    packNow: number | null;
    qty: number;
    price: number;
    /** SA-1093 pack introductions written after the sale, oldest first (the audit row `applyPackIntroduction` writes). */
    introsAfterSale?: { reading: "box" | "piece"; to: number }[];
  }) {
    seq += 1;
    const slug = assertTestTenant(
      `qa-b786-${RUN}-${seq}-${o.label}`,
      "inline-returns-live-pack.b786.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: `b786 ${slug}` } });
    tenantIds.push(tenant.id);
    const tenantId = tenant.id;
    const operator = await prisma.user.create({
      data: {
        email: `${slug}-op@example.invalid`,
        username: `${slug}-op`,
        role: "OPERATOR",
        tenantId,
      },
    });
    const buyer = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customer = await prisma.customer.create({
      data: {
        userId: buyer.id,
        businessName: "acme store",
        contactName: "acme buyer",
        tenantId,
      } as any,
    });
    const product = await prisma.product.create({
      data: {
        tenantId,
        name: `acme case ${slug}`,
        unit: "each",
        pricePerUnit: 1,
        unitsPerBox: o.packAtSale,
      } as any,
    });
    const total = o.qty * o.price;
    const order = await prisma.order.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderNumber: `ORD-B786-${RUN}-${seq}`,
        subtotal: total,
        tax: 0,
        total,
        status: "DELIVERED",
      } as any,
    });
    const line = await prisma.orderItem.create({
      data: {
        tenantId,
        orderId: order.id,
        productId: product.id,
        name: product.name,
        qty: o.qty,
        deliveredQty: o.qty,
        status: "DELIVERED",
        unitsPerBox: o.orderLinePack,
        unitPrice: o.price,
        subtotal: total,
      } as any,
    });
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderId: order.id,
        invoiceNumber: `INV-B786-${RUN}-${seq}`,
        status: "SENT",
        subtotal: total,
        taxAmount: 0,
        total,
        issueDate: new Date(),
      } as any,
    });
    // the null snapshot: no pack and no split stored on the invoice line
    await prisma.invoiceItem.create({
      data: {
        tenantId,
        invoiceId: invoice.id,
        orderItemId: line.id,
        productId: product.id,
        description: "Case",
        qty: o.qty,
        unitPrice: o.price,
        subtotal: total,
        unitsPerBox: null,
        boxes: null,
        pieces: null,
      } as any,
    });
    // the repack, after the sale
    if (o.packNow !== o.packAtSale) {
      await prisma.product.update({ where: { id: product.id }, data: { unitsPerBox: o.packNow } });
    }
    let at = Date.now() + 1_000; // strictly after the line was written
    let from: number | null = o.packAtSale;
    for (const intro of o.introsAfterSale ?? []) {
      await prisma.auditLog.create({
        data: {
          tenantId,
          userId: operator.id,
          action: AUDIT_ACTIONS.PRODUCT_PACK_INTRODUCED,
          entityType: "Product",
          entityId: product.id,
          meta: { from, to: intro.to, reading: intro.reading },
          createdAt: new Date((at += 1_000)),
        },
      });
      from = intro.to;
    }
    return {
      tenantId,
      slug,
      operatorId: operator.id,
      customerId: customer.id,
      productId: product.id,
    };
  }

  const quote = (s: Awaited<ReturnType<typeof seed>>, boxes: number, pieces: number) =>
    tenantCtx.run(s.tenantId, () =>
      quoteService.quote(
        { customerId: s.customerId, items: [{ productId: s.productId, boxes, pieces }] } as any,
        {
          sub: s.operatorId,
          username: "operator",
          role: "OPERATOR" as any,
          status: "ACTIVE" as any,
          forcePasswordChange: false,
          tenantId: s.tenantId,
          tenantSlug: s.slug,
        } as any,
      ),
    );
  const piecesOf = (q: any) =>
    q.chunks.reduce((n: number, c: { pieces: number }) => n + c.pieces, 0);

  it("LP-1 sold 1 box of 12, the order line kept 12, repacked to 24, 1 box back: the quote covers 12 pieces, never 24", async () => {
    const s = await seed({
      label: "lp1",
      packAtSale: 12,
      orderLinePack: 12,
      packNow: 24,
      qty: 1,
      price: 12,
    });
    const q = await quote(s, 1, 0);
    expect(piecesOf(q)).toBe(12);
    expect(q.total).toBe(12);
  }, 60_000);

  it("LP-2 no pack on the invoice line or the order line, packed 24 today: 409 INLINE_RETURN_PACK_UNKNOWN, never 24 pieces", async () => {
    const s = await seed({
      label: "lp2",
      packAtSale: 12,
      orderLinePack: null,
      packNow: 24,
      qty: 1,
      price: 12,
    });
    await expect(quote(s, 1, 0)).rejects.toMatchObject({
      response: { code: "INLINE_RETURN_PACK_UNKNOWN" },
    });
  }, 60_000);

  it("LP-3 a loose product (no pack anywhere, none today): 5 sold at 1.00, 3 back prices 3 pieces at 3.00", async () => {
    const s = await seed({
      label: "lp3",
      packAtSale: null,
      orderLinePack: null,
      packNow: null,
      qty: 5,
      price: 1,
    });
    const q = await quote(s, 0, 3);
    expect(piecesOf(q)).toBe(3);
    expect(q.total).toBe(3);
  }, 60_000);

  it("LP-4 (a) sold loose, a Pieces answer to 24 after the sale: the line counted pieces, 3 back price 3 pieces at 3.00", async () => {
    const s = await seed({
      label: "lp4",
      packAtSale: null,
      orderLinePack: null,
      packNow: 24,
      qty: 5,
      price: 1,
      introsAfterSale: [{ reading: "piece", to: 24 }],
    });
    const q = await quote(s, 0, 3);
    expect(piecesOf(q)).toBe(3);
    expect(q.total).toBe(3);
  }, 60_000);

  it("LP-5 (c) sold loose at 24.00, Boxes x6 then Boxes x4 after the sale: the answers multiply to a box of 24, 24 pieces back price 24.00", async () => {
    const s = await seed({
      label: "lp5",
      packAtSale: null,
      orderLinePack: null,
      packNow: 4,
      qty: 1,
      price: 24,
      introsAfterSale: [
        { reading: "box", to: 6 },
        { reading: "box", to: 4 },
      ],
    });
    const q = await quote(s, 0, 24);
    expect(piecesOf(q)).toBe(24);
    expect(q.total).toBe(24);
  }, 60_000);
});
