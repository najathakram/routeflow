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
    ledger: { opening: 10, closing: 50, charges: 60, payments: 20, credits: 0 },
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

let refuse: { code: string; message: string } | null = null;
beforeEach(() => {
  refuse = null;
  mockGet.mockReset();
  mockPost.mockReset();
  mockPost.mockResolvedValue({ data: { success: true, sentTo: "ap@acme.test" } });
  mockGet.mockImplementation((url: string, cfg?: { params?: { kind?: string } }) => {
    if (url === "/customers/c1/account-statement") {
      if (refuse) return Promise.reject({ response: { status: 400, data: refuse } });
      return Promise.resolve({ data: cfg?.params?.kind === "ACTIVITY" ? activity : base });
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
