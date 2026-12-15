/**
 * W-1899: the staff void opener (`runStaffVoid`) reads the receipt's kept-credit set before and inside its transaction.
 * The mocked-client unit specs drive the void on rows without relations, so they switch the set off (a plan of the clicked
 * row alone, no kept credit); kept-credit-undo.db.spec.ts, invoice-payments.patch-void.db.spec.ts and
 * invoice-payments.kept-credit-edit.db.spec.ts pin the set, its locks and its writes on a real database.
 * Call from a `beforeEach`; the caller's `jest.restoreAllMocks()` (or the test file's end) undoes it.
 */
import * as keptCredit from "../kept-credit-undo";
import { counterPay } from "../counter-payment-guard";

export function keptCreditOff(): void {
  let invoiceOfCall = "inv-1";
  jest.spyOn(keptCredit, "customerOfPayment").mockImplementation(async (_db, invoiceId) => {
    invoiceOfCall = invoiceId;
    return "c1";
  });
  jest.spyOn(keptCredit, "withKeptCreditLock").mockImplementation(async (_customerId, fn) => fn());
  jest
    .spyOn(keptCredit, "planKeptCredit")
    .mockImplementation(async (prisma: any, paymentId, by) => {
      const invoiceId = invoiceOfCall; // the invoice the opener just resolved the customer of (no extra row read)
      return {
        set: {
          clickedId: paymentId,
          customerId: "c1",
          advanceIds: [],
          useIds: [],
          refundIds: [],
          invoiceIds: [invoiceId],
        },
        scopes: new Map([[invoiceId, await counterPay.voidScope(prisma, invoiceId, by)]]),
      };
    });
  jest.spyOn(keptCredit, "lockKeptCreditInTx").mockImplementation(async (tx: any, plan) => {
    for (const s of keptCredit.distinctScopes(plan)) await counterPay.lock(tx, s);
    await tx.$executeRaw`SELECT id FROM "Invoice" WHERE id = ${plan.set.invoiceIds[0]} FOR UPDATE`;
  });
  jest.spyOn(keptCredit, "readKeptCreditFacts").mockResolvedValue(null as any);
  jest.spyOn(keptCredit, "keptCreditImpact").mockReturnValue({ reasonRequired: false } as any);
}
