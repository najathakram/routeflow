/**
 * W-1797 (real Postgres): invoice Void and Unvoid on a WRITTEN_OFF invoice. Master: the void succeeds (revenue
 * -100.00, 100.00 bad debt stays booked); an unvoid of a damaged VOID row with net write-off events restores a DRAFT
 * that still carries the bad debt.
 */
import { describeDb } from "../common/testing/db-spec";
import { buildWrittenOffWorld } from "../../test/written-off-db-harness";

describeDb("W-1797: invoice Void and Unvoid on a WRITTEN_OFF invoice", () => {
  let w: Awaited<ReturnType<typeof buildWrittenOffWorld>>;
  beforeAll(async () => {
    w = await buildWrittenOffWorld("invoice-void-written-off.db.spec.ts");
  });
  afterAll(async () => {
    await w?.cleanup();
  });
  const LOCKED = "INVOICE_WRITTEN_OFF_LOCKED";

  it("14. POST void on a WRITTEN_OFF invoice is refused before the wallet release", async () => {
    const s = await w.seed("t14");
    const { invoice } = await s.invoiceWithOrder(107, 7, "SENT");
    await s.writeOff(invoice.id);
    const r = await s.refusal(
      s.run(() => w.invoices.voidInvoice(invoice.id, s.jwt as any, {} as any)),
    );
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({
      code: LOCKED,
      door: "invoice-void",
      invoiceNumber: invoice.invoiceNumber,
    });
    expect((await w.prisma.invoice.findUnique({ where: { id: invoice.id } }))?.status).toBe(
      "WRITTEN_OFF",
    );
    expect(await s.events(invoice.id)).toBe(107);
  }, 60_000);

  it("14a. a part-paid WRITTEN_OFF invoice (30.00 CASH) gets the coded 409, not the refund-first 400", async () => {
    const s = await w.seed("t14a");
    const { invoice } = await s.invoiceWithOrder(107, 7, "SENT");
    await s.pay(invoice.id, 30, "CASH");
    await s.writeOff(invoice.id);
    const r = await s.refusal(
      s.run(() => w.invoices.voidInvoice(invoice.id, s.jwt as any, {} as any)),
    );
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: LOCKED, door: "invoice-void" });
    expect(await s.events(invoice.id)).toBe(77);
  }, 60_000);

  it("14b. a write-off that lands after the early read is caught by the claim, not 'already voided'", async () => {
    const s = await w.seed("t14b");
    const { invoice, order } = await s.invoiceWithOrder(107, 7, "SENT");
    // Drive the void core with the early read answering SENT while the row is WRITTEN_OFF at the claim.
    await s.writeOff(invoice.id);
    const real = w.prisma.tenantTransaction.bind(w.prisma);
    const r = await s.refusal(
      s.run(() =>
        real(async (tx: any) => {
          // the early read sees SENT; every other call (the claim, the re-read) goes to the real client
          let first = true;
          const guarded = new Proxy(tx, {
            get: (t, p) =>
              p !== "invoice"
                ? t[p]
                : new Proxy(t.invoice, {
                    get: (iv, m) =>
                      m === "findUnique"
                        ? (...a: unknown[]) =>
                            first
                              ? ((first = false),
                                Promise.resolve({
                                  status: "SENT",
                                  invoiceNumber: invoice.invoiceNumber,
                                }))
                              : iv.findUnique(...a)
                        : iv[m].bind(iv),
                  }),
          });
          return w.invoices.voidInvoiceInTx(guarded, invoice.id, order.id, {
            actor: { userId: s.user.id } as any,
            door: "invoice-void",
          });
        }),
      ),
    );
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: LOCKED, door: "invoice-void" });
  }, 60_000);

  it("15. unvoid refuses a VOID invoice with net non-zero write-off events (status stays VOID)", async () => {
    const s = await w.seed("t15");
    const { invoice } = await s.invoiceWithOrder(100, 0, "SENT");
    await s.writeOff(invoice.id);
    await w.prisma.invoice.update({ where: { id: invoice.id }, data: { status: "VOID" } });
    const r = await s.refusal(s.run(() => w.invoices.unvoidInvoice(invoice.id, s.jwt as any)));
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({
      code: LOCKED,
      door: "unvoid",
      invoiceNumber: invoice.invoiceNumber,
    });
    expect((await w.prisma.invoice.findUnique({ where: { id: invoice.id } }))?.status).toBe("VOID");
  }, 60_000);
});
