/**
 * W-2606, real Postgres: a charge (a typed line with no product) on an issued invoice, through its whole life. One sale
 * of 2 x a $10 stock-tracked product and one $15 charge at 8% (subtotal 35.00, tax 2.80, total 37.80), made by the real
 * `createSale`, then edited, voided, credited and read by the profit report.
 *
 * Run (local compose Postgres only, never another database):
 *   npm run local:up && npm run local:migrate && npm run local:test:db
 * or this file alone, with DATABASE_URL pointing at localhost:
 *   cd apps/api && npx jest -c jest.db.config.js charge-line-life
 *
 * NOT covered: the PDF template model and the receipt rendering (InvoicePdfService is mocked, as the harness requires;
 * the case reads the rows with the PDF's own include instead).
 *
 * Collected only by jest.db.config.js. SAFETY: throwaway `qa-w2606-<run>-<n>` tenants approved by `assertTestTenant`;
 * `afterAll` deletes exactly the tenants this run created, in FK order.
 */
jest.mock("../invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import { deliveredNotBilledQty, NSF_FEE_DESCRIPTION_PREFIX } from "@routeflow/pricing";
import type { JwtPayload } from "../../auth/jwt-payload.interface";
import { BookkeepingService } from "../../bookkeeping/bookkeeping.service";
import { IdempotencyService } from "../../common/idempotency.service";
import { describeDb } from "../../common/testing/db-spec";
import { CreditNotesService } from "../../credit-notes/credit-notes.service";
import { NumberingService } from "../../import/numbering.service";
import { RegulatedLedgerService } from "../../regulated/regulated-ledger.service";
import { recorderOf } from "../payment-row-writer";
import { SEND_SNAPSHOT_INCLUDE } from "../invoice-send-snapshot";
import { buildInvoiceLedHarness } from "./testing/invoice-led-db-harness";
import { InvoiceSaleVoider } from "./void-sale";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let tenantSeq = 0;

describeDb("W-2606: the life of a charge on an issued invoice, real Postgres", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  const createdTenantIds: string[] = [];
  const noop = { emitOrderStatusChanged: jest.fn(), emitCreditNoteCreated: jest.fn() } as any;

  async function cleanupTenant(tenantId: string): Promise<void> {
    const w = { where: { tenantId } };
    await h.prisma.regulatedSalesLedger.deleteMany(w);
    await h.prisma.auditLog.deleteMany(w);
    await h.prisma.creditNoteItem.deleteMany(w);
    await h.prisma.creditNote.deleteMany(w);
    await h.prisma.systemConfig.deleteMany(w);
    await h.prisma.stockMovement.deleteMany(w);
    await h.prisma.deliveryMutation.deleteMany(w);
    await h.prisma.invoicePayment.deleteMany(w);
    await h.prisma.invoiceItem.deleteMany(w);
    await h.prisma.invoice.deleteMany(w);
    await h.prisma.orderRevision.deleteMany(w);
    await h.prisma.orderItem.deleteMany(w);
    await h.prisma.order.deleteMany(w);
    await h.prisma.customer.deleteMany(w);
    await h.prisma.product.deleteMany(w);
    await h.prisma.user.deleteMany(w);
    await h.prisma.tenant.delete({ where: { id: tenantId } });
  }

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
    // the harness's settings are empty: this file needs the tenant rate the sale is taxed at
    h.orders.systemConfig = {
      get: async (key: string) => (key === "settings.taxRate" ? "8" : null),
      getAll: async () => ({}),
    };
  }, 120_000);

  afterAll(async () => {
    for (const tenantId of createdTenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await cleanupTenant(tenantId).catch(() => undefined); // never masks a test's own result
    }
    await h?.prisma.$disconnect();
  }, 120_000);

  /** A tenant with the switch on, one product (100 on hand, cost $3) and the issued sale with its charge. */
  async function sell(chargeQty = 1) {
    const { prisma } = h;
    tenantSeq += 1;
    const slug = assertTestTenant(`qa-w2606-${RUN}-${tenantSeq}`, "charge-line-life.db.spec.ts");
    const tenantId = (await prisma.tenant.create({ data: { slug, name: `w2606 ${slug}` } })).id;
    createdTenantIds.push(tenantId);
    h.switchOn.add(tenantId);
    const user = async (tag: string, role: string) =>
      (
        await prisma.user.create({
          data: {
            email: `${tag}-${slug}@example.invalid`,
            username: `${tag}-${slug}`,
            role: role as never,
            tenantId,
          },
        })
      ).id;
    const buyer = await user("c", "CUSTOMER");
    const admin = await user("a", "TENANT_ADMIN");
    const customer = await prisma.customer.create({
      data: { userId: buyer, businessName: "Acme Retail", contactName: "Tester", tenantId },
    });
    const product = await prisma.product.create({
      data: {
        name: `A ${slug}`,
        unit: "ea",
        pricePerUnit: 10,
        averageCost: 3,
        currentStock: 100,
        tenantId,
      },
    });
    const principal = {
      sub: admin,
      username: `a-${slug}`,
      role: "TENANT_ADMIN",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    } as JwtPayload;
    const inTenant = <T>(fn: () => Promise<T>) => h.tenantCtx.run(tenantId, fn);
    const made: any = await inTenant(() =>
      h.orders.createSale(
        {
          customerId: customer.id,
          items: [
            { productId: product.id, qty: 2 },
            ...(chargeQty ? [{ name: "Delivery", unitPrice: 15, qty: chargeQty }] : []),
          ],
          deliveredNow: true,
        },
        principal,
      ),
    );
    const invoiceId: string = made.id;

    const invoice = () =>
      prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId }, include: { items: true } });
    const money = async () => {
      const i = await invoice();
      return { subtotal: Number(i.subtotal), tax: Number(i.taxAmount), total: Number(i.total) };
    };
    const chargeRow = async () => (await invoice()).items.find((r) => r.productId === null);
    const baseline = await prisma.stockMovement.count({ where: { tenantId } });
    const newStock = async () =>
      (
        await prisma.stockMovement.findMany({
          where: { tenantId },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        })
      )
        .slice(baseline)
        .map((r) => ({ productId: r.productId, qty: Number(r.quantity) }));
    const onHand = async () =>
      Number((await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).currentStock);

    /** The invoice as the edit page sends it: every stored line, changed or left out. */
    const bodyOf = async (
      change: (row: { productId?: string; qty: number; unitPrice: number }) => object | null,
      shippedLines?: { orderItemId: string; answer: "KEPT" | "CAME_BACK" }[],
    ) => {
      const stored = await invoice();
      const items = stored.items.flatMap((r) => {
        const row = {
          id: r.id,
          ...(r.productId ? { productId: r.productId } : {}),
          description: r.description,
          qty: Number(r.qty),
          unitPrice: Number(r.unitPrice),
        };
        const next = change(row);
        return next ? [next] : [];
      });
      return {
        items,
        ...(shippedLines ? { shippedLines } : {}),
        expectedUpdatedAt: stored.updatedAt.toISOString(),
      } as never;
    };
    const save = (dto: never) =>
      inTenant(() => h.invoicesService.update(invoiceId, dto, principal));
    const edit = async (...args: Parameters<typeof bodyOf>) => save(await bodyOf(...args));
    /** The charge's own order line, and what the order page flags on it ("handed over, not billed"). */
    const orderCharge = async () => {
      const order = await prisma.order.findFirstOrThrow({
        where: { tenantId },
        include: { lineItems: true },
      });
      const line = order.lineItems.find((l) => l.productId === null)!;
      const qty = Number(line.qty);
      const delivered = Number(line.deliveredQty);
      const billed = Number((await chargeRow())?.qty ?? 0);
      return {
        qty,
        delivered,
        notBilled: deliveredNotBilledQty(order.status, qty, delivered, billed),
      };
    };
    const productLine = async () =>
      (await invoice()).items.find((r) => r.productId === product.id)!;

    return {
      tenantId,
      customerId: customer.id,
      productId: product.id,
      invoiceId,
      principal,
      inTenant,
      invoice,
      money,
      chargeRow,
      orderCharge,
      productLine,
      newStock,
      onHand,
      bodyOf,
      save,
      edit,
    };
  }

  it("the issued invoice holds the charge, and so does the read the PDF is built from", async () => {
    const s = await sell();
    expect((await s.invoice()).status).toBe("SENT");
    expect(await s.money()).toEqual({ subtotal: 35, tax: 2.8, total: 37.8 });
    const charge = await s.chargeRow();
    expect(charge).toMatchObject({ description: "Delivery", productId: null });
    expect(Number(charge!.unitPrice)).toBe(15);
    expect(Number(charge!.subtotal)).toBe(15);
    const snapshot = await s.inTenant(() =>
      h.prisma
        .forTenant()
        .invoice.findUniqueOrThrow({ where: { id: s.invoiceId }, include: SEND_SNAPSHOT_INCLUDE }),
    );
    expect(snapshot.items.map((i) => i.description)).toContain("Delivery");
    expect(await s.onHand()).toBe(98); // the charge moved nothing
  }, 120_000);

  it("changing the product's quantity keeps the charge", async () => {
    const s = await sell();
    const line = await s.productLine();
    await s.edit(
      (row) => (row.productId ? { ...row, qty: 1 } : row),
      [{ orderItemId: line.orderItemId!, answer: "CAME_BACK" }],
    );
    expect(await s.money()).toEqual({ subtotal: 25, tax: 2, total: 27 });
    expect(await s.chargeRow()).toMatchObject({ description: "Delivery" });
    expect(await s.newStock()).toEqual([{ productId: s.productId, qty: 1 }]);
  }, 120_000);

  it("the charge's price can be changed", async () => {
    const s = await sell();
    await s.edit((row) => (row.productId ? row : { ...row, unitPrice: 20 }));
    expect(await s.money()).toEqual({ subtotal: 40, tax: 3.2, total: 43.2 });
    expect(await s.newStock()).toEqual([]);
  }, 120_000);

  it("the charge can be taken off with no shipped answer and no stock movement", async () => {
    const s = await sell();
    await s.edit((row) => (row.productId ? row : null));
    expect(await s.money()).toEqual({ subtotal: 20, tax: 1.6, total: 21.6 });
    expect(await s.chargeRow()).toBeUndefined();
    expect(await s.orderCharge()).toEqual({ qty: 0, delivered: 0, notBilled: 0 });
    expect(await s.newStock()).toEqual([]);
    expect(await s.onHand()).toBe(98);
  }, 120_000);

  it("a cut from 3 to 1 takes the order line's delivered figure down with it", async () => {
    const s = await sell(3);
    await s.edit((row) => (row.productId ? row : { ...row, qty: 1 }));
    expect(await s.money()).toEqual({ subtotal: 35, tax: 2.8, total: 37.8 });
    expect(await s.orderCharge()).toEqual({ qty: 1, delivered: 1, notBilled: 0 });
    expect(await s.newStock()).toEqual([]);
  }, 120_000);

  it("Void sale asks only about the product, then voids with that one answer", async () => {
    const s = await sell();
    const voider = new InvoiceSaleVoider(
      h.prisma,
      h.invoicesService,
      h.orders,
      h.orders.featureConfig,
      noop,
      new IdempotencyService(),
    );
    const voidSale = (dto: object) =>
      s.inTenant(() => voider.voidSale(s.invoiceId, dto as never, s.principal));
    const line = await s.productLine();
    await expect(voidSale({})).rejects.toMatchObject({
      response: {
        code: "INVOICE_VOID_SALE_ANSWER_MISSING",
        orderItemIds: [line.orderItemId],
      },
    });
    await voidSale({ shippedLines: [{ orderItemId: line.orderItemId, answer: "CAME_BACK" }] });
    expect((await s.invoice()).status).toBe("VOID");
    expect(await s.newStock()).toEqual([{ productId: s.productId, qty: 2 }]);
    expect(await s.onHand()).toBe(100);
  }, 120_000);

  it("a credit memo for the charge writes no stock movement", async () => {
    const s = await sell();
    const credits = new CreditNotesService(
      h.prisma,
      noop,
      new RegulatedLedgerService(h.prisma),
      { syncInvoiceCommissionSafe: jest.fn(), syncOrderInvoices: jest.fn() } as never,
      new NumberingService(h.prisma),
      new IdempotencyService(),
    );
    const charge = (await s.chargeRow())!;
    await s.inTenant(() =>
      credits.create({
        customerId: s.customerId,
        invoiceId: s.invoiceId,
        amount: 15,
        items: [{ invoiceItemId: charge.id, amount: 15, qty: 1 }],
      }),
    );
    expect(
      await h.prisma.creditNoteItem.count({
        where: { tenantId: s.tenantId, invoiceItemId: charge.id },
      }),
    ).toBe(1);
    expect(await s.newStock()).toEqual([]);
  }, 120_000);

  it("the profit report counts no cost for the charge", async () => {
    const s = await sell();
    const none = {} as never;
    const books = new BookkeepingService(h.prisma, none, none, none, none, none);
    const pnl = await s.inTenant(() => books.getProfitAndLoss());
    expect(pnl.revenue).toBe(35); // the charge is revenue
    expect(pnl.cogs).toBe(6); // 2 x $3; nothing for the charge
  }, 120_000);

  /** W-3288: 2 x 10.00 at 8% (21.60), its words corrected on the invoice. */
  describe("the words of a sent line", () => {
    const RIGHT = "Right name";
    const words =
      (more: object = {}) =>
      (row: object) => ({ ...row, description: RIGHT, ...more });
    const orderOf = (s: Awaited<ReturnType<typeof sell>>) =>
      h.prisma.order.findFirstOrThrow({
        where: { tenantId: s.tenantId },
        include: { lineItems: { orderBy: { createdAt: "asc" } } },
      });
    const revisions = (s: Awaited<ReturnType<typeof sell>>) =>
      h.prisma.auditLog.findMany({ where: { tenantId: s.tenantId, action: "invoice.revised" } });
    const pay = (s: Awaited<ReturnType<typeof sell>>, amount: number) =>
      s.inTenant(() =>
        h.invoicesService.recordPayment(s.invoiceId, { amount, method: "CASH" } as never, {
          by: recorderOf(s.principal, "STAFF"),
        }),
      );

    it.each([
      ["sent", 0, "SENT"],
      ["part paid", 5, "PARTIAL"],
      ["paid", 21.6, "PAID"],
    ])(
      "words alone on a %s invoice: only the invoice line's text and one history row",
      async (_n, paid, status) => {
        const s = await sell(0);
        if (paid) await pay(s, paid);
        const was = (await s.productLine()).description;
        const order = await orderOf(s);
        const before = await s.invoice();
        await s.edit(words());
        const after = await s.invoice();
        expect(after).toMatchObject({ status, paidAt: before.paidAt });
        const [line] = after.items;
        expect(after.items).toEqual([
          { ...before.items[0], description: RIGHT, updatedAt: line!.updatedAt },
        ]);
        expect(await s.money()).toEqual({ subtotal: 20, tax: 1.6, total: 21.6 });
        expect(await s.newStock()).toEqual([]);
        expect(await orderOf(s)).toEqual(order);
        const rows = await revisions(s);
        expect(rows).toHaveLength(1);
        expect(JSON.stringify(rows[0])).toContain(RIGHT);
        expect(JSON.stringify(rows[0])).toContain(was);
      },
      120_000,
    );

    it("words with 10.00 to 9.00: both saved, 19.44, one history row", async () => {
      const s = await sell(0);
      await s.edit(words({ unitPrice: 9 }));
      expect(await s.productLine()).toMatchObject({ description: RIGHT });
      expect(await s.money()).toEqual({ subtotal: 18, tax: 1.44, total: 19.44 });
      expect(await s.newStock()).toEqual([]);
      const rows = await revisions(s);
      expect(rows).toHaveLength(1);
      expect(JSON.stringify(rows[0])).toContain(RIGHT);
    }, 120_000);

    it("the corrected words stay through a quantity save and an edit on the order page", async () => {
      const s = await sell(0);
      await s.edit(words());
      await s.edit((row) => ({ ...row, qty: 5 }));
      expect(await s.productLine()).toMatchObject({ description: RIGHT });
      expect(await s.money()).toEqual({ subtotal: 50, tax: 4, total: 54 });
      expect(await s.newStock()).toEqual([{ productId: s.productId, qty: -3 }]);
      const order = await orderOf(s);
      await s.inTenant(() =>
        h.orders.updateOrderItems(
          order.id,
          { replaceAll: false, items: [{ id: order.lineItems[0]!.id, unitPrice: 9 }] },
          s.principal,
        ),
      );
      expect(await s.productLine()).toMatchObject({ description: RIGHT });
      expect(await s.money()).toMatchObject({ total: 48.6 });
    }, 120_000);

    it.each([
      ["alone", 0, {}, { subtotal: 35, tax: 2.8, total: 37.8 }],
      ["on a paid invoice", 37.8, {}, { subtotal: 35, tax: 2.8, total: 37.8 }],
      ["with a new price", 0, { unitPrice: 20 }, { subtotal: 40, tax: 3.2, total: 43.2 }],
    ])(
      "a charge's name %s: the same on the order and the invoice",
      async (_n, paid, more, money) => {
        const s = await sell();
        if (paid) await pay(s, paid);
        const { status, paidAt } = await s.invoice();
        await s.edit((row) => (row.productId ? row : { ...row, description: "Freight", ...more }));
        expect(await s.chargeRow()).toMatchObject({ description: "Freight" });
        const line = (await orderOf(s)).lineItems.find((l) => l.productId === null);
        expect(line).toMatchObject({ name: "Freight" });
        expect(await s.orderCharge()).toEqual({ qty: 1, delivered: 1, notBilled: 0 });
        expect(await s.invoice()).toMatchObject({ status, paidAt });
        expect(await s.money()).toEqual(money);
        expect(await s.newStock()).toEqual([]);
      },
      120_000,
    );

    it("the preview answers the same total, no refusal, and writes nothing", async () => {
      const s = await sell(0);
      const before = await s.invoice();
      for (const [more, totalAfter] of [
        [{}, 21.6],
        [{ unitPrice: 9 }, 19.44],
      ] as const) {
        const dto = await s.bodyOf(words(more));
        const p: any = await s.inTenant(() =>
          h.invoicesService.previewEdit(s.invoiceId, dto, s.principal),
        );
        expect(p.saleEdit.byAnswer.KEPT).toMatchObject({ wouldRefuse: null, totalAfter });
        expect(await s.invoice()).toEqual(before);
      }
    }, 120_000);

    it("the same save sent twice is stale the second time", async () => {
      const s = await sell(0);
      const dto = await s.bodyOf(words());
      await s.save(dto);
      const saved = await s.invoice();
      await expect(s.save(dto)).rejects.toMatchObject({ response: { code: "INVOICE_STALE" } });
      expect(await s.invoice()).toEqual(saved);
    }, 120_000);

    it.each([
      ["an empty name", { description: "  " }],
      ["257 characters", { description: "x".repeat(257) }],
      ["a returned-check name", { description: `${NSF_FEE_DESCRIPTION_PREFIX} 12` }],
    ])(
      "%s is refused, as before",
      async (_n, bad) => {
        const s = await sell(0);
        const before = await s.invoice();
        await expect(s.edit((row) => ({ ...row, ...bad }))).rejects.toMatchObject({ status: 400 });
        expect(await s.invoice()).toEqual(before);
      },
      120_000,
    );

    it("two rows for one order line: refused, as before", async () => {
      const s = await sell(0);
      const half = { qty: 1, subtotal: 10 };
      const { id, ...row } = { ...(await s.productLine()), ...half };
      await h.prisma.invoiceItem.update({ where: { id }, data: half });
      await h.prisma.invoiceItem.create({ data: row as never });
      const before = await s.invoice();
      await expect(s.edit(words())).rejects.toMatchObject({ status: 409 });
      expect(await s.invoice()).toEqual(before);
    }, 120_000);

    it("switch off: refused, as before", async () => {
      const s = await sell(0);
      h.switchOn.delete(s.tenantId);
      const before = await s.invoice();
      await expect(s.edit(words())).rejects.toMatchObject({
        response: { code: "INVOICE_EDIT_REFUSED", reason: "ORDER_LINKED" },
      });
      expect(await s.invoice()).toEqual(before);
    }, 120_000);

    it("an old bare variant name: a plain save writes nothing", async () => {
      const s = await sell(0);
      const parent = await h.prisma.product.create({
        data: { name: "Family", unit: "ea", pricePerUnit: 10, tenantId: s.tenantId },
      });
      await h.prisma.product.update({
        where: { id: s.productId },
        data: { name: "Classic", variantName: "Classic", parentProductId: parent.id },
      });
      const { id } = await s.productLine();
      await h.prisma.invoiceItem.update({ where: { id }, data: { description: "Classic" } });
      const before = await s.invoice();
      const read: any = await s.inTenant(() => h.invoicesService.findOne(s.invoiceId, s.principal));
      await s.edit((row) => ({ ...row, description: read.items[0].description }));
      expect(await s.invoice()).toEqual(before);
      await s.edit(words());
      expect((await s.productLine()).description).toBe(RIGHT);
    }, 120_000);
  });
});
