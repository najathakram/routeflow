/**
 * W-1475 S0 (backlog row 09): the pure core of customer statements. `statusGroupOf` and `statementSections` group the
 * invoices a statement lists (both groupings the owner picked on 11-29), and `statementLedger` proves an activity
 * statement's opening + movements = closing with no unnamed plug. Dummy figures; the customers are acme placeholders.
 */
import fc from "fast-check";
import {
  STATEMENT_GROUPING_VALUES,
  STATEMENT_KIND_VALUES,
  STATEMENT_SECTION_KEY_VALUES,
} from "@routeflow/types";
import { fromCents, toCents } from "./cents";
import { agingBucketOf, summarizeReceivables, type ReceivableMoneyRow } from "./receivables";
import {
  STATEMENT_GROUPINGS,
  STATEMENT_KINDS,
  STATEMENT_RANGE_MAX_MONTHS,
  STATEMENT_SECTION_KEYS,
  StatementLedgerError,
  statementEventDay,
  statementLedger,
  statementSections,
  statusGroupOf,
  type StatementRow,
} from "./statement";

const FC_SEED = Number(process.env.FC_SEED ?? 1475);
fc.configureGlobal({ seed: FC_SEED });

const row = (over: Partial<StatementRow> & { invoiceId: string }): StatementRow => ({
  kind: "OWED",
  issueDay: "2026-10-01",
  total: 100,
  paid: 0,
  balance: 100,
  daysPastDue: 0,
  ...over,
});

describe("the shared contract", () => {
  it("pricing's kinds, groupings and section keys are the types package's, in order; the range cap is 13 months", () => {
    expect([...STATEMENT_KINDS]).toEqual([...STATEMENT_KIND_VALUES]);
    expect([...STATEMENT_GROUPINGS]).toEqual([...STATEMENT_GROUPING_VALUES]);
    const keys = [...new Set([...STATEMENT_SECTION_KEYS.status, ...STATEMENT_SECTION_KEYS.aging])];
    expect(keys).toEqual([...STATEMENT_SECTION_KEY_VALUES]);
    expect(STATEMENT_RANGE_MAX_MONTHS).toBe(13);
  });
});

describe("statusGroupOf (T13): balance against total, never a stored status", () => {
  it.each([
    [100, 0, "paid"],
    [100, 40, "partly_paid"],
    [100, 100, "unpaid"],
    [0, 0, "paid"],
    [30, 0, "paid"], // overpaid: the reader clamps the balance at 0
    [0.3, 0.30000000000000004, "unpaid"], // float noise is not "partly paid"
    [100, 99.999, "unpaid"], // 99.999 rounds to 100.00
    [100, 0.004, "paid"], // under half a cent left is nothing left
  ] as const)("total %s, balance %s is %s", (total, balance, group) => {
    expect(statusGroupOf(total, balance)).toBe(group);
  });

  it("refuses a figure that is not a number rather than guess a group", () => {
    expect(() => statusGroupOf(Number.NaN, 0)).toThrow(/not a number/);
    expect(() => statusGroupOf(100, Number.POSITIVE_INFINITY)).toThrow(/not a number/);
  });
});

describe("statementSections, STATUS grouping (R6)", () => {
  it("OPEN: unpaid, partly paid and paid sections in that order, each with its own bold totals", () => {
    const s = statementSections(
      [
        row({ invoiceId: "a", total: 100, paid: 0, balance: 100 }),
        row({ invoiceId: "b", total: 200, paid: 25, balance: 175 }),
        row({ invoiceId: "c", total: 50, paid: 50, balance: 0 }),
        row({ invoiceId: "d", total: 0.1, paid: 0, balance: 0.1 }),
        row({ invoiceId: "e", total: 0.2, paid: 0, balance: 0.2 }),
      ],
      "status",
      { kind: "OPEN" },
    );
    expect(s.grouping).toBe("status");
    expect(s.sections.map((x) => [x.key, x.rows.map((r) => r.invoiceId)])).toEqual([
      ["unpaid", ["a", "d", "e"]],
      ["partly_paid", ["b"]],
      ["paid", ["c"]],
    ]);
    expect(s.sections.map((x) => x.totals)).toEqual([
      { original: 100.3, paid: 0, remaining: 100.3 }, // 0.10 + 0.20 is exactly 0.30
      { original: 200, paid: 25, remaining: 175 },
      { original: 50, paid: 50, remaining: 0 },
    ]);
    expect(s.totalDue).toBe(275.3);
  });

  it("an empty section is left out, and no rows is no sections and nothing due", () => {
    expect(
      statementSections([row({ invoiceId: "a" })], "status", { kind: "OPEN" }).sections.map(
        (x) => x.key,
      ),
    ).toEqual(["unpaid"]);
    expect(statementSections([], "status", { kind: "OPEN" })).toEqual({
      grouping: "status",
      sections: [],
      totalDue: 0,
      overdue: 0,
      overpaid: 0,
    });
  });

  it("B5: a delivered draft sits in Not sent yet (even part-paid after a reopen), never Unpaid, never overdue, and still in totalDue", () => {
    const s = statementSections(
      [
        row({
          invoiceId: "draft",
          kind: "DELIVERED_NOT_INVOICED",
          total: 120,
          paid: 100,
          balance: 20,
          daysPastDue: 40,
        }),
        row({ invoiceId: "late", total: 60, balance: 60, daysPastDue: 3 }),
      ],
      "status",
      { kind: "OPEN" },
    );
    expect(s.sections.map((x) => [x.key, x.rows.map((r) => r.invoiceId)])).toEqual([
      ["unpaid", ["late"]],
      ["not_sent", ["draft"]],
    ]);
    expect(s.totalDue).toBe(80);
    expect(s.overdue).toBe(60);
  });

  it("ACTIVITY: an invoice issued before the period that is still open goes to 'Open from before', after the period's sections", () => {
    const s = statementSections(
      [
        row({ invoiceId: "old-open", issueDay: "2026-09-10", total: 100, paid: 60, balance: 40 }),
        row({ invoiceId: "first-day", issueDay: "2026-10-01", total: 30, balance: 30 }),
        row({
          invoiceId: "paid-in-period",
          issueDay: "2026-10-05",
          total: 45,
          paid: 45,
          balance: 0,
        }),
      ],
      "status",
      { kind: "ACTIVITY", fromDay: "2026-10-01" },
    );
    expect(s.sections.map((x) => [x.key, x.rows.map((r) => r.invoiceId)])).toEqual([
      ["unpaid", ["first-day"]],
      ["paid", ["paid-in-period"]],
      ["open_before", ["old-open"]],
    ]);
    expect(s.totalDue).toBe(70);
  });

  it("ACTIVITY needs the period's first day; OPEN refuses one", () => {
    expect(() => statementSections([], "status", { kind: "ACTIVITY" })).toThrow(/fromDay/);
    expect(() => statementSections([], "aging", { kind: "OPEN", fromDay: "2026-10-01" })).toThrow(
      /fromDay/,
    );
    expect(() =>
      statementSections([], "status", { kind: "ACTIVITY", fromDay: "2026-10-1" }),
    ).toThrow(/fromDay/);
  });
});

describe("statementSections, AGING grouping (T14)", () => {
  it("days late 0, 1, 30, 31, 60, 61, 90, 91 fall in current, b1, b1, b2, b2, b3, b3, b4 (agingBucketOf's ladder)", () => {
    const days = [0, 1, 30, 31, 60, 61, 90, 91];
    const s = statementSections(
      days.map((d) => row({ invoiceId: `d${d}`, daysPastDue: d })),
      "aging",
      { kind: "OPEN" },
    );
    expect(s.sections.map((x) => [x.key, x.rows.map((r) => r.invoiceId)])).toEqual([
      ["current", ["d0"]],
      ["b1", ["d1", "d30"]],
      ["b2", ["d31", "d60"]],
      ["b3", ["d61", "d90"]],
      ["b4", ["d91"]],
    ]);
    for (const d of days)
      expect(s.sections.find((x) => x.rows.some((r) => r.invoiceId === `d${d}`))?.key).toBe(
        agingBucketOf(d),
      );
  });

  it("a delivered draft is its own 'not_sent' section, never a bucket, however late; paid rows close the list", () => {
    const s = statementSections(
      [
        row({
          invoiceId: "draft",
          kind: "DELIVERED_NOT_INVOICED",
          balance: 50,
          total: 50,
          daysPastDue: 120,
        }),
        row({
          invoiceId: "paid",
          issueDay: "2026-10-05",
          total: 45,
          paid: 45,
          balance: 0,
          daysPastDue: 10,
        }),
        row({ invoiceId: "late", total: 80, balance: 80, daysPastDue: 120 }),
      ],
      "aging",
      { kind: "ACTIVITY", fromDay: "2026-10-01" },
    );
    expect(s.sections.map((x) => [x.key, x.rows.map((r) => r.invoiceId)])).toEqual([
      ["b4", ["late"]],
      ["not_sent", ["draft"]],
      ["paid", ["paid"]],
    ]);
    expect(s.overdue).toBe(80);
    expect(s.totalDue).toBe(130);
  });

  it("another interval moves the bucket edges only", () => {
    const s = statementSections([row({ invoiceId: "x", daysPastDue: 16 })], "aging", {
      kind: "OPEN",
      intervalDays: 15,
    });
    expect(s.sections.map((x) => x.key)).toEqual(["b2"]);
  });
});

describe("statementSections refuses what can never be on a statement", () => {
  it("an OTHER_DRAFT row (order still open), a balance above the total, a negative figure, an unknown grouping", () => {
    const open = { kind: "OPEN" } as const;
    expect(() =>
      statementSections(
        [{ ...row({ invoiceId: "o" }), kind: "OTHER_DRAFT" as never }],
        "status",
        open,
      ),
    ).toThrow(/OTHER_DRAFT/);
    expect(() =>
      statementSections([row({ invoiceId: "o", total: 10, balance: 10.01 })], "status", open),
    ).toThrow(/above its total/);
    expect(() => statementSections([row({ invoiceId: "o", paid: -1 })], "status", open)).toThrow(
      /negative/,
    );
    expect(() => statementSections([], "by-route" as never, open)).toThrow(/grouping/);
  });
});

describe("statementSections, T15 property: both groupings add up to the reader's figures to the cent", () => {
  const rowArb = fc
    .record({
      delivered: fc.boolean(),
      totalCents: fc.integer({ min: 0, max: 5_000_000 }),
      paidShare: fc.integer({ min: 0, max: 100 }),
      daysPastDue: fc.integer({ min: 0, max: 400 }),
      beforePeriod: fc.boolean(),
    })
    .map((r): StatementRow => {
      const balanceCents = Math.floor((r.totalCents * (100 - r.paidShare)) / 100);
      return {
        invoiceId: "",
        kind: r.delivered ? "DELIVERED_NOT_INVOICED" : "OWED",
        issueDay: r.beforePeriod ? "2026-09-15" : "2026-10-15",
        total: fromCents(r.totalCents),
        paid: fromCents(r.totalCents - balanceCents),
        balance: fromCents(balanceCents),
        daysPastDue: r.daysPastDue,
      };
    });

  it("Σ section remaining = totalDue = summarizeReceivables' openBalance, and overdue matches, for every grouping and kind", () => {
    fc.assert(
      fc.property(fc.array(rowArb, { maxLength: 40 }), (rows) => {
        const withIds = rows.map((r, i) => ({ ...r, invoiceId: `inv-${i}` }));
        const reader = summarizeReceivables(
          withIds.map((r): ReceivableMoneyRow => ({
            customerId: "acme",
            kind: r.kind,
            balance: r.balance,
            bucket: r.kind === "OWED" ? agingBucketOf(r.daysPastDue) : null,
          })),
        );
        for (const grouping of STATEMENT_GROUPINGS)
          for (const opts of [
            { kind: "OPEN" as const },
            { kind: "ACTIVITY" as const, fromDay: "2026-10-01" },
          ]) {
            const s = statementSections(withIds, grouping, opts);
            const remainingCents = s.sections.reduce((n, x) => n + toCents(x.totals.remaining), 0);
            expect(fromCents(remainingCents)).toBe(s.totalDue);
            expect(s.totalDue).toBe(reader.openBalance);
            expect(s.overdue).toBe(reader.overdue);
            expect(s.sections.flatMap((x) => x.rows).length).toBe(withIds.length); // every row in exactly one section
          }
      }),
      { numRuns: 300 },
    );
  });
});

describe("statementSections: a row's columns foot, and an overpayment shows as credit (R-551 #3, R-557)", () => {
  const open = { kind: "OPEN" } as const;

  it("an overpaid row prints Paid = Original and Remaining 0; the excess is the row's and the statement's `overpaid`", () => {
    const s = statementSections(
      [
        row({ invoiceId: "over", total: 100, paid: 120, balance: 0 }),
        row({ invoiceId: "part", total: 50, paid: 20, balance: 30 }),
      ],
      "status",
      open,
    );
    const paid = s.sections.find((x) => x.key === "paid");
    expect(paid?.totals).toEqual({ original: 100, paid: 100, remaining: 0 });
    expect(paid?.rows[0]).toMatchObject({
      invoiceId: "over",
      paid: 120,
      paidShown: 100,
      overpaid: 20,
    });
    expect(s.sections.find((x) => x.key === "partly_paid")?.rows[0]).toMatchObject({
      paidShown: 20,
      overpaid: 0,
    });
    expect(s.overpaid).toBe(20);
    expect(s.totalDue).toBe(30); // the excess is credit, never subtracted from what is due (SA-1197)
    for (const x of s.sections)
      expect(toCents(x.totals.original) - toCents(x.totals.paid)).toBe(toCents(x.totals.remaining));
  });

  it("refuses a row whose columns do not foot: paid + balance above the total while open, or below it", () => {
    expect(() =>
      statementSections(
        [row({ invoiceId: "o", total: 100, paid: 30, balance: 80 })],
        "status",
        open,
      ),
    ).toThrow(/foot/);
    expect(() =>
      statementSections(
        [row({ invoiceId: "o", total: 100, paid: 10, balance: 80 })],
        "aging",
        open,
      ),
    ).toThrow(/foot/);
    expect(() =>
      statementSections(
        [row({ invoiceId: "o", total: 100, paid: 99.99, balance: 0 })],
        "status",
        open,
      ),
    ).toThrow(/foot/);
  });

  it("refuses an unknown kind, and a days-past-due that is not a number", () => {
    expect(() => statementSections([], "status", { kind: "FOO" as never })).toThrow(/kind/);
    expect(() =>
      statementSections([row({ invoiceId: "o", daysPastDue: Number.NaN })], "status", open),
    ).toThrow(/daysPastDue/);
    expect(() =>
      statementSections(
        [row({ invoiceId: "o", daysPastDue: Number.POSITIVE_INFINITY })],
        "aging",
        open,
      ),
    ).toThrow(/daysPastDue/);
  });

  it("ACTIVITY: a settled invoice issued before the period is Paid, never 'Open from before', in both groupings", () => {
    const rows = [
      row({ invoiceId: "old-paid", issueDay: "2026-09-02", total: 70, paid: 70, balance: 0 }),
      row({ invoiceId: "old-open", issueDay: "2026-09-03", total: 40, paid: 0, balance: 40 }),
    ];
    const activity = { kind: "ACTIVITY", fromDay: "2026-10-01" } as const;
    expect(
      statementSections(rows, "status", activity).sections.map((x) => [
        x.key,
        x.rows.map((r) => r.invoiceId),
      ]),
    ).toEqual([
      ["paid", ["old-paid"]],
      ["open_before", ["old-open"]],
    ]);
    expect(
      statementSections(rows, "aging", activity).sections.map((x) => [
        x.key,
        x.rows.map((r) => r.invoiceId),
      ]),
    ).toEqual([
      ["current", ["old-open"]],
      ["paid", ["old-paid"]],
    ]);
  });
});

describe("statementLedger (T8, R4): a restated opening, so every period foots by construction; never a plug", () => {
  // The period under test: March 2026. Every event carries the day it lands on the customer's account and today's
  // figures (W-1475 A4); a voided invoice or one back in an open order is not in the source at all (A2).
  const period = { fromDay: "2026-03-01", toDay: "2026-03-31" } as const;
  const events = [
    { kind: "invoice", amount: 300, day: "2026-02-10", ref: "INV-1" },
    { kind: "invoice", amount: 200, day: "2026-03-05", ref: "INV-2" },
    { kind: "payment", amount: 150, day: "2026-03-12", ref: "chk 1" },
    { kind: "credit", amount: 25, day: "2026-03-20", ref: "CN-1" },
  ] as const;

  const reasonOf = (fn: () => unknown): unknown => {
    try {
      fn();
    } catch (e) {
      return e instanceof StatementLedgerError ? e.reason : e;
    }
    return "no throw";
  };

  it("opening is the events before the period (300); charges 200, payments 150, credits 25 close at 325; no residual key", () => {
    const l = statementLedger({ ...period, closing: 325, events });
    expect(l).toEqual({
      opening: 300,
      charges: 200,
      payments: 150,
      credits: 25,
      adjustments: { returnedPayments: 0, writtenOff: 0, writeOffsTakenBack: 0, overpaid: 0 },
      closing: 325,
      lines: [
        {
          kind: "invoice",
          amount: 200,
          day: "2026-03-05",
          ref: "INV-2",
          signed: 200,
          balance: 500,
        },
        {
          kind: "payment",
          amount: 150,
          day: "2026-03-12",
          ref: "chk 1",
          signed: -150,
          balance: 350,
        },
        { kind: "credit", amount: 25, day: "2026-03-20", ref: "CN-1", signed: -25, balance: 325 },
      ],
    });
    expect(JSON.stringify(l)).not.toMatch(/residual|plug/i);
  });

  it("lines run in day order (charges before credits on a tie, else the caller's order); an event after the period is not on this statement", () => {
    const l = statementLedger({
      ...period,
      closing: 60,
      events: [
        { kind: "payment", amount: 40, day: "2026-03-09", ref: "b" },
        { kind: "invoice", amount: 100, day: "2026-03-02", ref: "a" },
        { kind: "invoice", amount: 5, day: "2026-03-09", ref: "c" },
        { kind: "payment", amount: 5, day: "2026-03-09", ref: "d" },
        { kind: "payment", amount: 60, day: "2026-04-01", ref: "april" },
      ],
    });
    expect(l.lines.map((x) => [x.ref, x.balance])).toEqual([
      ["a", 100],
      ["c", 105],
      ["b", 65],
      ["d", 60],
    ]);
    expect(l.opening).toBe(0);
  });

  it("R-613: a deposit listed before its invoice on the same day (B7) never prints a negative running balance", () => {
    // statementEventDay puts a deposit on its invoice's issue day; the caller lists the deposit first
    const l = statementLedger({
      ...period,
      closing: 70,
      events: [
        { kind: "payment", amount: 30, day: "2026-03-04", ref: "deposit" },
        { kind: "invoice", amount: 100, day: "2026-03-04", ref: "INV-7" },
      ],
    });
    // wrong value (caller order): ["deposit", -30] first
    expect(l.lines.map((x) => [x.ref, x.balance])).toEqual([
      ["INV-7", 100],
      ["deposit", 70],
    ]);
    expect(l.lines.every((x) => x.balance >= 0)).toBe(true);
  });

  describe("the shapes a dated ledger alone cannot carry all foot (R-551 MAJOR)", () => {
    it("void in the period: the voided invoice is out of the source, so it is out of the opening too (0 → 0)", () => {
      // INV-9 (100, issued 02-10) was voided on 03-15. The source today has no INV-9 at all.
      const l = statementLedger({ ...period, closing: 0, events: [] });
      expect(l).toMatchObject({ opening: 0, charges: 0, closing: 0, lines: [] });
    });

    it("void plus reissue: only the reissue is charged, on its own day (0 → 95)", () => {
      const l = statementLedger({
        ...period,
        closing: 95,
        events: [{ kind: "invoice", amount: 95, day: "2026-03-16", ref: "INV-10 (reissue)" }],
      });
      expect(l).toMatchObject({ opening: 0, charges: 95, closing: 95 });
    });

    it("reopen and edit 100 → 120: the invoice carries today's total on its issue day, so the opening is restated to 90", () => {
      const l = statementLedger({
        ...period,
        closing: 90,
        events: [
          { kind: "invoice", amount: 120, day: "2026-02-10" },
          { kind: "payment", amount: 30, day: "2026-02-20" },
        ],
      });
      expect(l).toMatchObject({ opening: 90, charges: 0, payments: 0, closing: 90, lines: [] });
    });

    it("dropped back to an open order (OTHER_DRAFT) in the period: out of the source, out of the opening (0 → 0)", () => {
      // Before: INV-11 (80, issued 02-12, nothing paid). It went back to an open order on 03-03.
      const l = statementLedger({
        ...period,
        closing: 40,
        events: [{ kind: "invoice", amount: 40, day: "2026-02-25", ref: "INV-12" }],
      });
      expect(l).toMatchObject({ opening: 40, closing: 40, lines: [] });
    });

    it("B7: a deposit taken before the invoice is issued lands on the issue day, inside the period with its invoice", () => {
      const day = statementEventDay("2026-02-20", "2026-03-04");
      expect(day).toBe("2026-03-04");
      expect(statementEventDay("2026-03-10", "2026-03-04")).toBe("2026-03-10");
      const l = statementLedger({
        ...period,
        closing: 150,
        events: [
          { kind: "invoice", amount: 200, day: "2026-03-04", ref: "INV-13" },
          { kind: "payment", amount: 50, day, ref: "deposit" },
        ],
      });
      expect(l).toMatchObject({ opening: 0, charges: 200, payments: 50, closing: 150 });
      // Dated on the day it was collected instead, the deposit alone would make the opening negative: refused, coded.
      expect(
        reasonOf(() =>
          statementLedger({
            ...period,
            closing: 150,
            events: [
              { kind: "invoice", amount: 200, day: "2026-03-04" },
              { kind: "payment", amount: 50, day: "2026-02-20" },
            ],
          }),
        ),
      ).toBe("negative_opening");
    });
  });

  it("a closing one cent off is a coded StatementLedgerError (mismatch) carrying both figures, never a plug line", () => {
    let caught: unknown;
    try {
      statementLedger({ ...period, closing: 325.01, events });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(StatementLedgerError);
    expect(caught).toMatchObject({ reason: "mismatch", expected: 325.01, computed: 325 });
  });

  it("a negative or non-number closing is a coded mismatch, not a bare RangeError", () => {
    expect(reasonOf(() => statementLedger({ ...period, closing: -1, events }))).toBe("mismatch");
    expect(reasonOf(() => statementLedger({ ...period, closing: Number.NaN, events }))).toBe(
      "mismatch",
    );
  });

  it("a negative opening is a coded StatementLedgerError (negative_opening) with the figure", () => {
    let caught: unknown;
    try {
      statementLedger({
        ...period,
        closing: 0,
        events: [{ kind: "payment", amount: 12.5, day: "2026-02-01" }],
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(StatementLedgerError);
    expect(caught).toMatchObject({ reason: "negative_opening", computed: -12.5 });
  });

  it("named adjustments: a returned payment, a write-off taken back and an overpayment add, a write-off subtracts; sums run in cents", () => {
    const d = "2026-03-02";
    const l = statementLedger({
      ...period,
      closing: 80.3,
      events: [
        { kind: "invoice", amount: 0.1, day: "2026-02-01" },
        { kind: "invoice", amount: 0.2, day: d },
        { kind: "invoice", amount: 30, day: d },
        { kind: "payment", amount: 45, day: d },
        { kind: "overpaid", amount: 15, day: d },
        { kind: "payment", amount: 70, day: d },
        { kind: "returned_payment", amount: 70, day: d },
        { kind: "invoice", amount: 80, day: d },
        { kind: "written_off", amount: 80, day: d },
        { kind: "write_off_taken_back", amount: 80, day: d },
      ],
    });
    expect(l.opening).toBe(0.1);
    expect(l.charges).toBe(110.2);
    expect(l.payments).toBe(115);
    expect(l.adjustments).toEqual({
      returnedPayments: 70,
      writtenOff: 80,
      writeOffsTakenBack: 80,
      overpaid: 15,
    });
    // one day: the charges (invoice, overpaid, returned payment) print first, then the credits (R-613)
    expect(l.lines.map((x) => x.balance)).toEqual([
      0.3, 30.3, 45.3, 115.3, 195.3, 275.3, 230.3, 160.3, 80.3,
    ]);
  });

  it("marked_paid subtracts like a write-off and counts in the write-off total", () => {
    const l = statementLedger({
      fromDay: "2026-03-01",
      toDay: "2026-03-31",
      closing: 0,
      events: [
        { kind: "invoice", amount: 40, day: "2026-03-02" },
        { kind: "marked_paid", amount: 40, day: "2026-03-02" },
      ],
    });
    expect(l.adjustments.writtenOff).toBe(40);
    expect(l.lines.map((x) => x.balance)).toEqual([40, 0]);
  });

  it("refuses a negative or non-number amount, an unknown line kind, a bad day and an inverted period", () => {
    const one = (e: Record<string, unknown>) =>
      statementLedger({ ...period, closing: 0, events: [{ day: "2026-03-02", ...e } as never] });
    expect(() => one({ kind: "payment", amount: -5 })).toThrow();
    expect(() => one({ kind: "payment", amount: Number.NaN })).toThrow();
    expect(() => one({ kind: "adjustment", amount: 1 })).toThrow(/kind/);
    expect(() => one({ kind: "payment", amount: 1, day: "2026-3-2" })).toThrow(/day/);
    expect(() =>
      statementLedger({ fromDay: "2026-03-31", toDay: "2026-03-01", closing: 0, events: [] }),
    ).toThrow(/after/);
    expect(() =>
      statementLedger({ fromDay: "", toDay: "2026-03-01", closing: 0, events: [] }),
    ).toThrow(/day/);
  });

  it("property: for any dated source and any period, it foots and the closing is the events up to the period's end", () => {
    const dayArb = fc
      .integer({ min: 0, max: 89 })
      .map((n) => new Date(Date.UTC(2026, 1, 1 + n)).toISOString().slice(0, 10));
    const sourceArb = fc.array(
      fc.record({
        invoice: fc.integer({ min: 1, max: 1_000_000 }),
        paidShare: fc.integer({ min: 0, max: 120 }),
        issue: dayArb,
        lag: fc.integer({ min: -20, max: 30 }),
      }),
      { maxLength: 25 },
    );
    fc.assert(
      fc.property(sourceArb, dayArb, dayArb, (source, a, b) => {
        const [fromDay, toDay] = a <= b ? [a, b] : [b, a];
        const ev: { kind: "invoice" | "payment" | "overpaid"; amount: number; day: string }[] = [];
        for (const s of source) {
          const paid = Math.floor((s.invoice * s.paidShare) / 100);
          const collected = new Date(Date.parse(`${s.issue}T00:00:00Z`) + s.lag * 86_400_000)
            .toISOString()
            .slice(0, 10);
          const day = statementEventDay(collected, s.issue);
          ev.push({ kind: "invoice", amount: fromCents(s.invoice), day: s.issue });
          if (paid > 0) ev.push({ kind: "payment", amount: fromCents(paid), day });
          if (paid > s.invoice)
            ev.push({ kind: "overpaid", amount: fromCents(paid - s.invoice), day });
        }
        const sign = { invoice: 1, payment: -1, overpaid: 1 } as const;
        const closingCents = ev
          .filter((e) => e.day <= toDay)
          .reduce((n, e) => n + sign[e.kind] * toCents(e.amount), 0);
        const l = statementLedger({ fromDay, toDay, closing: fromCents(closingCents), events: ev });
        expect(l.closing).toBe(fromCents(closingCents));
        expect(l.opening).toBeGreaterThanOrEqual(0);
      }),
      { numRuns: 300 },
    );
  });
});
