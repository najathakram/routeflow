import type { PaidPayout } from "../refunds/refund-reader";
import { buildRefundHistory } from "./refund-history";

const customer = { id: "c1", businessName: "acme deli" };
const note = (amount: number) => ({
  id: "n1",
  creditNoteNumber: "CM-1",
  amount,
  createdAt: new Date("2026-12-01T10:00:00Z"),
  customer,
});
const payout = (
  amount: number,
  sourceKind: PaidPayout["sourceKind"] = "CREDIT_NOTE",
): PaidPayout => ({
  id: "r1",
  sourceKind,
  tender: "CHECK",
  amount,
  reference: "1042",
  refundedAt: new Date("2026-12-10T10:00:00Z"),
  registerKey: null,
  creditNoteId: sourceKind === "CREDIT_NOTE" ? "n1" : null,
  customer,
});

describe("SA-1552 R1: refund history lists credit payouts", () => {
  it("a 40.00 payout of a 50.00 note with 10.00 applied lists one 40.00 payout row on refundedAt and no 50.00 note row", () => {
    const p = payout(40);
    const r = buildRefundHistory([], [note(50)], [p], [p]);
    expect(r.data.find((x) => x.amount === 50)).toBeUndefined();
    const rows = r.data.filter((x) => x.type === "CREDIT_PAYOUT");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ amount: 40, date: p.refundedAt, method: "CHECK" });
    // the 10.00 that was applied stays listed, so the total is 50.00 once, never 90.00
    expect(r.refundTotal).toBe(50);
  });

  it("a note paid out in full lists only its payout row", () => {
    const p = payout(50);
    const r = buildRefundHistory([], [note(50)], [p], [p]);
    expect(r.data.map((x) => x.type)).toEqual(["CREDIT_PAYOUT"]);
    expect(r.refundTotal).toBe(50);
  });

  it("a 20.00 partial payout of an ISSUED 50.00 note lists one 20.00 row", () => {
    const r = buildRefundHistory([], [], [payout(20)], [payout(20)]);
    expect(r.data).toHaveLength(1);
    expect(r.data[0].amount).toBe(20);
  });

  it("an ADVANCE payout lists one CREDIT_PAYOUT row, and no payouts changes nothing", () => {
    expect(buildRefundHistory([], [], [payout(40, "ADVANCE")]).data[0]).toMatchObject({
      type: "CREDIT_PAYOUT",
      amount: 40,
    });
    const r = buildRefundHistory([], [note(50)]);
    expect(r.data).toHaveLength(1);
    expect(r.data[0].amount).toBe(50);
  });
});
