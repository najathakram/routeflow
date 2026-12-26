/**
 * B1659 (lens 10:30Z), real Postgres: a sale's ONE live invoice, billed whole, is edited down while still a DRAFT. The order
 * must follow it (R1); a cut below what was delivered is refused with 409 LINE_ALREADY_DELIVERED (R2). The partial-bill and
 * split-sale rules stay as pinned by recompute-order-partial.db.spec.ts (T6, T7).
 *
 * Sale: one order and one DRAFT invoice linked by orderItemId: a base line of 1,505.00 and a boxed target line (pack 5, 8.50
 * a piece, so 42.50 a box). The creation SALE rows are booked as a real sale's creation books them.
 * An undelivered sale sits in PARTIALLY_DELIVERED with PENDING lines: an order-linked DRAFT on a not-yet-delivered order is a locked
 * "pending mirror" (400), and this order status is the one the existing partial-bill specs use for an editable draft.
 *
 * Collected only by jest.db.config.js. SAFETY: throwaway `qa-b1659w-<run>-<n>` tenants approved by `assertTestTenant`;
 * `afterAll` deletes exactly the rows this run created, in FK order.
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import { describeDb } from "../common/testing/db-spec";
import { OFFICE_MARKED_NOTE } from "../orders/office-evidence-completion";
import { orderStockReference } from "../orders/order-stock";
import { recordPackChange } from "../products/pack-history";
import { buildInvoiceLedHarness } from "./correction/testing/invoice-led-db-harness";
import { isOrderInStep } from "./invoice-order-match";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let tenantSeq = 0;

describeDb("B1659: a whole-sale DRAFT edited down, real Postgres", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  const tenantIds: string[] = [];

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
  });

  afterAll(async () => {
    for (const tenantId of tenantIds) {
      const w = { where: { tenantId } };
      // eslint-disable-next-line no-await-in-loop
      await Promise.resolve()
        .then(() => h.prisma.regulatedSalesLedger.deleteMany(w))
        .then(() => h.prisma.auditLog.deleteMany(w))
        .then(() => h.prisma.stockMovement.deleteMany(w))
        .then(() => h.prisma.deliveryMutation.deleteMany(w))
        .then(() => h.prisma.invoicePayment.deleteMany(w))
        .then(() => h.prisma.invoiceItem.deleteMany(w))
        .then(() => h.prisma.invoice.deleteMany(w))
        .then(() => h.prisma.orderRevision.deleteMany(w))
        .then(() => h.prisma.orderItem.deleteMany(w))
        .then(() => h.prisma.order.deleteMany(w))
        .then(() => h.prisma.product.deleteMany(w))
        .then(() => h.prisma.customer.deleteMany(w))
        .then(() => h.prisma.user.deleteMany(w))
        .then(() => h.prisma.tenant.delete({ where: { id: tenantId } }))
        .catch((e) => console.warn(`whole-sale-draft-restate.db.spec: cleanup failed: ${e}`));
    }
    await h?.prisma.$disconnect();
  });

  const BASE_PRICE = 1505;
  const PACK = 5;
  const PIECE = 8.5;
  const num = (v: unknown) => Number(v);

  /** The sale: order + one DRAFT invoice, target line at `startPieces`, creation SALE rows booked. */
  async function seed(
    label: string,
    opts: { delivered?: boolean; startPieces?: number; legacyLinks?: boolean } = {},
  ) {
    const { prisma, tenantCtx } = h;
    const startPieces = opts.startPieces ?? 1;
    tenantSeq += 1;
    const slug = assertTestTenant(
      `qa-b1659w-${RUN}-${tenantSeq}-${label}`,
      "whole-sale-draft-restate.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: `B1659W ${slug}` } });
    const tenantId = tenant.id;
    tenantIds.push(tenantId);
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customer = await prisma.customer.create({
      data: { userId: user.id, businessName: "Acme Retail", contactName: "qa", tenantId },
    });
    const baseProduct = await prisma.product.create({
      data: {
        name: `Base ${slug}`,
        unit: "ea",
        pricePerUnit: BASE_PRICE,
        currentStock: 100,
        tenantId,
      },
    });
    const boxProduct = await prisma.product.create({
      data: {
        name: `Crate ${slug}`,
        unit: "ea",
        pricePerUnit: PIECE,
        unitsPerBox: PACK,
        currentStock: 1000,
        tenantId,
      },
    });
    const targetSub = startPieces * PIECE;
    const order = await prisma.order.create({
      data: {
        customerId: customer.id,
        status: opts.delivered ? "DELIVERED" : "PARTIALLY_DELIVERED",
        subtotal: BASE_PRICE + targetSub,
        total: BASE_PRICE + targetSub,
        tenantId,
      },
    });
    const status = opts.delivered ? "DELIVERED" : "PENDING";
    const baseLine = await prisma.orderItem.create({
      data: {
        tenantId,
        orderId: order.id,
        productId: baseProduct.id,
        status,
        qty: 1,
        deliveredQty: opts.delivered ? 1 : 0,
        invoicedQty: 1,
        unitPrice: BASE_PRICE,
        subtotal: BASE_PRICE,
      },
    });
    const targetLine = await prisma.orderItem.create({
      data: {
        tenantId,
        orderId: order.id,
        productId: boxProduct.id,
        status,
        qty: startPieces,
        boxes: Math.floor(startPieces / PACK),
        pieces: startPieces % PACK,
        unitsPerBox: PACK,
        deliveredQty: opts.delivered ? startPieces : 0,
        invoicedQty: startPieces,
        unitPrice: PIECE * PACK,
        subtotal: targetSub,
      },
    });
    if (opts.delivered)
      for (const [li, p, q] of [
        [baseLine, baseProduct, 1],
        [targetLine, boxProduct, startPieces],
      ] as const)
        await prisma.deliveryMutation.create({
          data: {
            tenantId,
            orderId: order.id,
            orderItemId: li.id,
            productId: p.id,
            routeRunStopId: null,
            driverId: null,
            type: "DELIVERED",
            quantityDelivered: q,
            note: OFFICE_MARKED_NOTE,
          },
        });
    await h.bookSale(tenantId, order.id, [
      { productId: baseProduct.id, qty: 1 },
      { productId: boxProduct.id, qty: startPieces },
    ]);
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderId: order.id,
        invoiceNumber: `INV-B1659W-${RUN}-${tenantSeq}`,
        status: "DRAFT",
        subtotal: BASE_PRICE + targetSub,
        total: BASE_PRICE + targetSub,
        items: {
          create: [
            {
              tenantId,
              orderItemId: baseLine.id,
              productId: baseProduct.id,
              description: "Base",
              qty: 1,
              unitPrice: BASE_PRICE,
              subtotal: BASE_PRICE,
            },
            {
              tenantId,
              orderItemId: targetLine.id,
              productId: boxProduct.id,
              description: "Crate",
              qty: startPieces,
              boxes: Math.floor(startPieces / PACK),
              pieces: startPieces % PACK,
              unitsPerBox: PACK,
              unitPrice: PIECE * PACK,
              subtotal: targetSub,
            },
          ],
        } as any,
      },
      include: { items: true },
    });
    // A legacy invoice row carries no orderItemId: the back-sync matches it to its order line by product.
    if (opts.legacyLinks)
      await prisma.invoiceItem.updateMany({
        where: { invoiceId: invoice.id },
        data: { orderItemId: null },
      });
    const baseItem = invoice.items.find((i: any) => i.orderItemId === baseLine.id)!;
    const targetItem = invoice.items.find((i: any) => i.orderItemId === targetLine.id)!;
    /** One save of the DRAFT with the target line at `pieces`. */
    const saveTarget = (pieces: number) =>
      tenantCtx.run(tenantId, () =>
        h.invoicesService.update(invoice.id, {
          items: [
            {
              id: baseItem.id,
              productId: baseProduct.id,
              description: "Base",
              qty: 1,
              unitPrice: BASE_PRICE,
            },
            {
              id: targetItem.id,
              productId: boxProduct.id,
              description: "Crate",
              qty: pieces,
              boxes: Math.floor(pieces / PACK),
              pieces: pieces % PACK,
              unitPrice: PIECE * PACK,
            },
          ],
        } as any),
      );
    const orderTarget = () => prisma.orderItem.findUniqueOrThrow({ where: { id: targetLine.id } });
    const orderNow = () => prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    const invoiceNow = () => prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } });
    const saleRows = async (productId: string) =>
      (
        await prisma.stockMovement.findMany({
          where: { tenantId, productId, reference: orderStockReference(order.id), type: "SALE" },
        })
      ).reduce((s: number, r: any) => s + num(r.quantity), 0);
    return {
      tenantId,
      order,
      invoice,
      baseProduct,
      boxProduct,
      targetLine,
      saveTarget,
      orderTarget,
      orderNow,
      invoiceNow,
      saleRows,
    };
  }

  const TOTAL_AT_5 = BASE_PRICE + 5 * PIECE; // 1,547.50

  it("T1 REG-B1659-W1: three saves (1, 25, then 5 pieces): the order follows the invoice down", async () => {
    const s = await seed("t1");
    await s.saveTarget(1);
    await s.saveTarget(25);
    await s.saveTarget(5);
    const line = await s.orderTarget();
    // Wrong value on master (spec prediction, observed on the CI DB lane): qty 25, subtotal 212.50, order total 1,717.50.
    expect(num(line.qty)).toBe(5);
    expect(num(line.subtotal)).toBe(5 * PIECE);
    expect(num(line.invoicedQty)).toBe(5);
    expect(line.status).toBe("PENDING");
    expect(num((await s.orderNow()).total)).toBe(TOTAL_AT_5);
    expect(num((await s.invoiceNow()).total)).toBe(TOTAL_AT_5);
  });

  it("T2 REG-B1659-W2: after the down-edit, send() is 200 and the order is in step", async () => {
    const s = await seed("t2");
    await s.saveTarget(25);
    await s.saveTarget(5);
    const sent: any = await h.tenantCtx.run(s.tenantId, () =>
      h.invoicesService.send(s.invoice.id, { allowPreDelivery: true }),
    );
    expect(sent.status).toBe("SENT");
    expect(num((await s.orderNow()).total)).toBe(num((await s.invoiceNow()).total));
    expect(await isOrderInStep(h.prisma.forTenant(), s.tenantId, s.order.id)).toBe(true);
  });

  it("T3 REG-B1659-W3: the up-edit and the down-edit each write one SYSTEM_INVOICE_SYNC revision", async () => {
    const s = await seed("t3");
    await s.saveTarget(25);
    await s.saveTarget(5);
    const revs = await h.prisma.orderRevision.findMany({
      where: { orderId: s.order.id, source: "SYSTEM_INVOICE_SYNC" },
    });
    // Master writes 1 (the down-edit writes none).
    expect(revs).toHaveLength(2);
  });

  it("T4 REG-B1659-W4: before delivery, the order's SALE rows for the product sum to -5 after the down-edit", async () => {
    const s = await seed("t4");
    await s.saveTarget(25);
    await s.saveTarget(5);
    expect(await s.saleRows(s.boxProduct.id)).toBe(-5); // master: -25
  });

  it("T5 REG-B1659-W5: a DELIVERED whole-sale DRAFT cut below delivered is 409 LINE_ALREADY_DELIVERED, nothing written", async () => {
    const s = await seed("t5", { delivered: true, startPieces: 25 });
    const err: any = await s.saveTarget(5).catch((e) => e);
    expect(err?.getResponse?.()).toMatchObject({ code: "LINE_ALREADY_DELIVERED" }); // master: 200, out of step
    const inv = await h.prisma.invoiceItem.findFirstOrThrow({
      where: { invoiceId: s.invoice.id, productId: s.boxProduct.id },
    });
    expect(num(inv.qty)).toBe(25);
    expect(num((await s.orderTarget()).qty)).toBe(25);
    expect(num((await s.orderNow()).total)).toBe(BASE_PRICE + 25 * PIECE);
    expect(
      await h.prisma.stockMovement.count({
        where: { tenantId: s.tenantId, reference: orderStockReference(s.order.id), notes: "EDIT" },
      }),
    ).toBe(0);
  });

  it("T6 pin: createPartialFromOrder 6 of 10, then the draft down 6 -> 2: the order keeps 10 / 100.00, invoicedQty 2", async () => {
    const { prisma, tenantCtx, invoicesService } = h;
    tenantSeq += 1;
    const slug = assertTestTenant(
      `qa-b1659w-${RUN}-${tenantSeq}-t6`,
      "whole-sale-draft-restate.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: `B1659W ${slug}` } });
    tenantIds.push(tenant.id);
    const user = await prisma.user.create({
      data: {
        email: `${slug}@example.invalid`,
        username: slug,
        role: "CUSTOMER",
        tenantId: tenant.id,
      },
    });
    const customer = await prisma.customer.create({
      data: {
        userId: user.id,
        businessName: "Acme Retail",
        contactName: "qa",
        tenantId: tenant.id,
      },
    });
    const product = await prisma.product.create({
      data: { name: `A ${slug}`, unit: "ea", pricePerUnit: 10, tenantId: tenant.id },
    });
    const order = await prisma.order.create({
      data: {
        customerId: customer.id,
        status: "PARTIALLY_DELIVERED",
        subtotal: 100,
        total: 100,
        tenantId: tenant.id,
      },
    });
    const line = await prisma.orderItem.create({
      data: {
        orderId: order.id,
        productId: product.id,
        status: "PENDING",
        qty: 10,
        unitPrice: 10,
        subtotal: 100,
        tenantId: tenant.id,
      },
    });
    const invoice = await tenantCtx.run(tenant.id, () =>
      invoicesService.createPartialFromOrder(order.id, {
        items: [{ orderItemId: line.id, qty: 6 }],
      }),
    );
    await tenantCtx.run(tenant.id, () =>
      invoicesService.update((invoice as any).id, {
        items: [{ productId: product.id, qty: 2, unitPrice: 10, description: "A" }],
      } as any),
    );
    const after = await prisma.orderItem.findUniqueOrThrow({ where: { id: line.id } });
    expect(num(after.qty)).toBe(10);
    expect(num(after.subtotal)).toBe(100);
    expect(num(after.invoicedQty)).toBe(2);
  });

  it("T7 pin: two live invoices, each billing its own line whole: a cut on one keeps the order line (today's rule)", async () => {
    const { prisma, tenantCtx, invoicesService } = h;
    tenantSeq += 1;
    const slug = assertTestTenant(
      `qa-b1659w-${RUN}-${tenantSeq}-t7`,
      "whole-sale-draft-restate.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: `B1659W ${slug}` } });
    const tenantId = tenant.id;
    tenantIds.push(tenantId);
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customer = await prisma.customer.create({
      data: { userId: user.id, businessName: "Acme Retail", contactName: "qa", tenantId },
    });
    const pA = await prisma.product.create({
      data: { name: `A ${slug}`, unit: "ea", pricePerUnit: 10, tenantId },
    });
    const pB = await prisma.product.create({
      data: { name: `B ${slug}`, unit: "ea", pricePerUnit: 5, tenantId },
    });
    const order = await prisma.order.create({
      data: {
        customerId: customer.id,
        status: "PARTIALLY_DELIVERED",
        subtotal: 70,
        total: 70,
        tenantId,
      },
    });
    const lineA = await prisma.orderItem.create({
      data: {
        tenantId,
        orderId: order.id,
        productId: pA.id,
        status: "PENDING",
        qty: 4,
        invoicedQty: 4,
        unitPrice: 10,
        subtotal: 40,
      },
    });
    const lineB = await prisma.orderItem.create({
      data: {
        tenantId,
        orderId: order.id,
        productId: pB.id,
        status: "PENDING",
        qty: 6,
        invoicedQty: 6,
        unitPrice: 5,
        subtotal: 30,
      },
    });
    const mk = (n: number, li: { id: string }, p: { id: string }, qty: number, price: number) =>
      prisma.invoice.create({
        data: {
          tenantId,
          customerId: customer.id,
          orderId: order.id,
          invoiceNumber: `INV-B1659W-${RUN}-${tenantSeq}-${n}`,
          status: "DRAFT",
          subtotal: qty * price,
          total: qty * price,
          items: {
            create: [
              {
                tenantId,
                orderItemId: li.id,
                productId: p.id,
                description: "x",
                qty,
                unitPrice: price,
                subtotal: qty * price,
              },
            ],
          } as any,
        },
        include: { items: true },
      });
    const i1 = await mk(1, lineA, pA, 4, 10);
    await mk(2, lineB, pB, 6, 5);
    await tenantCtx.run(tenantId, () =>
      invoicesService.update(i1.id, {
        items: [{ id: i1.items[0].id, productId: pA.id, description: "x", qty: 2, unitPrice: 10 }],
      } as any),
    );
    const a = await prisma.orderItem.findUniqueOrThrow({ where: { id: lineA.id } });
    expect(num(a.qty)).toBe(4); // the named gap: the order line is kept
    expect(num(a.subtotal)).toBe(40);
    expect(num(a.invoicedQty)).toBe(2);
  });

  it("T8 pin: the up-edit 1 -> 25 is the full sync, as today", async () => {
    const s = await seed("t8");
    await s.saveTarget(25);
    const line = await s.orderTarget();
    expect(num(line.qty)).toBe(25);
    expect(num(line.subtotal)).toBe(25 * PIECE);
    expect(num(line.invoicedQty)).toBe(25);
    expect(num((await s.orderNow()).total)).toBe(BASE_PRICE + 25 * PIECE);
  });

  it("T10 R2 resolves a legacy row (no orderItemId) like the back-sync does: an unchanged DELIVERED save is not refused", async () => {
    const s = await seed("t10", { delivered: true, startPieces: 25, legacyLinks: true });
    await s.saveTarget(25); // red before the fix: 409 LINE_ALREADY_DELIVERED (the row is not matched by orderItemId)
    expect(num((await s.orderTarget()).qty)).toBe(25);
  });

  it("T11 R2 still refuses a real cut on a legacy row (matched by product)", async () => {
    const s = await seed("t11", { delivered: true, startPieces: 25, legacyLinks: true });
    const err: any = await s.saveTarget(5).catch((e) => e);
    expect(err?.getResponse?.()).toMatchObject({ code: "LINE_ALREADY_DELIVERED" });
    expect(num((await s.orderTarget()).qty)).toBe(25);
  });

  it.each([
    ["4 singles, one save", null, ["cut and add"]],
    ["4 singles, two saves", null, ["add", "cut"]],
    // the first save writes the line's own pack of 12 on the order line
    ["4 packs of 12, a price first", 12, ["price", "add", "cut"]],
    ["4 packs of 12, a price between", 12, ["add", "price", "cut"]],
  ] as Array<[string, number | null, string[]]>)(
    "T12 W-3008: delivered %s, now a pack of 24: cut to 3 with 1 added saves as on master and sends",
    async (_, from, saves) => {
      const s = await seed("t12", { delivered: true, startPieces: 4 });
      const { prisma, tenantCtx, invoicesService } = h;
      const id = s.boxProduct.id;
      const plain = { boxes: null, pieces: null, unitsPerBox: null, unitPrice: PIECE };
      await prisma.product.update({ where: { id }, data: { unitsPerBox: from } });
      await prisma.orderItem.updateMany({ where: { productId: id }, data: plain });
      const billed = { ...plain, unitsPerBox: from };
      await prisma.invoiceItem.updateMany({ where: { productId: id }, data: billed });
      await tenantCtx.run(s.tenantId, () =>
        prisma.tenantTransaction((tx: any) =>
          recordPackChange(tx, { tenantId: s.tenantId, productId: id, to: 24 }),
        ),
      );
      await prisma.product.update({ where: { id }, data: { unitsPerBox: 24 } });
      const old = { orderItemId: s.targetLine.id };
      const save = async (oldQty: number, add: boolean) => {
        const items = await prisma.invoiceItem.findMany({ where: { invoiceId: s.invoice.id } });
        const rows = items.map((i: any) => ({
          id: i.id,
          productId: i.productId,
          description: i.description,
          qty: i.orderItemId === old.orderItemId ? oldQty : num(i.qty),
          unitPrice: i.orderItemId === old.orderItemId ? price : num(i.unitPrice),
        }));
        const added = { productId: id, description: "Crate", qty: 1, unitPrice: PIECE };
        await tenantCtx.run(s.tenantId, () =>
          invoicesService.update(s.invoice.id, { items: add ? [...rows, added] : rows } as any),
        );
      };
      let price = PIECE;
      for (const what of saves) {
        if (what === "price") price = PIECE + 1;
        await save(what.startsWith("cut") ? 3 : 4, what.endsWith("add")); // was 409 LINE_ALREADY_DELIVERED
      }
      const total = BASE_PRICE + 3 * price + PIECE;
      expect(num((await s.invoiceNow()).total)).toBe(total);
      expect(num((await s.orderNow()).total)).toBe(total);
      // the 4 delivered singles stay out, and the new pack leaves with its 24
      expect(await s.saleRows(id)).toBe(-28);
      await expect(save(3, false)).resolves.toBeUndefined();
      const under: any = await save(2, false).catch((e: any) => e); // 3 billed of 4 delivered, refused on master too
      expect(under?.getResponse?.()).toMatchObject({ code: "LINE_ALREADY_DELIVERED" });
      await tenantCtx.run(s.tenantId, () => invoicesService.send(s.invoice.id));
      expect((await s.invoiceNow()).status).toBe("SENT"); // master: refused, the invoice needs a review
    },
  );

  it("T13 W-3008: a second delivered-less line of a product whose pack did not change lifts no refusal", async () => {
    const s = await seed("t13", { delivered: true, startPieces: 25 });
    const { id: _id, createdAt: _at, ...copy } = await s.orderTarget();
    const more = {
      qty: 5,
      boxes: 1,
      pieces: 0,
      deliveredQty: 0,
      invoicedQty: 5,
      subtotal: 5 * PIECE,
    };
    const line = await h.prisma.orderItem.create({ data: { ...copy, ...more } as any });
    const rows = await h.prisma.invoiceItem.findMany({ where: { invoiceId: s.invoice.id } });
    const {
      id: _row,
      createdAt: _rowAt,
      ...bill
    } = rows.find((i: any) => i.orderItemId === s.targetLine.id) as any;
    await h.prisma.invoiceItem.create({
      data: { ...bill, orderItemId: line.id, qty: 5, boxes: 1, pieces: 0, subtotal: 5 * PIECE },
    });
    const items = (await h.prisma.invoiceItem.findMany({ where: { invoiceId: s.invoice.id } })).map(
      (i: any) => ({
        id: i.id,
        productId: i.productId,
        description: i.description,
        qty: num(i.qty) === 25 ? 20 : num(i.qty),
        ...(i.boxes == null ? {} : { boxes: num(i.qty) === 25 ? 4 : i.boxes, pieces: 0 }),
        unitPrice: num(i.unitPrice),
      }),
    );
    const err: any = await h.tenantCtx
      .run(s.tenantId, () => h.invoicesService.update(s.invoice.id, { items } as any))
      .catch((e: any) => e);
    expect(err?.getResponse?.()).toMatchObject({ code: "LINE_ALREADY_DELIVERED" });
  });
});
