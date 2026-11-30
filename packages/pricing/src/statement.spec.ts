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
  StatementLedgerMismatchError,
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
    });
  });

  it("B5: a delivered draft sits in Unpaid (even part-paid after a reopen), and is never overdue", () => {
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
      ["unpaid", ["draft", "late"]],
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

describe("statementLedger (T8, R4): opening + movements = closing, or it throws; never a plug", () => {
  const events = [
    { kind: "invoice", amount: 200, ref: "INV-2" },
    { kind: "payment", amount: 150, ref: "chk 1" },
    { kind: "credit", amount: 25, ref: "CN-1" },
  ] as const;

  it("opening 300, charges 200, payments 150, credits 25 close at 325, with a running balance and no residual key", () => {
    const l = statementLedger({ opening: 300, closing: 325, events });
    expect(l).toEqual({
      opening: 300,
      charges: 200,
      payments: 150,
      credits: 25,
      adjustments: { returnedPayments: 0, writtenOff: 0, overpaid: 0 },
      closing: 325,
      lines: [
        { kind: "invoice", amount: 200, ref: "INV-2", signed: 200, balance: 500 },
        { kind: "payment", amount: 150, ref: "chk 1", signed: -150, balance: 350 },
        { kind: "credit", amount: 25, ref: "CN-1", signed: -25, balance: 325 },
      ],
    });
    expect(Object.keys(l)).not.toContain("adjustments_residual");
    expect(JSON.stringify(l)).not.toMatch(/residual|plug/i);
  });

  it("a closing one cent off throws a StatementLedgerMismatchError carrying both figures", () => {
    let caught: unknown;
    try {
      statementLedger({ opening: 300, closing: 325.01, events });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(StatementLedgerMismatchError);
    expect(caught).toMatchObject({ closing: 325.01, computed: 325 });
  });

  it("named adjustments: a returned payment and an overpayment add, a write-off subtracts; sums run in cents", () => {
    const l = statementLedger({
      opening: 0.1,
      closing: 0.3,
      events: [
        { kind: "invoice", amount: 0.2 },
        { kind: "invoice", amount: 30 },
        { kind: "payment", amount: 45 },
        { kind: "overpaid", amount: 15 },
        { kind: "payment", amount: 70 },
        { kind: "returned_payment", amount: 70 },
        { kind: "invoice", amount: 80 },
        { kind: "written_off", amount: 80 },
      ],
    });
    expect(l.charges).toBe(110.2);
    expect(l.payments).toBe(115);
    expect(l.adjustments).toEqual({ returnedPayments: 70, writtenOff: 80, overpaid: 15 });
    expect(l.lines.map((x) => x.balance)).toEqual([0.3, 30.3, -14.7, 0.3, -69.7, 0.3, 80.3, 0.3]);
  });

  it("refuses a negative or non-number amount and an unknown line kind", () => {
    expect(() =>
      statementLedger({ opening: 0, closing: 0, events: [{ kind: "payment", amount: -5 }] }),
    ).toThrow();
    expect(() =>
      statementLedger({
        opening: 0,
        closing: 0,
        events: [{ kind: "payment", amount: Number.NaN }],
      }),
    ).toThrow();
    expect(() =>
      statementLedger({
        opening: 0,
        closing: 0,
        events: [{ kind: "adjustment" as never, amount: 1 }],
      }),
    ).toThrow(/kind/);
  });
});
