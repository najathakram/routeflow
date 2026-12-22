import { EXCESS_HOLD_SENTENCES as SHARED, EXCESS_HOLD_VALUES } from "@routeflow/types";
import { EXCESS_HOLD_SENTENCES as LOCAL } from "../orders/delivered-line-copy";
import { heldBody, isCountedByRunOrTill, newExcessMoves, sharesOfExcess } from "./excess-to-credit";

describe("W-1900: the hold sentences (the api cannot value-import @routeflow/types, L-072)", () => {
  it("the api copy equals the shared table word for word, one per hold", () => {
    expect(LOCAL).toEqual(SHARED);
    expect(Object.keys(LOCAL).sort()).toEqual([...EXCESS_HOLD_VALUES].sort());
    expect(EXCESS_HOLD_VALUES).toHaveLength(4);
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

describe("W-2591: sharesOfExcess (rows newest first)", () => {
  const office = { id: "o1", routeRunId: null, counterSale: false };
  const run = { ...office, routeRunId: "run-1" };
  const row = (id: string, amount: number, method = "ACH", status = "PAID") => ({
    id,
    amount,
    method,
    status,
  });
  const take = (
    order: typeof office | typeof run,
    rows: ReturnType<typeof row>[],
    excess: number,
  ) => {
    const plan = sharesOfExcess(order, rows, excess);
    return "heldBy" in plan ? plan.heldBy : plan.shares.map((s) => [s.row.id, s.amount]);
  };
  it.each([
    ["one payment that keeps a cent gives alone", [row("a", 100)], 99.99, [["a", 99.99]]],
    ["the newest that can, not the newest", [row("a", 30), row("b", 70)], 40, [["b", 40]]],
    [
      "none can alone: newest first, down to 0.00",
      [row("a", 60), row("b", 40)],
      70,
      [
        ["a", 60],
        ["b", 10],
      ],
    ],
    ["the whole of one payment", [row("a", 100)], 100, [["a", 100]]],
    ["a row already at 0.00 gives nothing", [row("a", 0), row("b", 40)], 40, [["b", 40]]],
    [
      "three rows to the cent, no drift",
      [row("a", 0.1), row("b", 0.2), row("c", 0.3)],
      0.6,
      [
        ["a", 0.1],
        ["b", 0.2],
        ["c", 0.3],
      ],
    ],
  ])("%s", (_name, rows, excess, want) => {
    expect(take(office, rows, excess)).toEqual(want);
  });
  it("run cash beside enough free money: the free money gives; short of it, the run holds", () => {
    const rows = [row("cash", 50, "CASH"), row("card", 50)];
    expect(take(run, rows, 50)).toEqual([["card", 50]]);
    expect(take(run, rows, 50.01)).toBe("PAYMENT_ON_RUN_OR_TILL");
  });
  it("a check still to clear holds only when clearing it would cover the rest", () => {
    const rows = [row("check", 60, "CHECK", "PENDING"), row("cash", 60, "CASH")];
    expect(take(office, rows, 60)).toEqual([["cash", 60]]);
    expect(take(office, rows, 60.01)).toBe("UNCONFIRMED");
    expect(take(office, rows, 120.01)).toBe("PAYMENT_ON_RUN_OR_TILL");
  });
});

describe("W-1900: the collector", () => {
  it("starts empty for each attempt", () => {
    const c = newExcessMoves({ sub: "u1" });
    expect(c.pending).toEqual([]);
    expect(c.moved.size).toBe(0);
    expect(newExcessMoves({ sub: "u1" })).not.toBe(c);
  });
});
