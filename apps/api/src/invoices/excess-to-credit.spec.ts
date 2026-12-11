import { EXCESS_HOLD_SENTENCES as SHARED, EXCESS_HOLD_VALUES } from "@routeflow/types";
import { EXCESS_HOLD_SENTENCES as LOCAL } from "../orders/delivered-line-copy";
import { heldBody, isCountedByRunOrTill, newExcessMoves } from "./excess-to-credit";

describe("W-1900: the hold sentences (the api cannot value-import @routeflow/types, L-072)", () => {
  it("the api copy equals the shared table word for word, one per hold", () => {
    expect(LOCAL).toEqual(SHARED);
    expect(Object.keys(LOCAL).sort()).toEqual([...EXCESS_HOLD_VALUES].sort());
    expect(EXCESS_HOLD_VALUES).toHaveLength(6);
    for (const s of Object.values(LOCAL)) expect(s).not.toMatch(/credit note/i); // "credit memo", never "credit note"
  });

  it("a hold keeps today's 409 body and adds heldBy and its sentence", () => {
    const body = {
      code: "ORDER_EDIT_WOULD_OVERPAY",
      invoiceId: "i",
      paid: 100,
      projectedTotal: 80,
      excess: 20,
    };
    expect(heldBody({ ...body, message: "old" }, "UNCONFIRMED")).toEqual({
      ...body,
      message: LOCAL.UNCONFIRMED,
      heldBy: "UNCONFIRMED",
    });
  });
});

describe("W-1900: isCountedByRunOrTill", () => {
  const order = { id: "o1", routeRunId: null, counterSale: false };
  it("a run order's CASH or CHECK is counted by the run, any status; a card is not", () => {
    const run = { ...order, routeRunId: "run-1" };
    expect(isCountedByRunOrTill(run, { method: "CASH", status: "PAID" })).toBe(true);
    expect(isCountedByRunOrTill(run, { method: "CHECK", status: "PENDING" })).toBe(true);
    expect(isCountedByRunOrTill(run, { method: "ACH", status: "PAID" })).toBe(false);
  });
  it("an office row on a plain order is not counted; a counter tender is", () => {
    expect(isCountedByRunOrTill(order, { method: "CASH", status: "PAID" })).toBe(false);
    const till = { ...order, counterSale: true };
    expect(
      isCountedByRunOrTill(till, { method: "CASH", status: "PAID", paymentGroupId: null }),
    ).toBe(true);
  });
});

describe("W-1900: the collector", () => {
  it("starts empty for each attempt", () => {
    const c = newExcessMoves({ sub: "u1" });
    expect(c.pending).toEqual([]);
    expect(c.created.size).toBe(0);
    expect(newExcessMoves({ sub: "u1" })).not.toBe(c);
  });
});
