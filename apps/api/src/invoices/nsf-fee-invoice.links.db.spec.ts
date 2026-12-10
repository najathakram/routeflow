/**
 * W-1903 (L-406 pin, real Postgres): the bounce-fee invoice and its payment tell one story. One row per writer that could
 * make the two-way link (`Invoice.feeForPaymentId`, `InvoicePayment.nsfFeeInvoiceId`) false: delete (refused), void, unvoid
 * and revert to draft (allowed, link untouched), and an edit of the bounced payment (refused, a bounced check is final).
 * The fixture is written straight to the tables, so it does not depend on the bounce writer; the bounce itself is
 * proven in invoice-payments.written-off.db.spec.ts. Customer move, duplicate and merge are pinned by their own specs
 * (nsf-fee-invoice.spec.ts reads the move rule; duplicate drops the link, see its create payload).
 *
 * Runs only under the DB lane; every tenant is a throwaway `qa-w1797-*` slug (assertTestTenant).
 */
import { Logger } from "@nestjs/common";
import { describeDb } from "../common/testing/db-spec";
import { CustomersService } from "../customers/customers.service";
import { buildWrittenOffWorld } from "../../test/written-off-db-harness";

describeDb("W-1903: the bounce fee invoice's two-way link survives every writer", () => {
  let w: Awaited<ReturnType<typeof buildWrittenOffWorld>>;
  beforeAll(async () => {
    w = await buildWrittenOffWorld("nsf-fee-invoice.links.db.spec.ts");
  });
  afterAll(async () => {
    await w?.cleanup();
  });

  /** A bounced 40.00 check on a SENT 100.00 invoice, and the SENT 25.00 fee invoice that bills its fee. */
  async function linked(label: string) {
    const s = await w.seed(label);
    const { invoice } = await s.invoiceWithOrder(100, 0, "SENT");
    const check = await s.pay(invoice.id, 40, "CHECK", {
      status: "VOID",
      checkStatus: "BOUNCED",
      bouncedAt: new Date(),
      nsfFeeAmount: 25,
    });
    const fee = await w.prisma.invoice.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customer.id,
        invoiceNumber: `INV-W1903-${s.tenantId.slice(0, 8)}`,
        status: "SENT",
        sentAt: new Date(),
        subtotal: 25,
        taxAmount: 0,
        total: 25,
        feeForPaymentId: check.id,
        items: {
          create: [
            {
              tenantId: s.tenantId,
              description: "Returned check fee",
              qty: 1,
              unitPrice: 25,
              subtotal: 25,
              systemKind: "NSF_FEE" as never,
            },
          ],
        },
      },
    });
    await w.prisma.invoicePayment.update({
      where: { id: check.id },
      data: { nsfFeeInvoiceId: fee.id },
    });
    /** Both halves of the link, read fresh. */
    const link = async () => ({
      feeForPaymentId: (await w.prisma.invoice.findUnique({ where: { id: fee.id } }))
        ?.feeForPaymentId,
      nsfFeeInvoiceId: (await w.prisma.invoicePayment.findUnique({ where: { id: check.id } }))
        ?.nsfFeeInvoiceId,
    });
    return { s, invoice, check, fee, link };
  }
  const INTACT = (f: Awaited<ReturnType<typeof linked>>) => ({
    feeForPaymentId: f.check.id,
    nsfFeeInvoiceId: f.fee.id,
  });

  it("delete: refused with 409 NSF_FEE_INVOICE_LINKED, the invoice and both link halves stay", async () => {
    const f = await linked("del");
    const r = await f.s.refusal(f.s.run(() => w.invoices.deleteInvoice(f.fee.id, f.s.jwt)));
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: "NSF_FEE_INVOICE_LINKED" });
    expect(String(r.body?.message)).toContain("Void it instead");
    expect(await w.prisma.invoice.count({ where: { id: f.fee.id } })).toBe(1);
    expect(await f.link()).toEqual(INTACT(f));
  }, 60_000);

  it("void, unvoid and revert to draft leave the link as it is", async () => {
    const f = await linked("void");
    await f.s.run(() => w.invoices.voidInvoice(f.fee.id, f.s.jwt as any));
    expect((await w.prisma.invoice.findUnique({ where: { id: f.fee.id } }))?.status).toBe("VOID");
    expect(await f.link()).toEqual(INTACT(f));
    await f.s.run(() => w.invoices.unvoidInvoice(f.fee.id, f.s.jwt));
    expect((await w.prisma.invoice.findUnique({ where: { id: f.fee.id } }))?.status).toBe("DRAFT");
    expect(await f.link()).toEqual(INTACT(f));
    const g = await linked("revert");
    await g.s.run(() => w.invoices.revertInvoiceToDraft(g.fee.id, g.s.jwt));
    expect((await w.prisma.invoice.findUnique({ where: { id: g.fee.id } }))?.status).toBe("DRAFT");
    expect(await g.link()).toEqual(INTACT(g));
  }, 90_000);

  it("guard: a duplicate of the fee invoice carries no feeForPaymentId, its line stays NSF_FEE at tax 0, the link stays", async () => {
    const f = await linked("dup");
    const copy: any = await f.s.run(() => w.invoices.duplicate(f.fee.id, f.s.jwt as any));
    const stored = await w.prisma.invoice.findUnique({
      where: { id: copy.id },
      include: { items: true },
    });
    expect(stored?.feeForPaymentId).toBeNull();
    expect(stored?.items.map((i) => [i.systemKind, Number(i.taxRate)])).toEqual([["NSF_FEE", 0]]);
    expect(await f.link()).toEqual(INTACT(f));
  }, 60_000);

  it("guard: a customer merge moves the fee invoice with the rest: both invoices on the primary, the link intact", async () => {
    const f = await linked("merge");
    const primary = await f.s.newCustomer("merge-primary");
    const customers: CustomersService = Object.assign(Object.create(CustomersService.prototype), {
      prisma: w.prisma,
      logger: new Logger("w1903-links-customers"),
    });
    await f.s.run(() => customers.mergeCustomers(primary.id, f.s.customer.id));
    const rows = await w.prisma.invoice.findMany({
      where: { id: { in: [f.invoice.id, f.fee.id] } },
      select: { customerId: true },
    });
    expect(rows.map((r) => r.customerId)).toEqual([primary.id, primary.id]);
    expect(await f.link()).toEqual(INTACT(f));
  }, 90_000);

  it("guard: an edit of the bounced payment is 409 PAYMENT_VOID_LOCKED (a bounced check is voided and stays final)", async () => {
    const f = await linked("edit");
    const r = await f.s.refusal(
      f.s.run(() =>
        w.invoices.updatePayment(
          f.invoice.id,
          f.check.id,
          { amount: 50, method: "CHECK" } as any,
          {
            user: f.s.jwt,
          } as any,
        ),
      ),
    );
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: "PAYMENT_VOID_LOCKED" });
    expect(await f.link()).toEqual(INTACT(f));
  }, 60_000);
});
