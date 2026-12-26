import * as React from "react";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { CustomerStatement } from "@/lib/api/customers";
import { fmtCalendarDate } from "@/lib/formatting";
import { CustomerMoneyOverview } from "./CustomerMoneyOverview";

/**
 * W-1467: the customer Profile tab's one "Money" card. Every figure is the server's, read through statementMoney:
 * a failed or loading statement is "—", never $0.00. Terms come from the counter-credit view's own read state.
 */
type Terms = { state: "loading" | "failed" } | { state: "ready"; value: unknown };
let terms: Terms = { state: "ready", value: null };
jest.mock("@/lib/api/counter-customer-credit", () => ({
  useCounterCustomerCredit: () => ({ view: { terms }, retryCredit: jest.fn() }),
}));
jest.mock("@/components/account-statement/OpenBalanceButton", () => ({
  OpenBalanceButton: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));

const statement = {
  outstandingAmount: 1200,
  overdueAmount: 300,
  creditTotal: 75,
  availableCredit: 50,
  noteReturnCredit: 30,
  noteOtherAdjustments: 20,
  advanceBalance: 25,
  advancesFromOverpayment: 20,
  advancesPrepaid: 5,
  dueSoon: { count: 2, balance: 410.5, nextDueDate: "2026-12-03", windowDays: 7 },
  lifetimeInvoiced: 5400,
  lifetimeReceived: 4200,
  transactions: Array.from({ length: 7 }, (_, i) => ({
    id: i === 0 ? "inv-1" : `tx-${i}`,
    date: "2026-11-20T12:00:00.000Z",
    type: i === 0 ? "INVOICE" : "CREDIT_NOTE",
    description: `Row ${i}`,
    amount: 10 + i,
    runningBalance: 0,
  })),
} as unknown as CustomerStatement;

const renderIt = (
  s: CustomerStatement | undefined,
  failed = false,
  onView = jest.fn(),
  onBilling = jest.fn(),
) =>
  render(
    <CustomerMoneyOverview
      customerId="c1"
      statement={s}
      statementFailed={failed}
      onViewInvoices={onView}
      onViewBilling={onBilling}
    />,
  );

beforeEach(() => {
  terms = { state: "ready", value: null };
});

describe("CustomerMoneyOverview: Refund next to Total credit (SA-1552 PR5)", () => {
  const withRefund = (s: CustomerStatement | undefined, onRefund?: () => void) =>
    render(
      <CustomerMoneyOverview
        customerId="c1"
        statement={s}
        statementFailed={false}
        onViewInvoices={jest.fn()}
        onViewBilling={jest.fn()}
        refund={onRefund ? { label: "Refund", onClick: onRefund, memoNote: false } : undefined}
      />,
    );

  it("shows Refund when the person may refund and there is credit, and clicking calls it once", async () => {
    const onRefund = jest.fn();
    withRefund(statement, onRefund);
    await userEvent.click(screen.getByRole("button", { name: "Refund" }));
    expect(onRefund).toHaveBeenCalledTimes(1);
  });

  it("no Refund for someone who may not, with no credit, or while the statement has not loaded", () => {
    withRefund(statement);
    expect(screen.queryByRole("button", { name: "Refund" })).toBeNull();
    cleanup();
    withRefund({ ...statement, creditTotal: 0 }, jest.fn());
    expect(screen.queryByRole("button", { name: "Refund" })).toBeNull();
    cleanup();
    withRefund(undefined, jest.fn());
    expect(screen.queryByRole("button", { name: "Refund" })).toBeNull();
  });
});

describe("CustomerMoneyOverview", () => {
  it("T5: shows the server's figures and the due-soon and credit captions", () => {
    renderIt(statement);
    expect(screen.getByText("Money")).toBeInTheDocument();
    expect(screen.getByText("$1,200.00")).toBeInTheDocument();
    expect(screen.getByText("$300.00")).toBeInTheDocument();
    expect(screen.getByText("Due within 7 days")).toBeInTheDocument();
    expect(screen.getByText("$410.50")).toBeInTheDocument();
    expect(screen.getByText(/2 invoices/)).toBeInTheDocument();
    expect(screen.getByText(new RegExp(fmtCalendarDate("2026-12-03")))).toBeInTheDocument();
    expect(screen.getByText("$75.00")).toBeInTheDocument();
    expect(screen.getByText(/Credit from returns \$30\.00/)).toBeInTheDocument();
  });

  it("B4 (W-1473 C5): the credit tile shows the server's four buckets, which add up to its total", () => {
    renderIt(statement);
    const tile = screen.getByText("Total credit").closest("div")!;
    expect(within(tile).getByText("$75.00")).toBeInTheDocument();
    expect(within(tile).getByText(/Credit from returns \$30\.00/)).toBeInTheDocument();
    expect(within(tile).getByText(/Other adjustments \$20\.00/)).toBeInTheDocument();
    expect(within(tile).getByText(/Kept from overpayments \$20\.00/)).toBeInTheDocument();
    expect(within(tile).getByText(/Paid in advance \$5\.00/)).toBeInTheDocument();
  });

  it("B4: a zero bucket reads $0.00, never hidden", () => {
    renderIt({
      ...statement,
      creditTotal: 50,
      advanceBalance: 0,
      advancesFromOverpayment: 0,
      advancesPrepaid: 0,
    } as CustomerStatement);
    const tile = screen.getByText("Total credit").closest("div")!;
    expect(within(tile).getByText(/Kept from overpayments \$0\.00/)).toBeInTheDocument();
    expect(within(tile).getByText(/Paid in advance \$0\.00/)).toBeInTheDocument();
  });

  it("B4: an older API without the buckets reads an em dash for them, never $0.00", () => {
    const {
      advancesFromOverpayment: _a,
      advancesPrepaid: _b,
      noteReturnCredit: _c,
      noteOtherAdjustments: _d,
      ...old
    } = statement as any;
    renderIt(old as CustomerStatement);
    const tile = screen.getByText("Total credit").closest("div")!;
    expect(within(tile).getByText(/Kept from overpayments —/)).toBeInTheDocument();
    expect(within(tile).getByText(/Paid in advance —/)).toBeInTheDocument();
    expect(within(tile).getByText(/Credit from returns —/)).toBeInTheDocument();
    expect(within(tile).getByText(/Other adjustments —/)).toBeInTheDocument();
  });

  it("B5 (ruling B): a frozen amount above 0 shows its own line, apart from the three buckets", () => {
    renderIt({ ...statement, frozenByBouncedCheck: 300 } as CustomerStatement);
    const tile = screen.getByText("Total credit").closest("div")!;
    const line = within(tile).getByTestId("credit-frozen");
    expect(line).toHaveTextContent(/^Frozen: check returned \$300\.00$/);
    expect(within(tile).getByText("$75.00")).toBeInTheDocument();
  });

  it("B5: no frozen line at 0", () => {
    renderIt({ ...statement, frozenByBouncedCheck: 0 } as CustomerStatement);
    expect(screen.queryByTestId("credit-frozen")).toBeNull();
    expect(screen.queryByText(/Frozen: check returned/)).toBeNull();
  });

  it("B5: no frozen line on an older API without the field", () => {
    renderIt(statement);
    expect(screen.queryByTestId("credit-frozen")).toBeNull();
  });

  it("B4: the component does no arithmetic at all, so it never adds or nets money figures (static)", () => {
    const src = require("fs")
      .readFileSync(require("path").join(__dirname, "CustomerMoneyOverview.tsx"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|\s)\/\/.*$/gm, "$1")
      .replace(/^import \* as \w+ from .*$/gm, "");
    // Prettier spaces every binary operator, so a sum or a difference shows as " + " or " - ".
    expect(src).not.toMatch(/\s[-+*/]\s|[-+*/]=|\+\+|--(?![\w-])|\.reduce\(|Math\.(?!abs\b)/);
  });

  it("T5: View invoices on the Overdue tile calls onViewInvoices", async () => {
    const onView = jest.fn();
    renderIt(statement, false, onView);
    const tile = screen.getByText("Overdue").closest("div")!;
    await userEvent.click(within(tile).getByRole("button", { name: /View invoices/ }));
    expect(onView).toHaveBeenCalledTimes(1);
  });

  it("T6: own terms, the marked business default, or Not set", () => {
    terms = { state: "ready", value: { text: "Net 15", isDefault: false } };
    const { rerender } = renderIt(statement);
    expect(screen.getByText("Net 15")).toBeInTheDocument();
    expect(screen.queryByText(/business default/)).toBeNull();

    terms = { state: "ready", value: { text: "Net 30", isDefault: true } };
    rerender(
      <CustomerMoneyOverview
        customerId="c1"
        statement={statement}
        statementFailed={false}
        onViewInvoices={jest.fn()}
        onViewBilling={jest.fn()}
      />,
    );
    expect(screen.getByText("Net 30")).toBeInTheDocument();
    expect(screen.getByText(/business default/)).toBeInTheDocument();

    terms = { state: "ready", value: null };
    rerender(
      <CustomerMoneyOverview
        customerId="c1"
        statement={statement}
        statementFailed={false}
        onViewInvoices={jest.fn()}
        onViewBilling={jest.fn()}
      />,
    );
    expect(screen.getByText("Not set")).toBeInTheDocument();
  });

  it("T7: a failed statement is an em dash on every figure, never $0.00", () => {
    terms = { state: "failed" };
    renderIt(undefined, true);
    expect(screen.queryByText(/\$0\.00/)).toBeNull();
    expect(screen.queryByText(/\$/)).toBeNull();
    expect(screen.getAllByText("—").length).toBeGreaterThanOrEqual(5);
  });

  it("T8: nothing due reads Nothing due; an older API without dueSoon reads an em dash", () => {
    const { rerender } = renderIt({
      ...statement,
      dueSoon: { count: 0, balance: 0, nextDueDate: null, windowDays: 7 },
    } as CustomerStatement);
    expect(screen.getByText("Nothing due")).toBeInTheDocument();

    rerender(
      <CustomerMoneyOverview
        customerId="c1"
        statement={{ ...statement, dueSoon: undefined } as CustomerStatement}
        statementFailed={false}
        onViewInvoices={jest.fn()}
        onViewBilling={jest.fn()}
      />,
    );
    expect(screen.queryByText("Nothing due")).toBeNull();
    const tile = screen.getByText("Due soon").closest("div")!;
    expect(within(tile).getAllByText("—")).toHaveLength(2);
  });

  it("T9: shows lifetime invoiced and payments received from the server", () => {
    renderIt(statement);
    const invoiced = screen.getByText("Total invoiced").closest("div")!;
    expect(within(invoiced).getByText("$5,400.00")).toBeInTheDocument();
    const received = screen.getByText("Payments received").closest("div")!;
    expect(within(received).getByText("$4,200.00")).toBeInTheDocument();
  });

  it("T10: recent transactions shows the newest 5, links invoices, and View all in Billing", async () => {
    const onBilling = jest.fn();
    renderIt(statement, false, jest.fn(), onBilling);
    const list = screen.getByRole("list", { name: "Recent transactions" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(5);
    expect(rows[0]).toHaveTextContent("Row 0");
    expect(rows[0]).toHaveTextContent("$10.00");
    expect(within(rows[0]).getByRole("link")).toHaveAttribute("href", "/invoices/inv-1");
    expect(within(rows[1]).queryByRole("link")).toBeNull();
    expect(screen.queryByText("Row 5")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "View all in Billing" }));
    expect(onBilling).toHaveBeenCalledTimes(1);
  });

  it("T11: no transactions reads No transactions yet", () => {
    renderIt({ ...statement, transactions: [] } as CustomerStatement);
    expect(screen.getByText("No transactions yet")).toBeInTheDocument();
  });

  it("T12: a failed statement reads an em dash for the totals and the recent list", () => {
    renderIt(undefined, true);
    for (const label of ["Total invoiced", "Payments received"]) {
      const tile = screen.getByText(label).closest("div")!;
      expect(within(tile).getByText("—")).toBeInTheDocument();
    }
    expect(screen.queryByText("No transactions yet")).toBeNull();
    expect(screen.queryByRole("list", { name: "Recent transactions" })).toBeNull();
  });
});

describe("CustomerMoneyOverview: a void row is not money owed (W-2862)", () => {
  it("says Void and strikes the amount", () => {
    renderIt({
      ...statement,
      transactions: [{ ...statement.transactions[0], amount: 99, status: "VOID" }],
    });
    const item = within(screen.getByRole("list", { name: "Recent transactions" })).getByRole(
      "listitem",
    );
    expect(item).toHaveTextContent("Void");
    expect(within(item).getByText("$99.00")).toHaveClass("line-through");
  });
});

describe("CustomerMoneyOverview: invoice numbers are whole on a phone (W-2964)", () => {
  // jsdom has no layout, so this pins the classes: at 390 px the ellipsis turned every number into the same
  // "Invoice #INV-20...". Below sm the text wraps instead; from sm up it is the one line it was.
  it("a recent transaction's text wraps below sm and is cut only from sm up", () => {
    renderIt({
      ...statement,
      transactions: ["Invoice #INV-2026-000123", "Invoice #INV-2026-000124"].map(
        (description, i) => ({
          ...statement.transactions[0],
          id: `inv-${i}`,
          description,
        }),
      ),
    });
    for (const name of ["Invoice #INV-2026-000123", "Invoice #INV-2026-000124"]) {
      const classes = screen.getByRole("link", { name }).parentElement!.className.split(/\s+/);
      expect(classes).not.toContain("truncate");
      expect(classes).toEqual(expect.arrayContaining(["max-sm:break-words", "sm:truncate"]));
    }
  });
});
