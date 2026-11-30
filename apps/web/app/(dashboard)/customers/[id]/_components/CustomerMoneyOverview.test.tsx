import * as React from "react";
import { render, screen, within } from "@testing-library/react";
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
  advanceBalance: 25,
  dueSoon: { count: 2, balance: 410.5, nextDueDate: "2026-12-03", windowDays: 7 },
} as unknown as CustomerStatement;

const renderIt = (s: CustomerStatement | undefined, failed = false, onView = jest.fn()) =>
  render(
    <CustomerMoneyOverview
      customerId="c1"
      statement={s}
      statementFailed={failed}
      onViewInvoices={onView}
    />,
  );

beforeEach(() => {
  terms = { state: "ready", value: null };
});

describe("CustomerMoneyOverview", () => {
  it("T5: shows the server's figures and the due-soon and credit captions", () => {
    renderIt(statement);
    expect(screen.getByText("Money")).toBeInTheDocument();
    expect(screen.getByText("$1,200.00")).toBeInTheDocument();
    expect(screen.getByText("$300.00")).toBeInTheDocument();
    expect(screen.getByText("Due in the next 7 days")).toBeInTheDocument();
    expect(screen.getByText("$410.50")).toBeInTheDocument();
    expect(screen.getByText(/2 invoices/)).toBeInTheDocument();
    expect(screen.getByText(new RegExp(fmtCalendarDate("2026-12-03")))).toBeInTheDocument();
    expect(screen.getByText("$75.00")).toBeInTheDocument();
    expect(screen.getByText(/Credit notes \$50\.00/)).toBeInTheDocument();
    expect(screen.getByText(/Advances \$25\.00/)).toBeInTheDocument();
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
      />,
    );
    expect(screen.queryByText("Nothing due")).toBeNull();
    const tile = screen.getByText("Due soon").closest("div")!;
    expect(within(tile).getAllByText("—")).toHaveLength(2);
  });
});
