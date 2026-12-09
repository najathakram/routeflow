/**
 * W-1473 PR-A (seat B advisory A1): the single-customer loader and the two batch loaders read the SAME fake data (a
 * return-backed note, an adjustment note, a spendable prepaid advance, a PAID-sourced overpayment, a bounced-check
 * advance and a use skipped on a WRITTEN_OFF invoice) and agree on notes, advances and total. The single loader also
 * splits the note and reports the frozen figure; the batch ones must not disagree on what is spendable.
 */
import {
  loadAvailableCredit,
  loadAvailableCreditByCustomer,
  loadCreditHeldByCustomer,
} from "./available-credit";

const NOW = new Date("2026-11-30T12:00:00.000Z");
const C = "cust-1";
const OTHER = "cust-2";
const D = new Date("2026-11-20T00:00:00.000Z");

const notes = [
  {
    id: "cn-ret",
    customerId: C,
    amount: 40,
    amountUsed: 0,
    status: "ISSUED",
    expiresAt: null,
    createdAt: D,
  },
  {
    id: "cn-adj",
    customerId: C,
    amount: 25.5,
    amountUsed: 0.5,
    status: "ISSUED",
    expiresAt: null,
    createdAt: D,
  },
  {
    id: "cn-o",
    customerId: OTHER,
    amount: 9,
    amountUsed: 0,
    status: "ISSUED",
    expiresAt: null,
    createdAt: D,
  },
];
const adv = (id: string, over: Record<string, unknown>) => ({
  id,
  customerId: C,
  amount: 0,
  balance: 0,
  reference: null,
  sourcePaymentId: null,
  receivedAt: D,
  ...over,
});
const advances = [
  adv("a-prepaid", { amount: 30, balance: 30 }),
  adv("a-over", { amount: 100, balance: 100, sourcePaymentId: "p-paid" }),
  adv("a-bounced", {
    amount: 300,
    balance: 0,
    reference: "CHK 1:REVERSED",
    sourcePaymentId: "p-bounced",
  }),
];
const PAYMENTS = [
  { id: "p-paid", status: "PAID", checkStatus: "CLEARED", paymentGroupId: null },
  { id: "p-bounced", status: "VOID", checkStatus: "BOUNCED", paymentGroupId: null },
];
const uses = [{ advancePaymentId: "a-bounced", amount: 50, status: "PAID", method: "ADVANCE" }];

const matches = (w: any, row: any) =>
  (w?.customerId === undefined ||
    (typeof w.customerId === "object"
      ? w.customerId.in.includes(row.customerId)
      : w.customerId === row.customerId)) &&
  (w?.status?.not === undefined || row.status !== w.status.not) &&
  (w?.balance?.gt === undefined || row.balance > w.balance.gt) &&
  (!w?.reference?.endsWith || (row.reference ?? "").endsWith(w.reference.endsWith)) &&
  (!w?.sourcePaymentId || row.sourcePaymentId !== null);
const distinct = (rows: any[], d?: string[]) =>
  d?.includes("customerId")
    ? rows.filter((r, i) => rows.findIndex((x) => x.customerId === r.customerId) === i)
    : rows;

const db: any = {
  creditNote: {
    findMany: async (a: any) =>
      distinct(
        notes.filter((n) => matches(a.where, n)),
        a.distinct,
      ),
  },
  advancePayment: {
    findMany: async (a: any) =>
      distinct(
        advances.filter((x) => matches(a.where, x)),
        a.distinct,
      ),
  },
  return: { findMany: async () => [{ creditNoteId: "cn-ret" }] },
  invoicePayment: {
    findMany: async (a: any) => {
      const w = a.where ?? {};
      if (w.id?.in) return PAYMENTS.filter((p) => w.id.in.includes(p.id));
      if (w.advancePaymentId?.in)
        return uses.filter((u) => w.advancePaymentId.in.includes(u.advancePaymentId));
      return [];
    },
    findFirst: async (a: any) => PAYMENTS.find((p) => p.id === a?.where?.id) ?? null,
  },
};

describe("single and batch credit loaders agree on the same data", () => {
  it("notes, advances and total match for the customer, in both batch loaders", async () => {
    const one = await loadAvailableCredit(db, C, NOW);
    const batch = (await loadAvailableCreditByCustomer(db, [C, OTHER], NOW)).get(C)!;
    const held = (await loadCreditHeldByCustomer(db, NOW)).get(C)!;
    const want = { notes: 65, advances: 130, total: 195 };
    expect({ notes: one.notes, advances: one.advances, total: one.total }).toEqual(want);
    expect(batch).toEqual(want);
    expect(held).toEqual(want);
    // the single loader's own split and freeze still add up around the same total
    expect([one.noteReturnCredit, one.noteOtherAdjustments]).toEqual([40, 25]);
    expect(one.frozenByBouncedCheck).toBe(250);
    expect(one.total).toBe(
      one.noteReturnCredit +
        one.noteOtherAdjustments +
        one.advancesFromOverpayment +
        one.advancesPrepaid,
    );
  });
});
