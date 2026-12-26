/**
 * W-2616, real Postgres: an invoice-led business's sale invoice never goes back to draft, a payment on a paid one can be
 * edited and voided, and Change customer never names Revert to draft or Reopen. Switch off, no order: as before.
 *
 * Collected only by jest.db.config.js. SAFETY: throwaway `qa-w2616-<run>-<n>` tenants approved by `assertTestTenant`;
 * `afterAll` deletes exactly the tenants this run created, in FK order.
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
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { describeDb } from "../common/testing/db-spec";
import { warmLockPool } from "../common/testing/warm-lock-pool";
import { draftInvoiceFirstSale, finalizeInvoiceFirstSale } from "../orders/invoice-first-sale";
import { buildInvoiceLedHarness } from "./correction/testing/invoice-led-db-harness";
import { InvoiceCustomerMove } from "./invoice-customer-move";
import { recorderOf } from "./payment-row-writer";
import { INVOICE_EDIT_MOVES_STOCK_KEY } from "./invoice-led";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let seq = 0;

const SENTENCE = "You can edit this invoice as it is. Use the Edit button.";

describeDb("W-2616: a sale invoice never goes back to draft, real Postgres", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  const tenants: string[] = [];

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
    await warmLockPool("order-merge", 2);
  }, 120_000);

  afterAll(async () => {
    const swallow = () => undefined;
    for (const tenantId of tenants) {
      const w = { where: { tenantId } };
      const p = h.prisma;
      for (const t of [
        p.regulatedSalesLedger,
        p.auditLog,
        p.systemConfig,
        p.stockMovement,
        p.deliveryMutation,
        p.invoicePayment,
        p.advancePayment,
        p.invoiceItem,
      ])
        // eslint-disable-next-line no-await-in-loop
        await (t as any).deleteMany(w).catch(swallow);
      // eslint-disable-next-line no-await-in-loop
      await p.invoice.deleteMany(w).catch(swallow);
      for (const t of [
        p.orderRevision,
        p.orderItem,
        p.order,
        p.customer,
        p.product,
        p.tenantFeatureConfig,
        p.user,
      ])
        // eslint-disable-next-line no-await-in-loop
        await (t as any).deleteMany(w).catch(swallow);
      // eslint-disable-next-line no-await-in-loop
      await p.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await h?.prisma.$disconnect();
  }, 120_000);

  /** A tenant (switch `mode`, null = no row), two customers, a sent invoice-first sale of 3 x $5 for the first. */
  async function seed(o: { mode?: string | null; walkIn?: boolean; order?: boolean } = {}) {
    const { prisma } = h;
    seq += 1;
    const slug = assertTestTenant(`qa-w2616-${RUN}-${seq}`, "invoice-sale-draft-return.db.spec.ts");
    const tenantId = (await prisma.tenant.create({ data: { slug, name: `w2616 ${slug}` } })).id;
    tenants.push(tenantId);
    const mode = o.mode === undefined ? "on" : o.mode;
    const setMode = async (m: string) => {
      const key = { tenantId, featureKey: INVOICE_EDIT_MOVES_STOCK_KEY };
      await prisma.tenantFeatureConfig.upsert({
        where: { tenantId_featureKey: key },
        create: { ...key, mode: m, reason: "seed" },
        update: { mode: m },
      });
    };
    if (mode) await setMode(mode);
    h.switchOn.add(tenantId); // the New sale that seeds the invoice
    const mkUser = async (tag: string, role: string) =>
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
    const mkCustomer = async (tag: string, isWalkIn = false) =>
      (
        await prisma.customer.create({
          data: {
            userId: await mkUser(tag, "CUSTOMER"),
            businessName: `Acme ${tag}`,
            contactName: "Tester",
            isWalkIn,
            tenantId,
          },
        })
      ).id;
    const a = await mkCustomer("a", o.walkIn);
    const b = await mkCustomer("b");
    const as = async (role: "TENANT_ADMIN" | "OPERATOR") =>
      ({
        sub: await mkUser(role.toLowerCase(), role),
        username: role,
        role,
        status: "ACTIVE",
        forcePasswordChange: false,
        tenantId,
        tenantSlug: slug,
      }) as JwtPayload;
    const admin = await as("TENANT_ADMIN");
    const staff = await as("OPERATOR");
    const inTenant = <T>(fn: () => Promise<T>) => h.tenantCtx.run(tenantId, fn);

    let invoiceId: string;
    if (o.order === false) {
      invoiceId = (
        await prisma.invoice.create({
          data: {
            tenantId,
            customerId: a,
            invoiceNumber: `INV-W2616-${RUN}-${seq}`,
            status: "SENT",
            subtotal: 15,
            total: 15,
          },
        })
      ).id;
    } else {
      const product = await prisma.product.create({
        data: { name: `Widget ${slug}`, unit: "ea", pricePerUnit: 5, currentStock: 100, tenantId },
      });
      const key = `w2616-${randomUUID()}`;
      await inTenant(() =>
        draftInvoiceFirstSale(
          h.orders,
          {
            customerId: a,
            items: [{ productId: product.id, qty: 3 }],
            deliveredNow: false,
            idempotencyKey: key,
            asDraft: true,
          } as never,
          admin,
        ),
      );
      invoiceId = (
        (await inTenant(() => finalizeInvoiceFirstSale(h.orders, admin, key, {}))) as { id: string }
      ).id;
    }
    const invoice = () => prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
    const total = Number((await invoice()).total);
    /** Paid in full in cash; returns the payment row's id. */
    const pay = async (amount = total) => {
      await inTenant(
        () =>
          h.invoicesService.recordPayment(
            invoiceId,
            { amount, method: "CASH" } as never,
            { by: recorderOf(admin, "STAFF") } as never,
          ) as Promise<unknown>,
      );
      return (
        await prisma.invoicePayment.findFirstOrThrow({
          where: { invoiceId, status: { not: "VOID" } },
          orderBy: { createdAt: "desc" },
        })
      ).id;
    };
    const voidPay = (paymentId: string) =>
      inTenant(() => h.invoicesService.voidPayment(invoiceId, paymentId, admin));
    const mover = new InvoiceCustomerMove(
      h.prisma,
      { syncInvoiceCommissionSafe: jest.fn().mockResolvedValue(undefined) } as never,
      { assertLinesSellable: jest.fn().mockResolvedValue(undefined) } as never,
      { can: async () => false } as never,
    );
    const move = async (user: JwtPayload) =>
      inTenant(async () =>
        mover.move(
          invoiceId,
          {
            customerId: b,
            expectedUpdatedAt: (await invoice()).updatedAt.toISOString(),
            reason: "wrong account",
          } as never,
          user,
        ),
      );
    return {
      tenantId,
      invoiceId,
      a,
      b,
      total,
      admin,
      staff,
      inTenant,
      invoice,
      pay,
      voidPay,
      move,
      setMode,
    };
  }

  const bodyOf = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: any) => ({ status: e.getStatus?.(), ...e.getResponse?.() }),
    );

  it("reopen of a paid sale is refused with the sentence; nothing changes", async () => {
    const s = await seed();
    await s.pay();
    const audits = () => h.prisma.auditLog.count({ where: { tenantId: s.tenantId } });
    const before = await audits();
    const got = await bodyOf(s.inTenant(() => h.invoicesService.reopenInvoice(s.invoiceId)));
    expect(got).toMatchObject({
      status: 409,
      code: "INVOICE_SALE_NO_DRAFT_RETURN",
      message: SENTENCE,
    });
    expect((await s.invoice()).status).toBe("PAID");
    expect(await audits()).toBe(before);
  }, 120_000);

  it("revert of a sent sale is refused the same way", async () => {
    const s = await seed();
    const got = await bodyOf(s.inTenant(() => h.invoicesService.revertInvoiceToDraft(s.invoiceId)));
    expect(got).toMatchObject({ status: 409, code: "INVOICE_SALE_NO_DRAFT_RETURN" });
    expect((await s.invoice()).status).toBe("SENT");
  }, 120_000);

  it("the switch off, or an invoice with no order: reopen and revert work as before", async () => {
    for (const o of [{ mode: "off" }, { mode: null }, { order: false }]) {
      // eslint-disable-next-line no-await-in-loop
      const s = await seed(o);
      // eslint-disable-next-line no-await-in-loop
      await s.inTenant(() => h.invoicesService.revertInvoiceToDraft(s.invoiceId));
      // eslint-disable-next-line no-await-in-loop
      expect((await s.invoice()).status).toBe("DRAFT");
      // eslint-disable-next-line no-await-in-loop
      await h.prisma.invoice.update({ where: { id: s.invoiceId }, data: { status: "PAID" } });
      // eslint-disable-next-line no-await-in-loop
      await s.inTenant(() => h.invoicesService.reopenInvoice(s.invoiceId));
      // eslint-disable-next-line no-await-in-loop
      expect((await s.invoice()).status).toBe("DRAFT");
    }
  }, 240_000);

  it("a switch that cannot be read: 503 and nothing written, on reopen and revert", async () => {
    const s = await seed();
    await s.setMode("On");
    const sent = await bodyOf(
      s.inTenant(() => h.invoicesService.revertInvoiceToDraft(s.invoiceId)),
    );
    expect(sent).toMatchObject({ status: 503, code: "INVOICE_SWITCH_UNREADABLE" });
    await h.prisma.invoice.update({ where: { id: s.invoiceId }, data: { status: "PAID" } });
    const paid = await bodyOf(s.inTenant(() => h.invoicesService.reopenInvoice(s.invoiceId)));
    expect(paid).toMatchObject({ status: 503, code: "INVOICE_SWITCH_UNREADABLE" });
    expect((await s.invoice()).status).toBe("PAID");
  }, 120_000);

  it("a payment on a PAID sale can be edited and voided; reopen stays refused after the void", async () => {
    const s = await seed();
    const paymentId = await s.pay();
    expect((await s.invoice()).status).toBe("PAID");
    await s.inTenant(() =>
      h.invoicesService.updatePayment(
        s.invoiceId,
        paymentId,
        { amount: s.total, method: "CHECK", referenceNumber: "1001" } as never,
        { user: s.admin } as never,
      ),
    );
    expect((await s.invoice()).status).toBe("PAID");
    await s.voidPay(paymentId);
    const status = (await s.invoice()).status;
    expect(status).not.toBe("PAID");
    const got = await bodyOf(s.inTenant(() => h.invoicesService.reopenInvoice(s.invoiceId)));
    expect(got).toMatchObject({ status: 400 }); // today's "Only PAID invoices can be reopened"
    expect((await s.invoice()).status).toBe(status);
  }, 120_000);

  it("a paid counter sale keeps the walk-in answer on reopen; its payment can still be edited and voided", async () => {
    const s = await seed({ walkIn: false });
    await h.prisma.order.updateMany({
      where: { tenantId: s.tenantId },
      data: { counterSale: true },
    });
    await h.prisma.customer.update({ where: { id: s.a }, data: { isWalkIn: true } });
    const paymentId = await s.pay();
    const got = await bodyOf(s.inTenant(() => h.invoicesService.reopenInvoice(s.invoiceId)));
    expect(got).toMatchObject({ status: 409, code: "WALK_IN_SALE_PAID" });
    await s.inTenant(() =>
      h.invoicesService.updatePayment(
        s.invoiceId,
        paymentId,
        { amount: s.total, method: "CHECK", referenceNumber: "1001" } as never,
        { user: s.admin } as never,
      ),
    );
    await s.voidPay(paymentId);
    // what voiding does on a counter sale: the invoice reads unpaid again, owed by the walk-in account
    expect(["SENT", "OVERDUE"]).toContain((await s.invoice()).status);
  }, 120_000);

  it("paid sale, payment voided: an admin moves it in one step", async () => {
    const s = await seed();
    await s.voidPay(await s.pay());
    await s.move(s.admin);
    expect((await s.invoice()).customerId).toBe(s.b);
    expect((await s.invoice()).status).toBe("DRAFT");
  }, 120_000);

  it("a voided row still blocks the one step with the switch off or no order", async () => {
    for (const o of [{ mode: "off" }, { order: false }]) {
      // eslint-disable-next-line no-await-in-loop
      const s = await seed(o);
      // eslint-disable-next-line no-await-in-loop
      await s.voidPay(await s.pay());
      // eslint-disable-next-line no-await-in-loop
      const got = await bodyOf(s.move(s.admin));
      expect(got).toMatchObject({ reason: "NOT_DRAFT" });
      // eslint-disable-next-line no-await-in-loop
      expect((await s.invoice()).customerId).toBe(s.a);
    }
  }, 240_000);

  it("staff on a sent, partly paid or paid sale are told to ask an admin, never to do a step first", async () => {
    const s = await seed();
    // W-2915: staff move a sent invoice by default; this business chose admins only
    await h.prisma.policyValue.create({
      data: {
        tenantId: s.tenantId,
        key: "invoicing.issuedEditBy",
        scopeType: "TENANT",
        value: "admins",
        reason: "W-2915 spec",
      },
    });
    const ask = {
      reason: "NOT_DRAFT",
      nextStep: null,
      saleStep: "ASK_ADMIN",
      message: "You can't change sent invoices. Ask an admin to switch it on for you.",
    };
    expect(await bodyOf(s.move(s.staff))).toMatchObject(ask);
    await s.pay(5);
    expect((await s.invoice()).status).toBe("PARTIAL");
    expect(await bodyOf(s.move(s.staff))).toMatchObject(ask);
    await s.pay(s.total - 5);
    expect((await s.invoice()).status).toBe("PAID");
    expect(await bodyOf(s.move(s.staff))).toMatchObject(ask);
  }, 120_000);
});
