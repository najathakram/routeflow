import userEvent from "@testing-library/user-event";
import type { AccountStatement } from "@routeflow/types";
import { renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { OpenBalanceButton } from "./OpenBalanceButton";

/** W-1990: the statement sheet's controls; Print and Email take the options the sheet shows. */
const mockGet = jest.fn();
const mockPost = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: (...a: unknown[]) => mockGet(...a), post: (...a: unknown[]) => mockPost(...a) },
}));
jest.mock("@/lib/api/account-statement", () => ({
  ...jest.requireActual("@/lib/api/account-statement"),
  useMayOpenStatement: () => true,
}));

const base = {
  asOf: "2026-10-31",
  customer: { id: "c1", businessName: "Acme Wholesale" },
  emailOnFile: "ap@acme.test",
  openBalance: 120,
  overdue: 0,
  creditAvailable: 0,
  afterCredit: 0,
  waitingToClear: 0,
  openInvoices: [],
  recentPayments: [],
  recentPaymentsTruncated: false,
  credits: [],
} satisfies AccountStatement;

const activity: AccountStatement = {
  ...base,
  statement: {
    kind: "ACTIVITY",
    from: "2026-10-01",
    to: "2026-10-31",
    grouping: "status",
    totalDue: 50,
    overdue: 0,
    overpaid: 0,
    ledger: {
      opening: 10,
      closing: 50,
      charges: 60,
      payments: 20,
      credits: 0,
      adjustments: { returnedPayments: 0, writtenOff: 0, writeOffsTakenBack: 0, overpaid: 0 },
    },
    sections: [
      {
        key: "unpaid",
        rows: [
          {
            invoiceId: "i1",
            invoiceNumber: "INV-1",
            dueDay: null,
            total: 60,
            paidShown: 10,
            balance: 50,
          },
        ],
        totals: { original: 60, paid: 10, remaining: 50 },
      },
    ],
  },
};

let shownActivity: AccountStatement = activity;
let refuse: { code: string; message: string } | null = null;
beforeEach(() => {
  refuse = null;
  shownActivity = activity;
  mockGet.mockReset();
  mockPost.mockReset();
  mockPost.mockResolvedValue({ data: { success: true, sentTo: "ap@acme.test" } });
  mockGet.mockImplementation((url: string, cfg?: { params?: { kind?: string } }) => {
    if (url === "/customers/c1/account-statement") {
      if (refuse) return Promise.reject({ response: { status: 400, data: refuse } });
      return Promise.resolve({ data: cfg?.params?.kind === "ACTIVITY" ? shownActivity : base });
    }
    return Promise.resolve({ data: { url: "https://x.test/s.pdf" } });
  });
});

const openSheet = async () => {
  const user = userEvent.setup();
  renderWithProviders(<OpenBalanceButton customerId="c1">$120.00</OpenBalanceButton>);
  await user.click(screen.getByTestId("open-balance-button"));
  await screen.findByTestId("account-statement-body");
  return user;
};

describe("statement controls", () => {
  it("opens as today's open balance with no options and no reset link", async () => {
    await openSheet();
    expect(mockGet).toHaveBeenCalledWith("/customers/c1/account-statement");
    expect(screen.queryByTestId("statement-reset")).toBeNull();
  });

  it("W-3827: a period's statement names the customer with the number", async () => {
    const customer = { ...activity.customer, customerNumber: "1001" };
    shownActivity = { ...activity, customer };
    const user = await openSheet();
    await user.click(screen.getByRole("button", { name: "Activity" }));
    expect(await screen.findByTestId("account-statement-view")).toHaveTextContent(
      `${customer.businessName} · #1001 · `,
    );
  });

  it("Activity reads with its kind, shows the server's totals, and Email and Print send the same options", async () => {
    const user = await openSheet();
    await user.click(screen.getByRole("button", { name: "Activity" }));
    const view = await screen.findByTestId("account-statement-view");
    expect(mockGet).toHaveBeenCalledWith("/customers/c1/account-statement", {
      params: { kind: "ACTIVITY" },
    });
    expect(within(view).getByTestId("section-totals")).toHaveTextContent("$50.00");
    expect(screen.getByLabelText("From")).toHaveValue("2026-10-01");

    await user.click(screen.getByTestId("statement-print"));
    await waitFor(() =>
      expect(mockGet).toHaveBeenCalledWith("/customers/c1/account-statement/pdf", {
        params: { kind: "ACTIVITY" },
      }),
    );
    await user.click(screen.getByTestId("statement-email"));
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() =>
      expect(mockPost).toHaveBeenCalledWith("/customers/c1/account-statement/email", {
        email: "ap@acme.test",
        kind: "ACTIVITY",
      }),
    );
  });

  it("a day after today is refused in the field and nothing is sent for it", async () => {
    const user = await openSheet();
    mockGet.mockClear();
    const asOf = screen.getByLabelText("As of");
    await user.clear(asOf);
    await user.type(asOf, "2026-11-05");
    expect(await screen.findByText("The date can't be after today.")).toBeInTheDocument();
    expect(mockGet).not.toHaveBeenCalled();
  });

  it("shows the server's refusal beside the field, and Reset goes back to today's open balance", async () => {
    const user = await openSheet();
    refuse = { code: "STATEMENT_RANGE_TOO_LONG", message: "Choose a period of 13 months or less." };
    await user.click(screen.getByRole("button", { name: "Activity" }));
    expect(await screen.findByText("Choose a period of 13 months or less.")).toBeInTheDocument();
    refuse = null;
    await user.click(screen.getByTestId("statement-reset"));
    expect(await screen.findByTestId("account-statement-body")).toBeInTheDocument();
    expect(screen.queryByTestId("statement-reset")).toBeNull();
  });
});

const withLedger = (
  ledger: Partial<NonNullable<NonNullable<AccountStatement["statement"]>["ledger"]>>,
  rest: Partial<NonNullable<AccountStatement["statement"]>> = {},
  doc: Partial<AccountStatement> = {},
): AccountStatement => ({
  ...activity,
  ...doc,
  statement: {
    ...activity.statement!,
    ...rest,
    ledger: { ...activity.statement!.ledger!, ...ledger },
  },
});

describe("statement controls: the Activity summary adds up", () => {
  const go = async () => {
    const user = await openSheet();
    await user.click(screen.getByRole("button", { name: "Activity" }));
    return screen.findByTestId("account-statement-view");
  };

  it("shows a write-off as its own line: opening 100, written off 30, closing 70", async () => {
    shownActivity = withLedger(
      {
        opening: 100,
        charges: 0,
        payments: 0,
        closing: 70,
        adjustments: { returnedPayments: 0, writtenOff: 30, writeOffsTakenBack: 0, overpaid: 0 },
      },
      { totalDue: 70, sections: [] },
    );
    const view = await go();
    expect(within(view).getByText("Written off or marked paid").parentElement).toHaveTextContent(
      "-$30.00",
    );
    expect(within(view).getByTestId("account-statement-open-balance")).toHaveTextContent("$70.00");
    expect(within(view).queryByText("Returned payments")).toBeNull();
  });

  it("W-3625: a write-off taken back has its own line, beside the written-off one", async () => {
    shownActivity = withLedger({
      opening: 0,
      charges: 0,
      payments: 53.5,
      closing: 0,
      adjustments: { returnedPayments: 0, writtenOff: 53.5, writeOffsTakenBack: 107, overpaid: 0 },
    });
    const view = await go();
    expect(within(view).getByText("Write-offs taken back").parentElement).toHaveTextContent(
      "$107.00",
    );
    expect(within(view).getByText("Written off or marked paid").parentElement).toHaveTextContent(
      "-$53.50",
    );
  });

  it("shows a returned payment line", async () => {
    shownActivity = withLedger({
      opening: 0,
      charges: 0,
      payments: 0,
      closing: 100,
      adjustments: { returnedPayments: 100, writtenOff: 0, writeOffsTakenBack: 0, overpaid: 0 },
    });
    const view = await go();
    expect(within(view).getByText("Returned payments").parentElement).toHaveTextContent("$100.00");
  });

  it("shows Overdue and the credit on account beside the balance, and an aging period's section words", async () => {
    shownActivity = withLedger(
      { adjustments: { returnedPayments: 0, writtenOff: 0, writeOffsTakenBack: 0, overpaid: 20 } },
      {
        overdue: 25,
        overpaid: 20,
        grouping: "aging",
        sections: [
          { key: "paid", rows: [], totals: { original: 0, paid: 0, remaining: 0 } },
          { key: "open_before", rows: [], totals: { original: 0, paid: 0, remaining: 0 } },
        ],
      },
      { creditAvailable: 20 },
    );
    const view = await go();
    expect(within(view).getByText("Overdue").parentElement).toHaveTextContent("$25.00");
    // a $20 overpay is already in the credit on account: it reads once, never as $40
    expect(within(view).queryByText("Overpaid, shown as credit")).toBeNull();
    expect(within(view).getByText("Overpaid").parentElement).toHaveTextContent("$20.00");
    expect(within(view).getByText(/Credit on account on/).parentElement).toHaveTextContent(
      "$20.00",
    );
    expect(within(view).getByText("Paid in this period")).toBeInTheDocument();
    expect(within(view).getByText("Open from before Oct 1, 2026")).toBeInTheDocument();
  });

  it("a refused period shows under From, hides Print and Email, and closing resets the controls", async () => {
    const user = await openSheet();
    refuse = { code: "STATEMENT_RANGE_INVERTED", message: "x" };
    await user.click(screen.getByRole("button", { name: "Activity" }));
    const msg = await screen.findByText("The start date must be on or before the end date.");
    expect(screen.getByLabelText("From")).toHaveAccessibleDescription(msg.textContent ?? "");
    expect(screen.queryByTestId("statement-print")).toBeNull();
    expect(screen.queryByTestId("statement-email")).toBeNull();
    await user.keyboard("{Escape}");
    refuse = null;
    await user.click(screen.getByTestId("open-balance-button"));
    expect(await screen.findByTestId("account-statement-body")).toBeInTheDocument();
  });

  it("a refused To keeps From showing the day it had", async () => {
    const user = await openSheet();
    await user.click(screen.getByRole("button", { name: "Activity" }));
    await screen.findByTestId("account-statement-view");
    expect(screen.getByLabelText("From")).toHaveValue("2026-10-01");
    const to = screen.getByLabelText("To");
    await user.clear(to);
    await user.type(to, "2026-12-20");
    expect(await screen.findByText("The date can't be after today.")).toBeInTheDocument();
    expect(screen.getByLabelText("From")).toHaveValue("2026-10-01");
  });
});
