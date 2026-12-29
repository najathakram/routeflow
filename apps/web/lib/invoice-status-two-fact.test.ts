import { readFileSync } from "fs";
import { join } from "path";
import {
  INVOICE_STATUS_LABEL,
  INVOICE_STATUS_VALUES,
  invoiceTwoFactView,
  type InvoiceTwoFactInput,
} from "@routeflow/types";

/**
 * W-1470 PR-3: the two-fact invoice status (SA-1554, SA-B; words and tone SA-C 7281812566).
 * - Fact 1, the payment state: from the server's balanceDue against total, never from the cash-only paidAmount. A
 *   stored OVERDUE never hides Partial and reads as Sent when nothing is confirmed.
 * - Fact 2, the time: only while the state is open and money is owed. Overdue comes ONLY from the server's isOverdue;
 *   the tenant day gives the counts and "due today / due in N", and never makes an overdue on its own.
 * The wrong value master's `invoiceStatusView` gives is in brackets.
 */
const TODAY = "2026-11-30";
const base: InvoiceTwoFactInput = {
  emailed: true,
  status: "SENT",
  total: 100,
  balanceDue: 100,
  isOverdue: false,
  dueDate: "2026-12-03T00:00:00.000Z",
  tenantDay: TODAY,
};
const view = (over: Partial<InvoiceTwoFactInput>) => invoiceTwoFactView({ ...base, ...over });
const pick = (over: Partial<InvoiceTwoFactInput>) => {
  const v = view(over);
  return { label: v.label, tone: v.tone };
};

describe("SA-1554 reds (master's invoiceStatusView in brackets)", () => {
  it("red 1: stored OVERDUE, part paid, server overdue 5 days → Partial · Overdue by 5 days [Overdue by 5 days]", () => {
    expect(
      pick({ status: "OVERDUE", balanceDue: 40, isOverdue: true, dueDate: "2026-11-25" }),
    ).toEqual({ label: "Partial · Overdue by 5 days", tone: "danger" });
  });

  it("red 2: stored OVERDUE, nothing confirmed, server overdue → Sent · Overdue by 2 days [Overdue by 2 days]", () => {
    expect(pick({ status: "OVERDUE", isOverdue: true, dueDate: "2026-11-28" })).toEqual({
      label: "Sent · Overdue by 2 days",
      tone: "danger",
    });
  });

  it("red 3: stored OVERDUE but the server says not overdue (due date moved out) → Sent · Due in 3 days [Overdue]", () => {
    expect(pick({ status: "OVERDUE", isOverdue: false, dueDate: "2026-12-03" })).toEqual({
      label: "Sent · Due in 3 days",
      tone: "info",
    });
  });

  it("red 4: a credit-only part settlement (no cash) is Partial: the state reads balanceDue, not paidAmount", () => {
    const v = invoiceTwoFactView({
      ...base,
      balanceDue: 70,
      // A read also carries the cash figure; the helper must ignore it.
      ...({ paidAmount: 0 } as object),
    } as InvoiceTwoFactInput);
    expect({ state: v.state, label: v.label }).toEqual({
      state: "PARTIAL",
      label: "Partial · Due in 3 days",
    });
  });

  it("red 4 (static): the helper never names paidAmount", () => {
    const src = readFileSync(
      join(__dirname, "..", "..", "..", "packages", "types", "invoice-status-two-fact.ts"),
      "utf8",
    );
    expect(src.match(/paidAmount/g) ?? []).toEqual([]);
  });

  it("red 5: paid in substance (balance 0) while stored SENT, past due → Sent with no time fact", () => {
    const v = view({ balanceDue: 0, isOverdue: false, dueDate: "2026-11-20" });
    expect({ state: v.state, time: v.time, label: v.label }).toEqual({
      state: "SENT",
      time: null,
      label: "Sent",
    });
  });

  it("red c1a: stored PARTIAL, nothing confirmed (payment voided after the write), server overdue → Sent · Overdue by 2 days [Partial · …]", () => {
    expect(pick({ status: "PARTIAL", isOverdue: true, dueDate: "2026-11-28" })).toEqual({
      label: "Sent · Overdue by 2 days",
      tone: "danger",
    });
  });

  it("red c1b: stored PARTIAL, nothing confirmed, not overdue → Sent · Due in 3 days [Partial · …]", () => {
    expect(pick({ status: "PARTIAL", isOverdue: false, dueDate: "2026-12-03" })).toEqual({
      label: "Sent · Due in 3 days",
      tone: "info",
    });
  });

  it("red 6: the client's day says past due but the server says not overdue → no time fact, never Overdue", () => {
    const v = view({ isOverdue: false, dueDate: "2026-11-29" });
    expect({ time: v.time, label: v.label, tone: v.tone }).toEqual({
      time: null,
      label: "Sent",
      tone: "info",
    });
  });
});

describe("fact 1: the payment state (SA-1554 rule 2)", () => {
  it.each([
    // status, balanceDue, state
    ["SENT", 100, "SENT"],
    ["VIEWED", 100, "VIEWED"],
    ["OVERDUE", 100, "SENT"],
    ["PARTIAL", 100, "SENT"], // nothing confirmed on a stored PARTIAL reads Sent (SA-1554 c1, 7290158049)
    ["PARTIAL", 120, "SENT"], // owes more than the total (total raised after the write): still Sent
    ["SENT", 40, "PARTIAL"],
    ["VIEWED", 40, "PARTIAL"],
    ["OVERDUE", 40, "PARTIAL"],
    ["PARTIAL", 40, "PARTIAL"],
    ["SENT", 0, "SENT"],
    ["OVERDUE", 0, "SENT"],
    ["PARTIAL", 0, "PARTIAL"],
    ["DRAFT", 40, "DRAFT"],
    ["PAID", 40, "PAID"],
    ["VOID", 40, "VOID"],
    ["WRITTEN_OFF", 40, "WRITTEN_OFF"],
  ] as const)("stored %s with balance %s of 100 reads %s", (status, balanceDue, state) => {
    expect(view({ status, balanceDue }).state).toBe(state);
  });

  it("never reads Paid from a zero balance: the status writer owns PAID", () => {
    for (const status of ["SENT", "VIEWED", "PARTIAL", "OVERDUE"])
      expect({ status, state: view({ status, balanceDue: 0 }).state }).not.toEqual({
        status,
        state: "PAID",
      });
  });

  it("the state word is the shared staff word", () => {
    for (const status of INVOICE_STATUS_VALUES) {
      const v = view({ status, balanceDue: 100, dueDate: null, emailed: false });
      expect({ status, word: v.stateLabel }).toEqual({
        status,
        word: INVOICE_STATUS_LABEL[v.state as keyof typeof INVOICE_STATUS_LABEL],
      });
    }
  });

  it("figures served as strings compare the same as numbers", () => {
    expect(view({ total: "100.00", balanceDue: "40.00" }).state).toBe("PARTIAL");
    expect(view({ total: "100.00", balanceDue: "100.00" }).state).toBe("SENT");
  });
});

describe("fact 2: the time (SA-1554 rule 3, SA-C words)", () => {
  it.each([
    [true, "2026-11-29", "Sent · Overdue by 1 day", "danger"],
    [true, "2026-11-20", "Sent · Overdue by 10 days", "danger"],
    [false, "2026-11-30", "Sent · Due today", "warning"],
    [false, "2026-12-01", "Sent · Due in 1 day", "info"],
    [false, "2026-12-05", "Sent · Due in 5 days", "info"],
  ] as const)("isOverdue %s, due %s → %s (%s)", (isOverdue, dueDate, label, tone) => {
    expect(pick({ isOverdue, dueDate })).toEqual({ label, tone });
  });

  it("Partial keeps its amber when due later, turns red when overdue", () => {
    expect(pick({ balanceDue: 40, dueDate: "2026-12-05" })).toEqual({
      label: "Partial · Due in 5 days",
      tone: "warning",
    });
    expect(pick({ balanceDue: 40, isOverdue: true, dueDate: "2026-11-28" })).toEqual({
      label: "Partial · Overdue by 2 days",
      tone: "danger",
    });
  });

  it("tenant day unknown: overdue is the bare word; due today / due in N are not shown", () => {
    expect(pick({ tenantDay: null, isOverdue: true, dueDate: "2026-11-20" })).toEqual({
      label: "Sent · Overdue",
      tone: "danger",
    });
    expect(pick({ tenantDay: null, isOverdue: false, dueDate: "2026-11-30" })).toEqual({
      label: "Sent",
      tone: "info",
    });
  });

  it("server overdue on the due day itself (the day edge) is the bare overdue word, never 'by 0 days'", () => {
    expect(view({ isOverdue: true, dueDate: TODAY }).label).toBe("Sent · Overdue");
  });

  it("R-854: nothing owed on an open invoice due later shows no time fact, never 'Due in 3 days'", () => {
    expect(pick({ balanceDue: 0, dueDate: "2026-12-03" })).toEqual({ label: "Sent", tone: "info" });
  });

  it("R-854: the server says overdue while the tenant day is before the due date → the bare word, never a negative count", () => {
    const v = view({ isOverdue: true, dueDate: "2026-12-03" });
    expect({ label: v.label, time: v.time }).toEqual({
      label: "Sent · Overdue",
      time: { kind: "overdue", days: null },
    });
  });

  it("no due date: the state alone", () => {
    expect(pick({ dueDate: null, isOverdue: false })).toEqual({ label: "Sent", tone: "info" });
  });

  it("settled states never carry a time fact, whatever the flag and day", () => {
    for (const status of ["DRAFT", "PAID", "VOID", "WRITTEN_OFF"]) {
      const v = view({ status, isOverdue: true, dueDate: "2026-11-01" });
      expect({ status, time: v.time, label: v.label }).toEqual({
        status,
        time: null,
        label: INVOICE_STATUS_LABEL[status as keyof typeof INVOICE_STATUS_LABEL],
      });
    }
  });
});

describe("tone and the accessible name (SA-C §2, §3)", () => {
  it("Void is grey, never red, even past due", () => {
    const v = view({ status: "VOID", isOverdue: true, dueDate: "2026-11-01" });
    expect(v.tone).not.toBe("danger");
    expect(["muted", "neutral"]).toContain(v.tone);
  });

  it("Paid is success; Draft neutral; Written off stone", () => {
    expect(view({ status: "PAID" }).tone).toBe("success");
    expect(view({ status: "DRAFT" }).tone).toBe("neutral");
    expect(view({ status: "WRITTEN_OFF" }).tone).toBe("stone");
  });

  it("the accessible name reads both facts as one phrase", () => {
    expect(view({ isOverdue: true, dueDate: "2026-11-28" }).ariaLabel).toBe(
      "Sent, overdue by 2 days",
    );
    expect(view({ balanceDue: 40, dueDate: TODAY }).ariaLabel).toBe("Partial, due today");
    expect(view({ status: "PAID" }).ariaLabel).toBe("Paid");
  });

  it("a status this build does not know shows as given, neutral, with no time fact", () => {
    const v = view({ status: "SOMETHING_NEW", isOverdue: true, dueDate: "2026-11-01" });
    expect({ label: v.label, tone: v.tone, time: v.time }).toEqual({
      label: "SOMETHING_NEW",
      tone: "neutral",
      time: null,
    });
  });
});

describe("red 9: the inputs are required in the type", () => {
  it("a read without isOverdue or balanceDue does not compile into the two-fact view", () => {
    const { isOverdue: _o, ...noFlag } = base;
    const { balanceDue: _b, ...noBalance } = base;
    // @ts-expect-error isOverdue is required (SA-1554 rule 1)
    expect(() => invoiceTwoFactView(noFlag)).not.toThrow();
    // @ts-expect-error balanceDue is required (SA-1554 rule 1)
    expect(() => invoiceTwoFactView(noBalance)).not.toThrow();
  });
});
