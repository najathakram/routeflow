/**
 * W-1483 P4b-2 (SA-1540 A3): the posting core, pure parts and mocked boundaries. Values are A3.3 / the skeptic read's
 * T-rows; each names the wrong value a naive build gives. The DB half (reads as of E) is landed-cost-posting.db.spec.ts.
 */
import { ConflictException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { allocatePoCharge } from "@routeflow/pricing";
import { API_ERROR_CODES } from "../common/api-error-codes";
import {
  assertLandedPeriodOpen,
  assertPoHasNoPostedCharges,
  landedLedgerValue,
  landedPostingBoundary,
  planLandedProduct,
  sameDayReceipt,
  type PlanFacts,
  type PlanLine,
} from "./landed-cost-posting";
import { documentStockDate } from "./stock-write-date";

jest.mock("./stock-write-date", () => ({ documentStockDate: jest.fn() }));

const facts = (f: Partial<PlanFacts>): PlanFacts => ({
  inStock: 10,
  k: 0,
  openOrderPieces: 0,
  standard: false,
  ledgerGap: false,
  ...f,
});
const line = (l: Partial<PlanLine>): PlanLine => ({
  allocationId: "a1",
  allocated: 120,
  qtyReceived: 10,
  accepted: 10,
  laterPieces: 0,
  ...l,
});

describe("landedPostingBoundary (A1 9.2 rule 2)", () => {
  it("T8 Chicago 10:00 local: E = the calendar stamp, so an invoice created after the press (stamp = S) is not before E", () => {
    const b = landedPostingBoundary(new Date("2026-03-03T16:00:00Z"), "America/Chicago");
    expect(b.calendarDay.toISOString()).toBe("2026-03-03T00:00:00.000Z");
    expect(b.ledgerAt.toISOString()).toBe("2026-03-03T00:00:00.000Z"); // wrong: the press instant 16:00Z
  });

  it("T9 Auckland, press before UTC midnight: S is later than now, so E = now (never a row in the future)", () => {
    const now = new Date("2026-03-03T20:00:00Z"); // 09:00 on 4 March in Auckland
    const b = landedPostingBoundary(now, "Pacific/Auckland");
    expect(b.calendarDay.toISOString()).toBe("2026-03-04T00:00:00.000Z");
    expect(b.ledgerAt.toISOString()).toBe(now.toISOString()); // wrong: 2026-03-04T00:00Z
  });
});

describe("sameDayReceipt (D2 option B, owner 2026-12-13)", () => {
  const E = new Date("2026-03-03T00:00:00Z");
  const now = new Date("2026-03-03T17:00:00Z");

  it("T10B: a product with a PURCHASE row in (E, now] reads and posts at now; the others stay at E", async () => {
    const groupBy = jest.fn().mockResolvedValue([{ productId: "p1" }]);
    const at = await sameDayReceipt(
      { stockMovement: { groupBy } } as never,
      "t1",
      ["p1", "p2"],
      E,
      now,
    );
    expect(at.get("p1")).toEqual(now); // wrong: E, so the receipt is not in stock at E (EXPENSED_NO_STOCK)
    expect(at.get("p2")).toEqual(E);
    expect(groupBy.mock.calls[0][0].where).toMatchObject({
      type: "PURCHASE",
      effectiveAt: { gt: E, lte: now },
    });
  });

  it("E = now (east of UTC): nothing can lie in (E, now], so nothing is read", async () => {
    const groupBy = jest.fn();
    const at = await sameDayReceipt(
      { stockMovement: { groupBy } } as never,
      "t1",
      ["p1"],
      now,
      now,
    );
    expect(at.get("p1")).toEqual(now);
    expect(groupBy).not.toHaveBeenCalled();
  });

  it("T10B: 10 received today, no older stock, post 120 at now: toStock 120, average 50 -> 62", () => {
    const plan = planLandedProduct(facts({ inStock: 10 }), [line({})]);
    expect(plan.lines[0]).toMatchObject({ toStock: 120, toCogs: 0, mode: "CAPITALISED" }); // wrong: EXPENSED_NO_STOCK
    expect(plan.costValue).toBe(120);
    expect((500 + plan.costValue) / 10).toBe(62);
  });
});

describe("planLandedProduct (3.5 split with A3 D1 k and D5 accepted pieces)", () => {
  it("T6 invoiced day 1, out day 2 after E: k = 4 is costed", () => {
    const plan = planLandedProduct(facts({ k: 4 }), [line({})]);
    // wrong: toStock 120, toCogs 0
    expect(plan.lines[0]).toMatchObject({
      toStock: 72,
      toOpenOrders: 0,
      toCogs: 48,
      alreadyInvoiced: 4,
    });
    expect(plan.costValue).toBe(120); // toStock 72 + the k share 48: every piece in stock at E rises by 12
  });

  it("T7 Chicago: the same case on the evening clock gives lifetime COGS 620.00 (wrong: 572.00)", () => {
    const plan = planLandedProduct(facts({ k: 4 }), [line({})]);
    const avg = (10 * 50 + plan.costValue) / 10;
    expect(4 * 50 + plan.lines[0].toCogs + 6 * avg).toBe(620);
  });

  it("T23 an order-less invoice gives k = 0: toStock 120 (the stated limit)", () => {
    const plan = planLandedProduct(facts({ k: 0 }), [line({})]);
    expect(plan.lines[0]).toMatchObject({ toStock: 120, toCogs: 0 });
  });

  it("T15 10 arriving, 2 damaged, 0 sold: damaged 24.00 to toCogs, alreadyInvoiced 0, toStock 96 over 8", () => {
    const plan = planLandedProduct(facts({ inStock: 8 }), [line({ accepted: 8 })]);
    // wrong: alreadyInvoiced 2 (the damaged pieces filed as invoiced)
    expect(plan.lines[0]).toMatchObject({
      toStock: 96,
      toCogs: 24,
      received: 8,
      alreadyInvoiced: 0,
    });
    expect(plan.costValue).toBe(96);
  });

  it("T24 damaged + k: notYetCosted 5; damaged 24.00 and k 36.00 to toCogs; toStock 60.00; costValue 96.00", () => {
    const plan = planLandedProduct(facts({ inStock: 8, k: 3 }), [line({ accepted: 8 })]);
    expect(plan.lines[0]).toMatchObject({ toStock: 60, toCogs: 60, alreadyInvoiced: 3 });
    expect(plan.costValue).toBe(96);
  });

  it("T13 one product on two lines, newest first across both (wrong: each line clamped alone)", () => {
    const newer = line({ allocationId: "new", allocated: 60 });
    const older = line({ allocationId: "old", allocated: 60 });
    const plan = planLandedProduct(facts({ inStock: 12 }), [newer, older]);
    expect(plan.lines.map((l) => [l.allocationId, l.toStock, l.toCogs])).toEqual([
      ["new", 60, 0],
      ["old", 12, 48], // wrong: 60 / 0
    ]);
    expect(plan.costValue).toBe(72);
  });

  it("T16 20 received later on a bill with no PO are subtracted (wrong: toStock 120)", () => {
    const plan = planLandedProduct(facts({ inStock: 25 }), [line({ laterPieces: 20 })]);
    expect(plan.lines[0]).toMatchObject({ toStock: 60, toCogs: 60 });
  });

  it("T17 120.00 + 9.60 tax: the shares are of 120.00, so the postings sum to 120.00 (wrong: 129.60)", () => {
    const shares = allocatePoCharge({
      amount: 120,
      basis: "QUANTITY",
      lines: [
        { receivedPieces: 7, receivedValue: 350 },
        { receivedPieces: 3, receivedValue: 150 },
      ],
    });
    const plan = planLandedProduct(facts({ inStock: 10 }), [
      line({ allocationId: "x", allocated: shares[0], qtyReceived: 7, accepted: 7 }),
      line({ allocationId: "y", allocated: shares[1], qtyReceived: 3, accepted: 3 }),
    ]);
    const cents = plan.lines.reduce(
      (s, l) => s + Math.round((l.toStock + l.toOpenOrders + l.toCogs) * 100),
      0,
    );
    expect(cents).toBe(12000);
  });

  it("T20 stock at E <= 0 with open orders: toCogs = allocated, no ledger value (wrong: a share with no row)", () => {
    const plan = planLandedProduct(facts({ inStock: 0, openOrderPieces: 5 }), [line({})]);
    expect(plan.lines[0]).toMatchObject({
      toStock: 0,
      toOpenOrders: 0,
      toCogs: 120,
      mode: "EXPENSED_NO_STOCK",
    });
    expect(plan.costValue).toBe(0);
  });

  it("R-3310 M1 k pieces not on this line: 4 older + 6 on the line, k 4 -> ledger 200, average 70, lifetime 620.00 (wrong: 120 / 62 / 572.00)", () => {
    const plan = planLandedProduct(facts({ k: 4 }), [line({ qtyReceived: 6, accepted: 6 })]);
    expect(plan.lines[0]).toMatchObject({ toStock: 120, toCogs: 0 });
    expect(plan.costValue).toBe(200);
    const avg = (10 * 50 + plan.costValue) / 10;
    expect(avg).toBe(70);
    expect(4 * 50 + plan.lines[0].toCogs + 6 * avg).toBe(620);
  });

  it("R-3310 M1 partial: 8 accepted, stock 10, k 4 -> toStock 90, toCogs 30, ledger 150 (wrong: 120, 30.00 lost)", () => {
    const plan = planLandedProduct(facts({ k: 4 }), [line({ qtyReceived: 8, accepted: 8 })]);
    expect(plan.lines[0]).toMatchObject({ toStock: 90, toCogs: 30 });
    expect(plan.costValue).toBe(150);
  });

  it("T20 a STANDARD product: all to toCogs, the standard is never moved", () => {
    const plan = planLandedProduct(facts({ standard: true }), [line({})]);
    expect(plan.lines[0]).toMatchObject({ toCogs: 120, mode: "EXPENSED_STANDARD" });
    expect(plan.costValue).toBe(0);
  });

  it("fractional stock (3 dp) splits on the same ratios", () => {
    const plan = planLandedProduct(facts({ inStock: 2.5 }), [
      line({ qtyReceived: 2.5, accepted: 2.5 }),
    ]);
    expect(plan.lines[0]).toMatchObject({ toStock: 120, toCogs: 0 });
  });

  it("a reversal (negative allocation) splits the same way with every share negated", () => {
    const plan = planLandedProduct(facts({ inStock: 4 }), [line({ allocated: -120 })]);
    expect(plan.lines[0]).toMatchObject({ toStock: -48, toCogs: -72 });
    expect(plan.costValue).toBe(-48);
  });
});

describe("landedLedgerValue: the reversal floor, read under the product lock (A3 D3; floor on WHOLE pieces)", () => {
  const D = (n: number) => new Prisma.Decimal(n);
  it("T5 -120 with stock x average = 80.00: ledger -80.00, toCogs -40.00, never below 0", () => {
    expect(landedLedgerValue(-120, D(2), D(40))).toEqual({ ledger: -80, toCogs: -40 });
  });
  it("fractional stock floors to whole pieces: 2.5 at 40 takes off 80.00, never 100.00", () => {
    expect(landedLedgerValue(-120, D(2.5), D(40))).toEqual({ ledger: -80, toCogs: -40 });
  });
  it("a forward value passes unchanged", () => {
    expect(landedLedgerValue(120, D(0), null)).toEqual({ ledger: 120, toCogs: 0 });
  });
});

describe("assertLandedPeriodOpen (A3 D8): both documentStockDate outcomes are the rule-5 409", () => {
  const at = new Map([["p1", new Date("2026-04-01T00:00:00Z")]]);
  const now = new Date("2026-03-31T22:00:00Z");
  const mocked = documentStockDate as jest.Mock;

  it("T18 UTC+3, first local hour of a filed month: the throw becomes the rule-5 409 (wrong: 'Ask an admin')", async () => {
    mocked.mockRejectedValueOnce(new ConflictException({ message: "Ask an admin" }));
    const err = await assertLandedPeriodOpen({} as never, "t1", at, now).catch((e) => e);
    expect(err.getResponse()).toMatchObject({
      code: API_ERROR_CODES.STOCK_DATE_IN_FILED_PERIOD,
      message: "This period is already filed. Post this charge after midnight UTC.",
    });
  });

  it("T18 a QUARTERLY filing that would move the date forward is refused too (wrong: row written at now)", async () => {
    mocked.mockResolvedValueOnce(
      new Map([["p1", { effectiveAt: now, movedFromPeriod: "Q1 2026" }]]),
    );
    const err = await assertLandedPeriodOpen({} as never, "t1", at, now).catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: API_ERROR_CODES.STOCK_DATE_IN_FILED_PERIOD });
  });

  it("an open period passes", async () => {
    mocked.mockResolvedValueOnce(
      new Map([["p1", { effectiveAt: at.get("p1"), movedFromPeriod: null }]]),
    );
    await expect(assertLandedPeriodOpen({} as never, "t1", at, now)).resolves.toBeUndefined();
  });
});

describe("assertPoHasNoPostedCharges (A3 D4)", () => {
  const tx = (live: number) => ({
    $executeRaw: jest.fn().mockResolvedValue(1),
    purchaseOrderChargePosting: { count: jest.fn().mockResolvedValue(live) },
  });

  it("T11 a live posting on the PO: 409 PO_HAS_POSTED_CHARGES, 'Void the charge first' (wrong: change saved)", async () => {
    const t = tx(1);
    const err = await assertPoHasNoPostedCharges(t as never, "t1", "po1").catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: API_ERROR_CODES.PO_HAS_POSTED_CHARGES });
    expect(err.getResponse().message).toMatch(/Void the charge first/);
    expect(t.purchaseOrderChargePosting.count.mock.calls[0][0].where).toMatchObject({
      tenantId: "t1",
      reversesPostingId: null,
      reversedBy: null,
      chargeAllocation: { charge: { poId: "po1" } },
    });
  });

  it("no live posting: passes", async () => {
    await expect(assertPoHasNoPostedCharges(tx(0) as never, "t1", "po1")).resolves.toBeUndefined();
  });
});
