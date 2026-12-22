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
import { deliveredNotBilledQty } from "@routeflow/pricing";
import type { JwtPayload } from "../../auth/jwt-payload.interface";
import { BookkeepingService } from "../../bookkeeping/bookkeeping.service";
import { IdempotencyService } from "../../common/idempotency.service";
import { describeDb } from "../../common/testing/db-spec";
import { CreditNotesService } from "../../credit-notes/credit-notes.service";
import { NumberingService } from "../../import/numbering.service";
import { RegulatedLedgerService } from "../../regulated/regulated-ledger.service";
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
            { name: "Delivery", unitPrice: 15, qty: chargeQty },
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

    /** A PATCH of the invoice as the edit page sends it: every stored line, changed or left out. */
    const edit = async (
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
      await inTenant(() =>
        h.invoicesService.update(
          invoiceId,
          {
            items,
            ...(shippedLines ? { shippedLines } : {}),
            expectedUpdatedAt: stored.updatedAt.toISOString(),
          } as never,
          principal,
        ),
      );
    };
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
});
