/**
 * W-1504 PR-2 (R4; real Postgres): every invoice void, the order cancel's included, writes ONE `invoice.voided` row in
 * the void's own transaction, through `voidInvoiceAndReleaseInTx` (invoice-void-tx.ts).
 *
 *   T5:   void a SENT 1250.00 invoice with no payments -> one v1 row, before {SENT, 1250, 1250, 0}, after {VOID}, reason null.
 *   T5r:  the reason is stored trimmed.
 *   T6:   cancelling an invoiced order writes one row per non-VOID invoice, the cancelling user as actor.
 *   T7:   an invoice paid 40.00 by an advance and 25.00 by a credit note: before.confirmedPaid is 65 (read BEFORE the
 *         release; 0 if it is read after), and both applications are refs.
 *   T7s:  sourced notes are refs labelled with what the void did to them ("voided" unused, "capped" part used).
 *   T6a:  the row commits or rolls back with the void: a throwing audit write leaves the invoice SENT and the advance whole.
 * Commit 3 (the status moves):
 *   T-unvoid:  unvoid writes invoice.unvoided, before {VOID, 1250}, after {DRAFT, 1250}, the reason trimmed.
 *   T-revert:  revert-to-draft writes invoice.reverted-to-draft, before the snapshot {SENT, 1250, 1250, 0}, after {DRAFT}.
 *   T-reopen:  reopening a PAID invoice writes invoice.reopened, before {PAID, 1250, 0, 1250}, after {DRAFT}.
 *   T9:        a delete writes invoice.deleted before the delete; the row outlives the invoice and names it by number.
 *
 * Runs only under `npm run local:test:db`. Every tenant is a throwaway `qa-w1504v-<run>` slug approved by
 * `assertTestTenant`.
 */
import { randomUUID } from "crypto";
import { Logger } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { OrdersService } from "../orders/orders.service";
import { InvoicesService } from "./invoices.service";
import * as auditEvent from "../audit/audit-event";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

describeDb("W-1504 PR-2: invoice.voided audit rows (real Postgres)", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let orders: OrdersService;
  let invoices: InvoicesService;
  const tenantIds: string[] = [];
  let seq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    // Object.create bypasses Nest DI (the restore-source-gone-services.db.spec.ts pattern): prisma is the REAL connected
    // service, so each method runs its real transaction. Unknown collaborators answer any method with a no-op.
    const anyMethod = new Proxy(
      {},
      { get: (_t, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : jest.fn()) },
    );
    const quiet = new Proxy(
      {},
      {
        get: (_t, prop) =>
          prop === "then" || typeof prop === "symbol"
            ? undefined
            : jest.fn().mockResolvedValue(undefined),
      },
    );
    const creditNotes = new CreditNotesService(
      prisma,
      anyMethod as any,
      anyMethod as any,
      { syncInvoiceCommissionSafe: async () => undefined } as any,
      anyMethod as any,
    );
    invoices = Object.assign(Object.create(InvoicesService.prototype), {
      prisma,
      creditNotes,
      ledger: anyMethod,
      gateway: anyMethod,
      commissionEngine: anyMethod,
      sellingRestrictions: anyMethod, // the unvoid's line judgement: nothing restricted here
      logger: new Logger("w1504v-invoices"),
    });
    orders = Object.assign(Object.create(OrdersService.prototype), {
      prisma,
      creditNotes,
      invoicesService: invoices,
      gateway: anyMethod,
      authGuard: anyMethod,
      sellingRestrictions: anyMethod,
      notifications: quiet, // fire-and-forget `.catch(...)` callers need a promise back
      messaging: quiet,
      logger: new Logger("w1504v-orders"),
    });
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    const swallow = () => undefined;
    for (const tenantId of tenantIds) {
      const where = { where: { tenantId } };
      await prisma.stockMovement.deleteMany(where).catch(swallow);
      await prisma.invoicePayment.deleteMany(where).catch(swallow);
      await prisma.advancePayment.deleteMany(where).catch(swallow);
      await prisma.creditNoteApplyBlock.deleteMany(where).catch(swallow);
      await prisma.creditNote.deleteMany(where).catch(swallow);
      await prisma.invoiceItem.deleteMany(where).catch(swallow);
      await prisma.invoice.deleteMany(where).catch(swallow);
      await prisma.orderItem.deleteMany(where).catch(swallow);
      await prisma.order.deleteMany(where).catch(swallow);
      await prisma.product.deleteMany(where).catch(swallow);
      await prisma.customer.deleteMany(where).catch(swallow);
      await prisma.auditLog.deleteMany(where).catch(swallow);
      await prisma.user.deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
  });

  /** A PENDING order (one line) and its SENT invoice of `total`, no payments. */
  async function seed(label: string, total = 1250) {
    seq += 1;
    const slug = assertTestTenant(
      `qa-w1504v-${RUN}-${seq}-${label}`,
      "invoice-void-audit.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: `w1504v ${slug}` } });
    tenantIds.push(tenant.id);
    const tenantId = tenant.id;
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "TENANT_ADMIN", tenantId },
    });
    const customer = await prisma.customer.create({
      data: { userId: user.id, businessName: `c ${label}`, contactName: `c ${label}`, tenantId },
    });
    const product = await prisma.product.create({
      data: { tenantId, name: `P ${slug}`, unit: "each", pricePerUnit: total, currentStock: 10 },
    });
    const order = await prisma.order.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderNumber: `ORD-W1504V-${RUN}-${seq}`,
        subtotal: total,
        tax: 0,
        total,
        status: "PENDING",
      } as any,
    });
    await prisma.orderItem.create({
      data: {
        tenantId,
        orderId: order.id,
        productId: product.id,
        name: product.name,
        qty: 1,
        unitPrice: total,
        subtotal: total,
      } as any,
    });
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderId: order.id,
        invoiceNumber: `INV-W1504V-${RUN}-${seq}`,
        status: "SENT",
        subtotal: total,
        taxAmount: 0,
        total,
      },
    });
    const jwt = {
      sub: user.id,
      username: slug,
      role: "TENANT_ADMIN" as any,
      status: "ACTIVE" as any,
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    };
    return { tenantId, user, customer, order, invoice, jwt, seq };
  }
  type Seed = Awaited<ReturnType<typeof seed>>;

  /** An advance of `amount` applied in full to the invoice (balance 0 after the apply). */
  async function applyAdvance(s: Seed, amount: number) {
    const adv = await prisma.advancePayment.create({
      data: { tenantId: s.tenantId, customerId: s.customer.id, amount, balance: 0, method: "CASH" },
    });
    await prisma.invoicePayment.create({
      data: {
        tenantId: s.tenantId,
        invoiceId: s.invoice.id,
        amount,
        method: "ADVANCE",
        status: "PAID",
        advancePaymentId: adv.id,
        paymentNumber: `PAY-W1504V-A-${RUN}-${s.seq}`,
      } as any,
    });
    return adv;
  }

  /** A credit note of `amount` applied in full to the invoice. */
  async function applyCredit(s: Seed, amount: number) {
    const note = await prisma.creditNote.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customer.id,
        creditNoteNumber: `CN-W1504V-${RUN}-${s.seq}`,
        amount,
        amountUsed: amount,
        status: "APPLIED",
        appliedToInvoiceId: s.invoice.id,
      },
    });
    await prisma.invoicePayment.create({
      data: {
        tenantId: s.tenantId,
        invoiceId: s.invoice.id,
        amount,
        method: "CREDIT_NOTE",
        status: "PAID",
        creditNoteId: note.id,
        paymentNumber: `PAY-W1504V-C-${RUN}-${s.seq}`,
      } as any,
    });
    return note;
  }

  const rowsOf = (tenantId: string, entityId: string, action = "invoice.voided") =>
    prisma.auditLog.findMany({ where: { tenantId, entityId, action } });

  const voidAs = (s: Seed, body?: { reason?: string }) =>
    tenantCtx.run(s.tenantId, () => invoices.voidInvoice(s.invoice.id, s.jwt as any, body as any));

  it("T5: a void of a SENT 1250.00 invoice writes one v1 invoice.voided row (before figures, after VOID, no reason)", async () => {
    const s = await seed("t5");
    await voidAs(s);
    const rows = await rowsOf(s.tenantId, s.invoice.id);
    expect(rows).toHaveLength(1);
    const meta = rows[0].meta as any;
    expect(meta.v).toBe(1);
    expect(meta.before).toEqual({
      status: "SENT",
      total: 1250,
      balanceDue: 1250,
      confirmedPaid: 0,
    });
    expect(meta.after).toEqual({ status: "VOID" });
    expect(meta.reason).toBeNull();
    expect(meta.refs).toContainEqual({ type: "Order", id: s.order.id });
    expect(rows[0].userId).toBe(s.user.id);
    expect(rows[0].entityType).toBe("invoice");
  }, 120_000);

  it("T5r: the reason is stored trimmed", async () => {
    const s = await seed("t5r");
    await voidAs(s, { reason: "  Duplicate  " });
    const [row] = await rowsOf(s.tenantId, s.invoice.id);
    expect((row.meta as any).reason).toBe("Duplicate");
  }, 120_000);

  it("T6: cancelling an invoiced order writes one invoice.voided row per live invoice, the cancelling user as actor", async () => {
    const s = await seed("t6", 100);
    const adv = await applyAdvance(s, 40);
    await tenantCtx.run(s.tenantId, () =>
      orders.changeStatus(s.order.id, { status: "CANCELLED" } as any, s.jwt as any),
    );
    expect((await prisma.invoice.findUnique({ where: { id: s.invoice.id } }))!.status).toBe("VOID");
    const rows = await rowsOf(s.tenantId, s.invoice.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].userId).toBe(s.user.id);
    const meta = rows[0].meta as any;
    expect(meta.reason).toBeNull();
    expect(meta.refs).toEqual(
      expect.arrayContaining([
        { type: "Order", id: s.order.id },
        { type: "AdvancePayment", id: adv.id },
      ]),
    );
  }, 120_000);

  it("T7: before.confirmedPaid is 65 (40.00 advance + 25.00 credit, read BEFORE the release) and both applications are refs", async () => {
    const s = await seed("t7", 100);
    const adv = await applyAdvance(s, 40);
    const note = await applyCredit(s, 25);
    await tenantCtx.run(s.tenantId, () =>
      prisma.invoice.update({ where: { id: s.invoice.id }, data: { status: "PARTIAL" } }),
    );
    await voidAs(s);
    const [row] = await rowsOf(s.tenantId, s.invoice.id);
    const meta = row.meta as any;
    expect(meta.before).toEqual({
      status: "PARTIAL",
      total: 100,
      balanceDue: 35,
      confirmedPaid: 65,
    });
    expect(meta.refs).toEqual(
      expect.arrayContaining([
        { type: "Order", id: s.order.id },
        { type: "AdvancePayment", id: adv.id },
        { type: "CreditNote", id: note.id },
      ]),
    );
    // The release itself still ran: the advance is whole again and the applications are gone.
    expect(
      Number((await prisma.advancePayment.findUnique({ where: { id: adv.id } }))!.balance),
    ).toBe(40);
  }, 120_000);

  it("T7s: sourced notes are refs labelled with what the void did: an unused one voided, a part-used one capped", async () => {
    const s = await seed("t7s", 100);
    const mk = (n: string, used: number) =>
      prisma.creditNote.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customer.id,
          creditNoteNumber: `CN-W1504V-S${n}-${RUN}-${s.seq}`,
          amount: 30,
          amountUsed: used,
          status: "ISSUED",
          invoiceId: s.invoice.id,
        },
      });
    const unused = await mk("1", 0);
    const partUsed = await mk("2", 10);
    await voidAs(s);
    const [row] = await rowsOf(s.tenantId, s.invoice.id);
    expect((row.meta as any).refs).toEqual(
      expect.arrayContaining([
        { type: "CreditNote", id: unused.id, label: "voided" },
        { type: "CreditNote", id: partUsed.id, label: "capped" },
      ]),
    );
  }, 120_000);

  it("T6a: a throwing audit write rolls the void back: the invoice stays SENT, the advance is untouched, no row", async () => {
    const s = await seed("t6a", 100);
    const adv = await applyAdvance(s, 40);
    jest.spyOn(auditEvent, "writeAuditEvent").mockRejectedValue(new Error("audit down"));
    await expect(voidAs(s)).rejects.toThrow("audit down");
    expect((await prisma.invoice.findUnique({ where: { id: s.invoice.id } }))!.status).toBe("SENT");
    expect(
      Number((await prisma.advancePayment.findUnique({ where: { id: adv.id } }))!.balance),
    ).toBe(0);
    expect(await prisma.invoicePayment.count({ where: { invoiceId: s.invoice.id } })).toBe(1);
    expect(await rowsOf(s.tenantId, s.invoice.id)).toHaveLength(0);
  }, 120_000);

  const actorOf = (rows: Array<{ userId: string | null; meta: unknown }>, s: Seed) => {
    expect(rows).toHaveLength(1);
    expect(rows[0].userId).toBe(s.user.id);
    return rows[0].meta as any;
  };

  it("T-unvoid: an unvoid writes one invoice.unvoided row, before {VOID, 1250}, after {DRAFT, 1250}, the reason trimmed", async () => {
    const s = await seed("tunvoid");
    await voidAs(s);
    // The re-book is the ledger's (its own specs); this case reads the row only.
    jest.spyOn(invoices as any, "resyncInvoiceLedger").mockResolvedValue({ amendedPeriod: null });
    await tenantCtx.run(s.tenantId, () =>
      invoices.unvoidInvoice(s.invoice.id, s.jwt as any, { reason: "  Voided the wrong one  " }),
    );
    const meta = actorOf(await rowsOf(s.tenantId, s.invoice.id, "invoice.unvoided"), s);
    expect(meta.before).toEqual({ status: "VOID", total: 1250 });
    expect(meta.after).toEqual({ status: "DRAFT", total: 1250 });
    expect(meta.reason).toBe("Voided the wrong one");
    expect(meta.refs).toEqual([{ type: "Order", id: s.order.id }]);
  }, 120_000);

  it("T-revert: revert-to-draft writes one invoice.reverted-to-draft row with the snapshot before and DRAFT after", async () => {
    const s = await seed("trevert");
    await tenantCtx.run(s.tenantId, () =>
      invoices.revertInvoiceToDraft(s.invoice.id, s.jwt as any),
    );
    const meta = actorOf(await rowsOf(s.tenantId, s.invoice.id, "invoice.reverted-to-draft"), s);
    expect(meta.before).toEqual({
      status: "SENT",
      total: 1250,
      balanceDue: 1250,
      confirmedPaid: 0,
    });
    expect(meta.after).toEqual({ status: "DRAFT" });
    expect(meta.reason).toBeNull();
    expect(meta.refs).toEqual([{ type: "Order", id: s.order.id }]);
  }, 120_000);

  it("T-reopen: reopening a PAID invoice writes one invoice.reopened row, before {PAID, 1250, 0, 1250}", async () => {
    const s = await seed("treopen");
    await prisma.invoicePayment.create({
      data: {
        tenantId: s.tenantId,
        invoiceId: s.invoice.id,
        amount: 1250,
        method: "CASH",
        status: "PAID",
        paymentNumber: `PAY-W1504V-R-${RUN}-${s.seq}`,
      } as any,
    });
    await prisma.invoice.update({ where: { id: s.invoice.id }, data: { status: "PAID" } });
    await tenantCtx.run(s.tenantId, () => invoices.reopenInvoice(s.invoice.id, s.jwt as any));
    const meta = actorOf(await rowsOf(s.tenantId, s.invoice.id, "invoice.reopened"), s);
    expect(meta.before).toEqual({
      status: "PAID",
      total: 1250,
      balanceDue: 0,
      confirmedPaid: 1250,
    });
    expect(meta.after).toEqual({ status: "DRAFT" });
  }, 120_000);

  it("T9: a delete writes one invoice.deleted row before the delete; the row outlives the invoice and names it", async () => {
    const s = await seed("t9");
    // W-1504 PR-6: only a DRAFT is deleted (an issued invoice is 409 INVOICE_ISSUED_USE_VOID).
    await prisma.invoice.update({ where: { id: s.invoice.id }, data: { status: "DRAFT" } });
    await tenantCtx.run(s.tenantId, () => invoices.deleteInvoice(s.invoice.id, s.jwt as any));
    expect(await prisma.invoice.count({ where: { id: s.invoice.id } })).toBe(0);
    const meta = actorOf(await rowsOf(s.tenantId, s.invoice.id, "invoice.deleted"), s);
    expect(meta.before).toEqual({ status: "DRAFT", total: 1250 });
    expect(meta.after).toBeNull();
    expect(meta.refs).toEqual([
      { type: "Order", id: s.order.id },
      { type: "Invoice", id: s.invoice.id, label: s.invoice.invoiceNumber },
    ]);
  }, 120_000);
});
