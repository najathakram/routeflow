import { onlineAdvanceIds, onlinePaymentGroups } from "./online-payment-kind";

/**
 * W-2128: "online" is one fact, a SETTLED request of kind CARD produced the money. Never `recordedVia`
 * (a staff-approved buyer CASH row carries BUYER_ONLINE), never notes or reference prefixes (L-125).
 * The fake db applies the where clause the helper sends, so the filter itself is under test.
 */
type Req = {
  kind: string;
  status: string;
  paymentGroupId: string | null;
  providerPaymentId: string | null;
  customerId: string;
};
type PayRow = { id: string; paymentGroupId: string | null };

const requests: Req[] = [
  {
    kind: "CARD",
    status: "SETTLED",
    paymentGroupId: "g-card",
    providerPaymentId: "pi_1",
    customerId: "c1",
  },
  {
    kind: "CASH",
    status: "SETTLED",
    paymentGroupId: "g-cash",
    providerPaymentId: null,
    customerId: "c1",
  },
  {
    kind: "CARD",
    status: "SETTLING",
    paymentGroupId: "g-open",
    providerPaymentId: "pi_2",
    customerId: "c1",
  },
  {
    kind: "CARD",
    status: "SETTLED",
    paymentGroupId: null,
    providerPaymentId: "pi_excess",
    customerId: "c1",
  },
];
const payments: PayRow[] = [
  { id: "pay-card", paymentGroupId: "g-card" },
  { id: "pay-cash", paymentGroupId: "g-cash" },
];

const inList = (v: string | null, w?: { in: string[] }) => !w || (v !== null && w.in.includes(v));
const fakeDb = () => ({
  buyerPaymentRequest: {
    findMany: jest.fn(async ({ where }: any) =>
      requests.filter(
        (r) =>
          r.kind === where.kind &&
          r.status === where.status &&
          inList(r.paymentGroupId, where.paymentGroupId) &&
          inList(r.providerPaymentId, where.providerPaymentId) &&
          inList(r.customerId, where.customerId),
      ),
    ),
  },
  invoicePayment: {
    findMany: jest.fn(async ({ where }: any) => payments.filter((p) => where.id.in.includes(p.id))),
  },
});

describe("W-2128 online payment kind", () => {
  it("a payment group settled by a CARD request is online; a staff-approved buyer CASH row with recordedVia BUYER_ONLINE is not", async () => {
    const db = fakeDb();
    const online = await onlinePaymentGroups(db, ["g-card", "g-cash", "g-open", null]);
    expect([...online]).toEqual(["g-card"]);
  });

  it("asks nothing when no row has a group (first run, empty input)", async () => {
    const db = fakeDb();
    expect((await onlinePaymentGroups(db, [null, undefined])).size).toBe(0);
    expect((await onlineAdvanceIds(db, [])).size).toBe(0);
    expect(db.buyerPaymentRequest.findMany).not.toHaveBeenCalled();
  });

  it("an advance from a card settle's excess is online by its source payment, or by providerPaymentId equal to its reference when it has no source payment", async () => {
    const db = fakeDb();
    const online = await onlineAdvanceIds(db, [
      { id: "adv-sourced", customerId: "c1", sourcePaymentId: "pay-card", reference: "pi_1" },
      { id: "adv-excess-only", customerId: "c1", sourcePaymentId: null, reference: "pi_excess" },
      { id: "adv-staff-same-ref", customerId: "c1", sourcePaymentId: null, reference: "pi_2" }, // request still SETTLING: no settled card
      { id: "adv-staff-cash", customerId: "c1", sourcePaymentId: "pay-cash", reference: null },
      {
        id: "adv-staff-typed",
        customerId: "c1",
        sourcePaymentId: null,
        reference: "pi_typed_by_staff",
      },
    ]);
    expect([...online].sort()).toEqual(["adv-excess-only", "adv-sourced"]);
  });

  it("another customer's PaymentIntent id typed as a reference reads false", async () => {
    const db = fakeDb();
    const online = await onlineAdvanceIds(db, [
      { id: "adv-other", customerId: "c2", sourcePaymentId: null, reference: "pi_excess" },
      { id: "adv-own", customerId: "c1", sourcePaymentId: null, reference: "pi_excess" },
    ]);
    expect([...online]).toEqual(["adv-own"]);
  });
});
