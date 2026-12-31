import { buildStatementLedger } from "./statement-ledger";
import {
  activityEvents,
  type ActivityInvoiceInput,
  type ActivityPaymentInput,
} from "./statement-activity";

/**
 * W-1989 (W-1475 PR-A2): the activity statement's events and the tie-out they must hold. Dummy `acme` figures only.
 * The tie-out is the point: opening + the period's lines = the balance read for the period's end, to the cent, in every
 * shape a customer's history takes (the closing here is the sum of the invoices' balances at that end, the reader's rule).
 */
const day = (d: string) => new Date(`${d}T00:00:00.000Z`);
const at = (iso: string) => new Date(iso);

function pay(over: Partial<ActivityPaymentInput> & { amount: number }): ActivityPaymentInput {
  return {
    status: "PAID",
    method: "CHECK",
    reference: null,
    paidAt: null,
    settledAt: null,
    voidedAt: null,
    bouncedAt: null,
    ...over,
  };
}

function inv(
  id: string,
  total: number,
  issue: string,
  payments: ActivityPaymentInput[] = [],
  over: Partial<ActivityInvoiceInput> = {},
): ActivityInvoiceInput {
  return {
    id,
    invoiceNumber: id.toUpperCase(),
    status: "SENT",
    total,
    issueDate: day(issue),
    dueDate: day("2026-12-31"),
    writtenOffAt: null,
    payments,
    ...over,
  };
}

const cents = (n: number) => Math.round(n * 100);

/** The ledger of `[from, to]`, closing = what is owed at the end of `to` (the sum of balances, the reader's figure). */
function statement(
  invoices: ActivityInvoiceInput[],
  from: string,
  to: string,
  extra: { zone?: string | null; current?: boolean } = {},
) {
  const zone = extra.zone ?? "UTC";
  const current = extra.current ?? false;
  const { events, ends } = activityEvents(invoices, { zone, toDay: to, current });
  const closing = ends.filter((e) => !e.out).reduce((s, e) => s + cents(e.balance), 0) / 100;
  const ledger = buildStatementLedger({ fromDay: from, toDay: to, closing, events });
  return { ledger, ends, events, closing };
}

/** opening + charges - payments - credits + adjustments = closing, in integer cents, from the printed fields. */
function footed(l: ReturnType<typeof statement>["ledger"]): boolean {
  const sum =
    cents(l.opening) +
    cents(l.charges) -
    cents(l.payments) -
    cents(l.credits) +
    cents(l.adjustments.returnedPayments) -
    cents(l.adjustments.writtenOff) +
    cents(l.adjustments.writeOffsTakenBack) +
    cents(l.adjustments.overpaid);
  return sum === cents(l.closing);
}

describe("activityEvents: the tie-out opening + activity = closing", () => {
  it("an empty window: no lines, the opening carries to the closing", () => {
    const { ledger } = statement([inv("i1", 100, "2026-10-05")], "2026-11-01", "2026-11-30");
    expect(ledger.lines).toEqual([]);
    expect(ledger).toMatchObject({ opening: 100, closing: 100 });
    expect(footed(ledger)).toBe(true);
  });

  it("a window with only payments: the payment lowers the balance, no charge", () => {
    const i = inv("i1", 100, "2026-10-05", [
      pay({ amount: 40, paidAt: at("2026-11-10T15:00:00Z") }),
    ]);
    const { ledger } = statement([i], "2026-11-01", "2026-11-30");
    expect(ledger).toMatchObject({ opening: 100, charges: 0, payments: 40, closing: 60 });
    expect(ledger.lines.map((l) => l.kind)).toEqual(["payment"]);
    expect(footed(ledger)).toBe(true);
  });

  it("a credit note applied is a credit line, not a payment", () => {
    const i = inv("i1", 100, "2026-11-02", [
      pay({ amount: 25, method: "CREDIT_NOTE", paidAt: at("2026-11-03T15:00:00Z") }),
    ]);
    const { ledger } = statement([i], "2026-11-01", "2026-11-30");
    expect(ledger).toMatchObject({ charges: 100, payments: 0, credits: 25, closing: 75 });
    expect(footed(ledger)).toBe(true);
  });

  it("a returned (bounced) payment adds the money back on the day it came back", () => {
    const i = inv("i1", 100, "2026-10-01", [
      pay({
        amount: 60,
        status: "VOID",
        paidAt: at("2026-11-05T15:00:00Z"),
        bouncedAt: at("2026-11-20T15:00:00Z"),
      }),
    ]);
    const nov = statement([i], "2026-11-01", "2026-11-30").ledger;
    expect(nov).toMatchObject({ opening: 100, payments: 60, closing: 100 });
    expect(nov.adjustments.returnedPayments).toBe(60);
    // an earlier statement never saw the return: it counted until it was reversed
    const early = statement([i], "2026-11-01", "2026-11-10").ledger;
    expect(early).toMatchObject({ opening: 100, payments: 60, closing: 40 });
    expect(footed(nov) && footed(early)).toBe(true);
  });

  it("a void with no date never counted: no payment line, no return line", () => {
    const i = inv("i1", 100, "2026-10-01", [
      pay({ amount: 60, status: "VOID", paidAt: at("2026-11-05T15:00:00Z") }),
    ]);
    const { ledger } = statement([i], "2026-11-01", "2026-11-30");
    expect(ledger.lines).toEqual([]);
    expect(ledger.closing).toBe(100);
  });

  it("an overpayment is its own Overpaid line, so the clamped invoice reconciles", () => {
    const i = inv("i1", 30, "2026-10-03", [
      pay({ amount: 45, paidAt: at("2026-10-04T15:00:00Z") }),
    ]);
    const { ledger, ends } = statement([i], "2026-10-01", "2026-10-31");
    expect(ledger).toMatchObject({ charges: 30, payments: 45, closing: 0 });
    expect(ledger.adjustments.overpaid).toBe(15);
    expect(ends[0]).toMatchObject({ balance: 0, paid: 45 });
    expect(footed(ledger)).toBe(true);
  });

  it("a return that only takes back excess leaves the balance at zero and still foots", () => {
    const i = inv("i1", 100, "2026-10-01", [
      pay({ amount: 150, paidAt: at("2026-10-05T15:00:00Z") }),
      pay({
        amount: 30,
        status: "VOID",
        paidAt: at("2026-10-06T15:00:00Z"),
        voidedAt: at("2026-10-07T15:00:00Z"),
      }),
    ]);
    const { ledger, events } = statement([i], "2026-10-01", "2026-10-31");
    expect(ledger.closing).toBe(0);
    expect(events.some((e) => e.kind === "returned_payment")).toBe(false);
    expect(footed(ledger)).toBe(true);
  });

  it("a write-off in the window is a Written off line for what was left; later money on it is ignored", () => {
    const i = inv(
      "i1",
      80,
      "2026-08-01",
      [
        pay({ amount: 10, paidAt: at("2026-09-01T15:00:00Z") }),
        pay({ amount: 5, paidAt: at("2026-11-20T15:00:00Z") }),
      ],
      { status: "WRITTEN_OFF", writtenOffAt: at("2026-11-10T15:00:00Z") },
    );
    const { ledger, ends } = statement([i], "2026-11-01", "2026-11-30");
    expect(ledger).toMatchObject({ opening: 70, closing: 0, payments: 0 });
    expect(ledger.adjustments.writtenOff).toBe(70);
    expect(ends[0].out).toBe(true);
    expect(footed(ledger)).toBe(true);
  });

  it("a write-off dated after the window is not on it: the invoice is still owed then", () => {
    const i = inv("i1", 80, "2026-08-01", [], {
      status: "WRITTEN_OFF",
      writtenOffAt: at("2026-12-05T15:00:00Z"),
    });
    const { ledger, ends } = statement([i], "2026-11-01", "2026-11-30");
    expect(ledger).toMatchObject({ opening: 80, closing: 80 });
    expect(ends[0].out).toBe(false);
  });

  it("a write-off with no date is out at every date", () => {
    const i = inv("i1", 80, "2026-08-01", [], { status: "WRITTEN_OFF" });
    const { ledger, ends } = statement([i], "2026-11-01", "2026-11-30");
    expect(ledger).toMatchObject({ opening: 0, closing: 0 });
    expect(ends).toEqual([]);
  });

  // W-3625: the ledger's events, not today's status, say when an invoice was written off
  const spell = (over: Partial<ActivityInvoiceInput>, payments: ActivityPaymentInput[] = []) =>
    inv("i1", 107, "2026-01-05", payments, over);
  const e = (amount: number, d: string) => ({ amount, at: at(`${d}T15:00:00Z`) });

  it("a write-off taken back has its own line and total, and January keeps its write-off", () => {
    const i = spell({ writeOffEvents: [e(107, "2026-01-20"), e(-107, "2026-03-10")] });
    const jan = statement([i], "2026-01-01", "2026-01-31").ledger;
    expect(jan.closing).toBe(0);
    expect(jan.adjustments).toMatchObject({ writtenOff: 107, writeOffsTakenBack: 0 });
    const mar = statement([i], "2026-03-01", "2026-03-31").ledger;
    expect(mar).toMatchObject({ opening: 0, closing: 107 });
    expect(mar.adjustments).toMatchObject({ writtenOff: 0, writeOffsTakenBack: 107 });
    expect(footed(jan) && footed(mar)).toBe(true);
  });

  it("written off and taken back on one day, or taken back and written off again on one day: no line", () => {
    const sameDay = spell({ writeOffEvents: [e(107, "2026-01-20"), e(-107, "2026-01-20")] });
    expect(statement([sameDay], "2026-01-10", "2026-01-31").ledger).toMatchObject({
      opening: 107,
      closing: 107,
      lines: [],
    });
    const again = spell({
      status: "WRITTEN_OFF",
      writtenOffAt: at("2026-03-10T16:00:00Z"),
      writeOffEvents: [e(107, "2026-01-20"), e(-107, "2026-03-10"), e(107, "2026-03-10")],
    });
    expect(statement([again], "2026-03-01", "2026-03-31").ledger).toMatchObject({
      opening: 0,
      closing: 0,
      lines: [],
    });
  });

  it("marked paid while it was written off: the shortfall closes on the day of the take-back", () => {
    const i = spell(
      {
        status: "PAID",
        paidAt: at("2026-02-15T15:00:00Z"),
        writeOffEvents: [e(107, "2026-01-20"), e(-107, "2026-03-10")],
      },
      [pay({ amount: 100, paidAt: at("2026-02-15T15:00:00Z") })],
    );
    const { ledger } = statement([i], "2026-03-01", "2026-03-31");
    expect(ledger.lines.map((l) => [l.kind, l.signed])).toEqual([
      ["write_off_taken_back", 107],
      ["payment", -100],
      ["marked_paid", -7],
    ]);
    expect(ledger.closing).toBe(0);
  });

  it("a deposit taken before its invoice is dated on the invoice's issue day", () => {
    const i = inv("i1", 100, "2026-10-01", [
      pay({ amount: 30, paidAt: at("2026-09-28T15:00:00Z") }),
    ]);
    const { events } = statement([i], "2026-09-01", "2026-10-31");
    expect(events.find((e) => e.kind === "payment")?.day).toBe("2026-10-01");
  });

  it("a payment is dated on the tenant's day, not UTC's (America/Chicago)", () => {
    // 2026-11-01T03:00Z is 22:00 on 10-31 in Chicago (CDT)
    const i = inv("i1", 100, "2026-10-01", [
      pay({ amount: 40, paidAt: at("2026-11-01T03:00:00Z") }),
    ]);
    const { events } = statement([i], "2026-10-01", "2026-10-31", { zone: "America/Chicago" });
    expect(events.find((e) => e.kind === "payment")?.day).toBe("2026-10-31");
    const utc = activityEvents([i], { zone: "UTC", toDay: "2026-10-31", current: false });
    expect(utc.events.some((e) => e.kind === "payment")).toBe(false);
  });

  it("a payment typed as a day (stamped at UTC midnight) keeps its literal day", () => {
    const i = inv("i1", 100, "2026-10-01", [
      pay({ amount: 40, paidAt: at("2026-10-31T00:00:00.000Z") }),
    ]);
    const { events } = statement([i], "2026-10-01", "2026-10-31", { zone: "America/Chicago" });
    expect(events.find((e) => e.kind === "payment")?.day).toBe("2026-10-31");
  });

  it("when the period ends today a payment dated later still counts, on the last day (the reader's today body)", () => {
    const i = inv("i1", 100, "2026-12-01", [
      pay({ amount: 40, settledAt: at("2026-12-20T15:00:00Z") }),
    ]);
    const now = statement([i], "2026-12-01", "2026-12-06", { current: true });
    expect(now.events.find((e) => e.kind === "payment")?.day).toBe("2026-12-06");
    expect(now.closing).toBe(60);
    const past = activityEvents([i], { zone: "UTC", toDay: "2026-12-06", current: false });
    expect(past.events.some((e) => e.kind === "payment")).toBe(false);
  });

  it("a pending or draft payment never counts", () => {
    const i = inv("i1", 100, "2026-10-01", [
      pay({ amount: 40, status: "PENDING", paidAt: at("2026-11-05T15:00:00Z") }),
      pay({ amount: 20, status: "DRAFT", paidAt: at("2026-11-05T15:00:00Z") }),
    ]);
    expect(statement([i], "2026-11-01", "2026-11-30").ledger.closing).toBe(100);
  });

  it("float traps: 0.1 + 0.2 stays 0.30 and the period foots", () => {
    const { ledger } = statement(
      [inv("i3", 0.1, "2026-10-25"), inv("i4", 0.2, "2026-10-26")],
      "2026-10-01",
      "2026-10-31",
    );
    expect(ledger.charges).toBe(0.3);
    expect(ledger.closing).toBe(0.3);
  });

  it("every window over a rich history foots to the cent, and the closing is the as-of balance at its end", () => {
    const invoices = [
      inv("i1", 100, "2026-09-10", [
        pay({ amount: 60, paidAt: at("2026-10-20T15:00:00Z") }),
        pay({ amount: 40, paidAt: at("2026-11-05T15:00:00Z") }),
      ]),
      inv("i2", 200, "2026-10-01", [
        pay({ amount: 25, method: "CREDIT_NOTE", paidAt: at("2026-10-15T15:00:00Z") }),
        pay({
          amount: 70,
          status: "VOID",
          paidAt: at("2026-10-28T15:00:00Z"),
          bouncedAt: at("2026-11-02T15:00:00Z"),
        }),
      ]),
      inv("i3", 30, "2026-10-03", [pay({ amount: 45, paidAt: at("2026-10-04T15:00:00Z") })]),
      inv("i5", 80, "2026-08-01", [], {
        status: "WRITTEN_OFF",
        writtenOffAt: at("2026-11-10T15:00:00Z"),
      }),
      inv("i7", 50, "2026-11-20", [], { status: "DRAFT" }),
    ];
    const days = [
      "2026-08-31",
      "2026-09-30",
      "2026-10-15",
      "2026-10-31",
      "2026-11-02",
      "2026-11-10",
      "2026-11-30",
    ];
    for (const from of days)
      for (const to of days.filter((d) => d >= from)) {
        const { ledger } = statement(invoices, from, to);
        expect(footed(ledger)).toBe(true);
        // the as-of statement at `to` has the same closing: opening of a window starting the next day
        const asOf = activityEvents(invoices, { zone: "UTC", toDay: to, current: false });
        expect(cents(ledger.closing)).toBe(
          asOf.ends.filter((e) => !e.out).reduce((s, e) => s + cents(e.balance), 0),
        );
      }
  });

  it("R-3291: an invoice dated after today lands on the last day of a period that ends today, and is dropped from any other", () => {
    const invoices = [
      inv("a", 100, "2026-11-10"),
      inv("fut", 40, "2026-12-05", [pay({ amount: 15, paidAt: at("2026-12-02T15:00:00Z") })]),
    ];
    const today = statement(invoices, "2026-11-01", "2026-12-01", { current: true });
    expect(footed(today.ledger)).toBe(true);
    expect(today.ledger.closing).toBe(125);
    expect(
      today.events.filter((e) => e.invoiceId === "fut").map((e) => [e.kind, e.amount, e.day]),
    ).toEqual([
      ["invoice", 40, "2026-12-01"],
      ["payment", 15, "2026-12-01"],
    ]);
    const past = activityEvents(invoices, { zone: "UTC", toDay: "2026-12-01", current: false });
    expect(past.events.some((e) => e.invoiceId === "fut")).toBe(false);
    expect(past.ends.some((e) => e.invoiceId === "fut")).toBe(false);
  });

  it("a PAID invoice paid short closes on its settle day (W-2099), never on today", () => {
    const invoices = [
      inv("p", 100, "2026-10-10", [pay({ amount: 60, paidAt: at("2026-10-20T15:00:00Z") })], {
        status: "PAID",
        paidAt: day("2026-11-15"),
      }),
    ];
    const nov = statement(invoices, "2026-11-01", "2026-11-30");
    expect(footed(nov.ledger)).toBe(true);
    expect(nov.ledger).toMatchObject({ opening: 40, closing: 0 });
    expect(nov.events.filter((e) => e.kind === "marked_paid")).toEqual([
      expect.objectContaining({ amount: 40, day: "2026-11-15" }),
    ]);
    // before the settle day it is still owed, as the reader's historical body reads it
    expect(statement(invoices, "2026-11-01", "2026-11-10").ledger.closing).toBe(40);
    const today = statement(invoices, "2026-12-01", "2026-12-16", { current: true });
    expect(today.ledger).toMatchObject({ opening: 0, closing: 0 });
    expect(today.events.some((e) => e.kind === "marked_paid" && e.day >= "2026-12-01")).toBe(false);
  });

  it("an imported PAID whose payment is collected after paidAt settles on the payment day, no Overpaid line", () => {
    const invoices = [
      inv("i", 100, "2026-10-10", [pay({ amount: 100, paidAt: at("2026-12-03T09:00:00Z") })], {
        status: "PAID",
        paidAt: day("2026-11-15"),
      }),
    ];
    const s = statement(invoices, "2026-11-01", "2026-12-16", { current: true });
    expect(footed(s.ledger)).toBe(true);
    expect(s.events.some((e) => e.kind === "overpaid" || e.kind === "marked_paid")).toBe(false);
    expect(statement(invoices, "2026-11-01", "2026-11-30").ledger.closing).toBe(100);
  });

  it("a PAID invoice with no paidAt and no payment is out at every date (A3)", () => {
    const invoices = [inv("n", 100, "2026-10-10", [], { status: "PAID", paidAt: null })];
    expect(activityEvents(invoices, { zone: "UTC", toDay: "2026-11-30", current: false })).toEqual({
      events: [],
      ends: [],
    });
  });
});
