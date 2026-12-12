/**
 * W-1503 K3 (real Postgres): no InvoicePayment row disappears without a history row. A credit note un-applied (both
 * restore helpers), an advance use removed on an invoice revert, and a row shrunk by a restore each leave one audit row
 * in the same transaction; a rollback after the release keeps the row and writes no audit row. The order-delete and
 * import paths are pinned in their own specs (order-delete-payment-race, import-payments-tx).
 */
import { describeDb } from "../common/testing/db-spec";
import { buildWrittenOffWorld } from "../../test/written-off-db-harness";
import { runWithImpersonation } from "../tenant/impersonation-context";

describeDb("W-1503 K3: payment rows leave a history row", () => {
  let w: Awaited<ReturnType<typeof buildWrittenOffWorld>>;
  beforeAll(async () => {
    w = await buildWrittenOffWorld("payment-release-audit.db.spec.ts");
  });
  afterAll(async () => {
    await w?.cleanup();
  });

  async function fixture(label: string, kind: "CREDIT_NOTE" | "ADVANCE") {
    const s = await w.seed(label);
    const { invoice } = await s.invoiceWithOrder(107, 7, "PARTIAL");
    let extra: Record<string, unknown>;
    let sourceId: string;
    if (kind === "CREDIT_NOTE") {
      const note = await w.prisma.creditNote.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customer.id,
          creditNoteNumber: `CN-K3-${label}-${Date.now()}`,
          amount: 30,
          amountUsed: 30,
          status: "APPLIED",
        },
      });
      sourceId = note.id;
      extra = { creditNoteId: note.id };
    } else {
      const adv = await w.prisma.advancePayment.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customer.id,
          amount: 30,
          balance: 0,
          method: "CASH",
        },
      });
      sourceId = adv.id;
      extra = { advancePaymentId: adv.id };
    }
    const pay = await s.pay(invoice.id, 30, kind, extra);
    const asUser = <T>(fn: () => Promise<T>) =>
      runWithImpersonation(null, () => s.run(fn), s.user.id, "OPERATOR");
    const rows = (action: string) =>
      w.prisma.auditLog.findMany({ where: { tenantId: s.tenantId, action, entityId: pay.id } });
    return { s, invoice, pay, sourceId, asUser, rows };
  }

  const tz = "UTC";
  const meta = (r: any) => JSON.stringify(r.meta);

  it("a credit note un-applied (restore helper 1) writes payment.released with what the row held and the actor", async () => {
    const f = await fixture("cn", "CREDIT_NOTE");
    await f.asUser(() => w.creditNotes.unapplyFromInvoice(f.sourceId, f.invoice.id, f.s.user.id));
    expect(await w.prisma.invoicePayment.count({ where: { id: f.pay.id } })).toBe(0);
    const [row, ...rest] = await f.rows("payment.released");
    expect(rest).toEqual([]);
    expect(row.userId).toBe(f.s.user.id);
    expect(meta(row)).toMatch(/"amount":30/);
    expect(meta(row)).toContain("CREDIT_NOTE");
    expect(meta(row)).toContain('"status":"PAID"');
    expect(meta(row)).toContain(f.invoice.id);
  }, 60_000);

  it("the advance restore (helper 2) writes payment.released; a shrink writes payment.edited with before and after and keeps the row", async () => {
    const f = await fixture("adv", "ADVANCE");
    const g = await fixture("shrink", "CREDIT_NOTE");
    await f.asUser(() =>
      w.prisma.tenantTransaction((tx: any) =>
        (w.creditNotes as any).restoreAdvanceFromPaymentInTx(
          tx,
          tz,
          f.pay,
          f.s.tenantId,
          undefined,
          "order-edit",
        ),
      ),
    );
    expect(await w.prisma.invoicePayment.count({ where: { id: f.pay.id } })).toBe(0);
    expect(await f.rows("payment.released")).toHaveLength(1);

    await g.asUser(() =>
      w.prisma.tenantTransaction((tx: any) =>
        (w.creditNotes as any).restoreCreditFromPaymentInTx(tx, tz, g.pay, "enclosing", 10, {
          door: "order-edit",
        }),
      ),
    );
    const kept = await w.prisma.invoicePayment.findUniqueOrThrow({ where: { id: g.pay.id } });
    expect(Number(kept.amount)).toBe(20);
    expect(await g.rows("payment.released")).toHaveLength(0);
    const [edit, ...rest] = await g.rows("payment.edited");
    expect(rest).toEqual([]);
    expect(edit.userId).toBe(g.s.user.id);
    expect(meta(edit)).toMatch(/"before":\{"amount":30\}/);
    expect(meta(edit)).toMatch(/"after":\{"amount":20\}/);
  }, 60_000);

  it("an invoice revert removing an advance use writes payment.released", async () => {
    const f = await fixture("revert", "ADVANCE");
    await f.asUser(() =>
      w.prisma.tenantTransaction((tx: any) =>
        w.invoices.releaseWalletPaymentsInTx(tx, f.invoice.id),
      ),
    );
    expect(await w.prisma.invoicePayment.count({ where: { id: f.pay.id } })).toBe(0);
    const [row] = await f.rows("payment.released");
    expect(row.userId).toBe(f.s.user.id);
    expect(meta(row)).toMatch(/"amount":30/);
  }, 60_000);

  it("a rollback after the release keeps the row and writes no audit row", async () => {
    const f = await fixture("rollback", "CREDIT_NOTE");
    const seen: { rows?: number; audits?: number } = {};
    await expect(
      f.asUser(() =>
        w.prisma.tenantTransaction(async (tx: any) => {
          await (w.creditNotes as any).restoreCreditFromPaymentInTx(
            tx,
            tz,
            f.pay,
            "enclosing",
            undefined,
            { door: "order-edit" },
          );
          // Inside the transaction the release did happen: the row is gone and its history row is there.
          seen.rows = await tx.invoicePayment.count({ where: { id: f.pay.id } });
          seen.audits = await tx.auditLog.count({
            where: { action: "payment.released", entityId: f.pay.id },
          });
          throw new Error("force rollback");
        }),
      ),
    ).rejects.toThrow("force rollback");
    expect(seen).toEqual({ rows: 0, audits: 1 });
    expect(await w.prisma.invoicePayment.count({ where: { id: f.pay.id } })).toBe(1);
    expect(await f.rows("payment.released")).toHaveLength(0);
  }, 60_000);
});
