/**
 * W-1899 PR W1899-2 (B306 slice 2, panel decision 2026-12-10): the stop's run-advance reversal (`reverseRunAdvancesInTx`,
 * called by the void's stop rule and by `reopenStop`) looks up UNLINKED advances only. An advance the door collection
 * linked to its first row follows its own rows (the staff void opener's undo, the bounce); an advance written before the
 * link existed, or by a zero-row completion, keeps the stop rule (L-436: old rows read the old way).
 *
 * Prisma drops an `undefined` key from a `where`, so the field must be the literal `null`.
 */
jest.mock("../vendor-bills/vendor-bills.service", () => ({ VendorBillsService: jest.fn() }));

import { InvoicesService } from "./invoices.service";

const reverse = (tx: any, args: { runId: string | null; stopId: string; reason: string }) =>
  (InvoicesService.prototype as any).reverseRunAdvancesInTx.call({}, tx, args);

describe("W-1899 W1899-2: reverseRunAdvancesInTx looks up unlinked advances only", () => {
  it("the lookup is the exact run/stop reference AND sourcePaymentId: null (a literal null, never undefined)", async () => {
    const tx = { advancePayment: { findMany: jest.fn().mockResolvedValue([]) } };
    const n = await reverse(tx, { runId: "run-1", stopId: "stop-1", reason: "x" });
    expect(n).toBe(0);
    expect(tx.advancePayment.findMany).toHaveBeenCalledTimes(1);
    const where = tx.advancePayment.findMany.mock.calls[0][0].where;
    expect(where).toEqual({ reference: "RUN:run-1:STOP:stop-1", sourcePaymentId: null });
    expect(Object.prototype.hasOwnProperty.call(where, "sourcePaymentId")).toBe(true);
    expect(where.sourcePaymentId).toBeNull();
  });

  it("a null run id still builds no lookup", async () => {
    const tx = { advancePayment: { findMany: jest.fn() } };
    expect(await reverse(tx, { runId: null, stopId: "s", reason: "x" })).toBe(0);
    expect(tx.advancePayment.findMany).not.toHaveBeenCalled();
  });
});
