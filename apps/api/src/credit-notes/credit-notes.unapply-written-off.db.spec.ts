/**
 * W-1797 (real Postgres): the credit-note doors on a WRITTEN_OFF invoice. Fixture: a 107.00 invoice (7.00 tax), a
 * 30.00 credit applied, 77.00 written off. Master: Remove credit succeeds, 30.00 is spendable again and the invoice
 * balance reads 107.00 against 77.00 of events. Each door now answers the coded 409 and nothing moves.
 */
import { ConflictException } from "@nestjs/common";
import { describeDb } from "../common/testing/db-spec";
import { buildWrittenOffWorld } from "../../test/written-off-db-harness";
import { CreditNoteReissueService } from "./credit-note-reissue.service";
import { IdempotencyService } from "../common/idempotency.service";

describeDb("W-1797: credit-note doors on a WRITTEN_OFF invoice", () => {
  let w: Awaited<ReturnType<typeof buildWrittenOffWorld>>;
  beforeAll(async () => {
    w = await buildWrittenOffWorld("credit-notes.unapply-written-off.db.spec.ts");
  });
  afterAll(async () => {
    await w?.cleanup();
  });
  const LOCKED = "INVOICE_WRITTEN_OFF_LOCKED";

  async function fixture(label: string) {
    const s = await w.seed(label);
    const { invoice } = await s.invoiceWithOrder(107, 7, "PARTIAL");
    const note = await w.prisma.creditNote.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customer.id,
        creditNoteNumber: `CN-W1797-${label}-${Date.now()}`,
        amount: 30,
        amountUsed: 30,
        status: "APPLIED",
      },
    });
    await s.pay(invoice.id, 30, "CREDIT_NOTE", { creditNoteId: note.id });
    await s.writeOff(invoice.id);
    const state = async () => {
      const n = await w.prisma.creditNote.findUnique({ where: { id: note.id } });
      const inv = await w.prisma.invoice.findUnique({
        where: { id: invoice.id },
        include: { payments: true },
      });
      const paid = inv!.payments
        .filter((p) => p.status === "PAID")
        .reduce((a, p) => a + Number(p.amount), 0);
      return {
        amountUsed: Number(n!.amountUsed),
        available: Number(n!.amount) - Number(n!.amountUsed),
        events: await s.events(invoice.id),
        balance: Math.round((Number(inv!.total) - paid) * 100) / 100,
        creditRows: inv!.payments.filter((p) => p.method === "CREDIT_NOTE").length,
        invoiceStatus: inv!.status,
      };
    };
    return { s, invoice, note, state };
  }
  const settled = { amountUsed: 30, available: 0, events: 77, balance: 77, creditRows: 1 };

  it("6. Remove credit on a WRITTEN_OFF invoice is refused (30.00 stays used, nothing spendable)", async () => {
    const f = await fixture("t6");
    const r = await f.s.refusal(
      f.s.run(() => w.creditNotes.unapplyFromInvoice(f.note.id, f.invoice.id, f.s.user.id)),
    );
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({
      code: LOCKED,
      door: "remove-credit",
      invoiceNumber: f.invoice.invoiceNumber,
    });
    expect(await f.state()).toMatchObject({ ...settled, invoiceStatus: "WRITTEN_OFF" });
  }, 60_000);

  it("7. the void preview names the refusal and the void is a 409 (credit-note-void)", async () => {
    const f = await fixture("t7");
    const preview: any = await f.s.run(() => w.creditNotes.voidPreview(f.note.id));
    expect(preview.refusalCode).toBe(LOCKED);
    const r = await f.s.refusal(
      f.s.run(() => w.creditNotes.voidWithReversal(f.note.id, f.s.user.id)),
    );
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({
      code: LOCKED,
      door: "credit-note-void",
      invoiceNumber: f.invoice.invoiceNumber,
    });
    expect(await f.state()).toMatchObject(settled);
  }, 60_000);

  it("7b. a reissue of a note that paid a WRITTEN_OFF invoice is a 409 with the same code, door and number", async () => {
    const f = await fixture("t7b");
    const reissue = new CreditNoteReissueService(
      w.prisma,
      w.creditNotes,
      {} as any,
      new IdempotencyService(),
      { emitCreditNoteCreated: jest.fn(), emitCreditNoteVoided: jest.fn() } as any,
    );
    const e: any = await f.s
      .run(() => reissue.reissue(f.note.id, { amount: 20 }, `k-${f.note.id}`, f.s.user.id))
      .catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ConflictException);
    expect(e.getResponse()).toMatchObject({
      code: LOCKED,
      door: "credit-note-void",
      invoiceNumber: f.invoice.invoiceNumber,
    });
    expect(await f.state()).toMatchObject(settled);
  }, 60_000);

  it("16. cancelling a return whose credit paid a WRITTEN_OFF invoice is refused (return-cancel)", async () => {
    const f = await fixture("t16");
    const r = await f.s.refusal(
      f.s.run(() =>
        w.prisma.tenantTransaction((tx: any) => w.creditNotes.cancelStandaloneInTx(tx, f.note.id)),
      ),
    );
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: LOCKED, door: "return-cancel" });
    expect(await f.state()).toMatchObject(settled);
  }, 60_000);
});
