/**
 * W-1473 C5 (R-948): the staff credit tile shows the spendable credit split by origin, three buckets that sum to the
 * total to the cent:
 *   1. credit notes (`notes`);
 *   2. kept from overpayments: spendable advances WITH a `sourcePaymentId` (`advancesFromOverpayment`);
 *   3. paid in advance: spendable advances with NO `sourcePaymentId` (`advancesPrepaid`).
 * Parity pin, on every fixture: b1 + b2 + b3 === total and b2 + b3 === advances.
 * The buyer wire never carries the two new fields (`toBuyerStatement` strips them).
 *
 * Its own file (not available-credit.spec.ts) so it never collides with that spec's open edits.
 */
import { toBuyerStatement } from "../buyer/buyer-statement-view";
import { RETURN_BACKS_ANY_NOTE_WHERE } from "../credit-notes/return-backed-note";
import { createMockPrisma } from "../testing/prisma-mock";
import { sumAvailableCredit, type AvailableCredit } from "./available-credit";
import { buildOperatorStatement } from "./customer-statement";

const NOW = new Date("2026-10-31T12:00:00.000Z");
const TENANT = "tenant-acme";
const CUSTOMER = "cust-1";

const cents = (n: number) => Math.round(n * 100);
function expectParity(c: AvailableCredit) {
  expect(cents(c.notes) + cents(c.advancesFromOverpayment) + cents(c.advancesPrepaid)).toBe(
    cents(c.total),
  );
  expect(cents(c.advancesFromOverpayment) + cents(c.advancesPrepaid)).toBe(cents(c.advances));
  expect(c.notes + c.advancesFromOverpayment + c.advancesPrepaid).toBeCloseTo(c.total, 10);
  // W-1473 PR-A: the note bucket is itself two parts that add to `notes`, so four parts add to the total.
  expect(cents(c.noteReturnCredit) + cents(c.noteOtherAdjustments)).toBe(cents(c.notes));
  expect(
    cents(c.noteReturnCredit) +
      cents(c.noteOtherAdjustments) +
      cents(c.advancesFromOverpayment) +
      cents(c.advancesPrepaid),
  ).toBe(cents(c.total));
}

const note = (amount: number, amountUsed = 0) => ({
  id: `cn-${amount}-${amountUsed}`,
  amount,
  amountUsed,
  status: "ISSUED",
  expiresAt: null,
  creditNoteNumber: "CN-1",
  createdAt: new Date("2026-10-01T00:00:00.000Z"),
});
const advance = (balance: number, sourcePaymentId: string | null = null) => ({
  id: `adv-${balance}-${sourcePaymentId ?? "none"}`,
  balance,
  sourcePaymentId,
  receivedAt: new Date("2026-10-02T00:00:00.000Z"),
});

describe("W-1473 C5: the three credit buckets (sumAvailableCredit)", () => {
  it("B1: a $50 note, a PAID-sourced $100 advance and an unsourced $30 advance read 50 / 100 / 30", () => {
    const c = sumAvailableCredit({
      notes: [note(80, 30)],
      advances: [advance(100, "pay-paid"), advance(30)],
      sourceStatuses: new Map([["pay-paid", "PAID"]]),
      now: NOW,
    });
    expect([c.notes, c.advancesFromOverpayment, c.advancesPrepaid]).toEqual([50, 100, 30]);
    expect([c.advances, c.total]).toEqual([130, 180]);
    expectParity(c);
  });

  it("B2: an advance whose source is PENDING is in no bucket and not in the total", () => {
    const c = sumAvailableCredit({
      notes: [note(50)],
      advances: [advance(100, "pay-pending"), advance(30)],
      sourceStatuses: new Map([["pay-pending", "PENDING"]]),
      now: NOW,
    });
    expect([c.notes, c.advancesFromOverpayment, c.advancesPrepaid]).toEqual([50, 0, 30]);
    expect(c.total).toBe(80);
    expectParity(c);
  });

  it("a VOID or unread source is in no bucket either", () => {
    const c = sumAvailableCredit({
      notes: [],
      advances: [advance(40, "pay-void"), advance(60, "pay-gone")],
      sourceStatuses: new Map([["pay-void", "VOID"]]),
      now: NOW,
    });
    expect([c.advancesFromOverpayment, c.advancesPrepaid, c.total]).toEqual([0, 0, 0]);
    expectParity(c);
  });

  it("an empty and a used-up advance add nothing to their bucket", () => {
    const c = sumAvailableCredit({
      notes: [],
      advances: [advance(0, "pay-paid"), advance(0.0004)],
      sourceStatuses: new Map([["pay-paid", "PAID"]]),
      now: NOW,
    });
    expect([c.advancesFromOverpayment, c.advancesPrepaid, c.total]).toEqual([0, 0, 0]);
  });

  it("no float drift: cent-sized rows keep the parity exact", () => {
    const c = sumAvailableCredit({
      notes: [note(0.3, 0.1), note(0.2)],
      advances: [advance(0.1, "p1"), advance(0.2, "p2"), advance(0.1), advance(0.2), advance(0.07)],
      sourceStatuses: new Map([
        ["p1", "PAID"],
        ["p2", "PAID"],
      ]),
      now: NOW,
    });
    expect([c.notes, c.advancesFromOverpayment, c.advancesPrepaid]).toEqual([0.4, 0.3, 0.37]);
    expect([c.advances, c.total]).toEqual([0.67, 1.07]);
    expectParity(c);
  });

  it("PR-A: a note a return minted is return credit, every other note is an other adjustment", () => {
    const c = sumAvailableCredit({
      notes: [note(80, 30), note(25.5)],
      advances: [advance(100, "pay-paid")],
      sourceStatuses: new Map([["pay-paid", "PAID"]]),
      returnNoteIds: new Set([note(80, 30).id]),
      now: NOW,
    });
    expect([c.noteReturnCredit, c.noteOtherAdjustments, c.notes]).toEqual([50, 25.5, 75.5]);
    expectParity(c);
  });

  it("PR-A: a return whose note is not one of the customer's notes changes nothing", () => {
    const c = sumAvailableCredit({
      notes: [note(80, 30)],
      advances: [],
      returnNoteIds: new Set(["cn-of-another-customer"]),
      now: NOW,
    });
    expect([c.noteReturnCredit, c.noteOtherAdjustments]).toEqual([0, 50]);
    expectParity(c);
  });

  it("PR-A: with no return link known every note is an other adjustment", () => {
    const c = sumAvailableCredit({ notes: [note(80, 30)], advances: [], now: NOW });
    expect([c.noteReturnCredit, c.noteOtherAdjustments]).toEqual([0, 50]);
    expectParity(c);
  });

  it("PR-A: a VOID or used-up return note adds nothing to either part", () => {
    const voided = { ...note(40), status: "VOID" };
    const c = sumAvailableCredit({
      notes: [voided, note(10, 10)],
      advances: [],
      returnNoteIds: new Set([voided.id, note(10, 10).id]),
      now: NOW,
    });
    expect([c.noteReturnCredit, c.noteOtherAdjustments, c.total]).toEqual([0, 0, 0]);
  });

  it("the parity holds over a spread of mixed fixtures", () => {
    const statuses = ["PAID", "PENDING", "DRAFT", "VOID"];
    for (let seed = 1; seed <= 60; seed++) {
      const advances = Array.from({ length: (seed % 7) + 1 }, (_, i) => {
        const amount = ((seed * 37 + i * 101) % 100_000) / 100;
        return advance(amount, (seed + i) % 3 === 0 ? null : `p-${seed}-${i}`);
      });
      const sourceStatuses = new Map(
        advances
          .filter((a) => a.sourcePaymentId)
          .map((a, i) => [a.sourcePaymentId!, statuses[(seed + i) % statuses.length]]),
      );
      const notes = Array.from({ length: seed % 4 }, (_, i) =>
        note(((seed * 53 + i * 7) % 50_000) / 100, ((seed * 11 + i) % 2_000) / 100),
      );
      const returnNoteIds = new Set(notes.filter((_, i) => (seed + i) % 2 === 0).map((n) => n.id));
      expectParity(
        sumAvailableCredit({ notes, advances, sourceStatuses, returnNoteIds, now: NOW }),
      );
    }
  });
});

/** The staff statement over a tenant client holding one note and two advances; every other read is empty. */
function arrange() {
  const prisma: any = createMockPrisma();
  const rows = {
    creditNote: [{ ...note(80, 30), tenantId: TENANT, customerId: CUSTOMER }],
    advancePayment: [
      {
        ...advance(100, "pay-paid"),
        tenantId: TENANT,
        customerId: CUSTOMER,
        amount: 100,
        method: "CHECK",
        reference: "CHK-1",
      },
      {
        ...advance(30),
        tenantId: TENANT,
        customerId: CUSTOMER,
        amount: 30,
        method: "CASH",
        reference: null,
      },
    ],
  };
  const returnFindMany = jest.fn(async () => [{ creditNoteId: rows.creditNote[0].id }]);
  const tenantDb: any = {
    ...prisma.forTenant(),
    creditNote: { findMany: jest.fn(async () => rows.creditNote) },
    advancePayment: { findMany: jest.fn(async () => rows.advancePayment) },
    return: { findMany: returnFindMany },
    invoicePayment: new Proxy(
      {
        findMany: jest.fn(async (args: any) =>
          args?.where?.id?.in?.includes("pay-paid")
            ? [{ id: "pay-paid", tenantId: TENANT, status: "PAID", paymentGroupId: null }]
            : [],
        ),
      } as any,
      { get: (t, k) => (k in t ? t[k] : (prisma.invoicePayment as any)[k]) },
    ),
  };
  prisma.forTenant = jest.fn().mockReturnValue(tenantDb);
  prisma.customer.findFirst.mockResolvedValue({ id: CUSTOMER, businessName: "Acme Corp" });
  prisma.invoice.findMany.mockResolvedValue([]);
  prisma.invoice.aggregate.mockResolvedValue({ _sum: {} });
  prisma.invoicePayment.findMany.mockResolvedValue([]);
  prisma.invoicePayment.aggregate.mockResolvedValue({ _sum: {} });
  prisma.order.findMany.mockResolvedValue([]);
  prisma.tenantConfig.findUnique.mockResolvedValue({ timezone: null });
  return prisma;
}

describe("W-1473 C5: the staff wire carries the buckets, the buyer wire never does", () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: NOW, doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
  });
  afterEach(() => jest.useRealTimers());

  it("the staff statement passes both buckets next to the unchanged notes, advances and total", async () => {
    const op: any = await buildOperatorStatement(arrange(), CUSTOMER);
    expect([op.availableCredit, op.advanceBalance, op.creditTotal]).toEqual([50, 130, 180]);
    expect([op.advancesFromOverpayment, op.advancesPrepaid]).toEqual([100, 30]);
    expect([op.noteReturnCredit, op.noteOtherAdjustments]).toEqual([50, 0]); // the arranged return links the note
  });

  it("PR-A: the return read is tenant-client, customer-scoped and uses the shared live-return rule", async () => {
    const prisma = arrange();
    await buildOperatorStatement(prisma, CUSTOMER);
    const db = prisma.forTenant();
    expect(db.return.findMany).toHaveBeenCalledTimes(1);
    expect(db.return.findMany).toHaveBeenCalledWith({
      where: { customerId: CUSTOMER, ...RETURN_BACKS_ANY_NOTE_WHERE },
      select: { creditNoteId: true },
    });
  });

  it("B3: the buyer view of the same statement has neither bucket, and its total is unchanged", async () => {
    const op: any = await buildOperatorStatement(arrange(), CUSTOMER);
    const view: any = toBuyerStatement(op);
    expect(view).not.toHaveProperty("advancesFromOverpayment");
    expect(view).not.toHaveProperty("advancesPrepaid");
    expect(view).not.toHaveProperty("noteReturnCredit");
    expect(view).not.toHaveProperty("noteOtherAdjustments");
    expect(view.availableCredit).toBe(180);
  });
});
