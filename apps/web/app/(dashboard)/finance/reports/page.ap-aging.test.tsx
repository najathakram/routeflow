import * as React from "react";
import type { ApAgingReport } from "@routeflow/types";
import { renderWithProviders, screen, within } from "@/test-utils/render";
import FinanceReportsPage from "./page";

/**
 * W-2005 PR-2: Finance > Reports lists "What you owe suppliers" and shows the server's figures as they come. Fixture M
 * from the decision record (business day 2026-12-12); nothing is added up in the browser.
 */
let mockQuery: Record<string, unknown> = {};
let mockDenied: string[] = [];
let mockPending = false;
let search = "report=ap-aging";
const useApAging = jest.fn(() => mockQuery);
jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(search),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/finance/reports",
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/addons", () => ({
  ...jest.requireActual("@/lib/api/addons"),
  useFleetAccess: () => ({ fleet: true, loading: false }),
}));
jest.mock("@/lib/api/my-permissions", () => ({
  useDeniedGroupsState: () => ({ denied: mockDenied, pending: mockPending }),
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { get: jest.fn().mockResolvedValue({ data: [] }), post: jest.fn() },
}));
jest.mock("@/lib/api/finance", () => ({
  ...jest.requireActual("@/lib/api/finance"),
  useApAging: () => useApAging(),
}));

const ZERO = {
  current: 0,
  b1: 0,
  b2: 0,
  b3: 0,
  b4: 0,
  noDueDate: 0,
  owed: 0,
  late: 0,
  draft: 0,
  fromExpenses: 0,
  overpaid: 0,
  unusedCredit: 0,
};

const REPORT: ApAgingReport = {
  asOf: "2026-12-12T20:40:00.000Z",
  day: "2026-12-12",
  rows: [
    {
      ...ZERO,
      supplierId: "s-bolt",
      supplierName: "Bolt Wholesale",
      b1: 10.2,
      b2: 10.35,
      b3: 33.45,
      b4: 250.05,
      owed: 304.05,
      late: 304.05,
      overpaid: 12,
    },
    {
      ...ZERO,
      supplierId: "s-acme",
      supplierName: "Acme Supply",
      current: 160,
      b1: 300,
      noDueDate: 60.1,
      owed: 520.1,
      late: 300,
      draft: 50,
      fromExpenses: 4000,
      unusedCredit: 20,
    },
    {
      ...ZERO,
      supplierId: null,
      supplierName: null,
      noDueDate: 75,
      owed: 75,
      draft: 75,
    },
    { ...ZERO, supplierId: "s-gone", supplierName: null, current: 5, owed: 5 },
    { ...ZERO, supplierId: "s-cargo", supplierName: "Cargo Foods", unusedCredit: 45 },
  ],
  // Deliberately not the sum of the rows: owed is 899.16 here, the rows add to 904.15.
  totals: {
    ...ZERO,
    current: 160,
    b1: 310.2,
    b2: 10.35,
    b3: 33.45,
    b4: 250.05,
    noDueDate: 135.1,
    owed: 899.16,
    late: 604.05,
    draft: 125,
    fromExpenses: 4000,
    overpaid: 12,
    unusedCredit: 65,
  },
};

function ok(data: ApAgingReport | undefined, extra: Record<string, unknown> = {}) {
  mockQuery = {
    data,
    isLoading: false,
    isFetching: false,
    isError: false,
    refetch: jest.fn(),
    ...extra,
  };
}

describe("W-2005 PR-2: What you owe suppliers report", () => {
  beforeEach(() => {
    ok(REPORT);
    mockDenied = [];
    mockPending = false;
    search = "report=ap-aging";
    useApAging.mockClear();
  });

  it("16: shows the server's figures and adds nothing up", () => {
    renderWithProviders(<FinanceReportsPage />);
    const total = within(screen.getByRole("table"))
      .getByText(/^Total as of/)
      .closest("tr")!;
    expect(within(total).getByText("$899.16")).toBeInTheDocument();
    expect(screen.queryByText("$899.15")).not.toBeInTheDocument();
    expect(screen.queryByText("$904.15")).not.toBeInTheDocument();
    const acme = within(screen.getByRole("table")).getByText("Acme Supply").closest("tr")!;
    expect(within(acme).getByText("$520.10")).toBeInTheDocument();
    expect(within(acme).getByText("$4,000.00")).toBeInTheDocument();
  });

  it("names the report, the read time and that it shows today only", () => {
    renderWithProviders(<FinanceReportsPage />);
    expect(screen.getAllByText("What you owe suppliers").length).toBeGreaterThan(0);
    expect(
      screen.getByText("Unpaid supplier bills, by how late they are (A/P aging)"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("ap-aging-as-of")).toHaveTextContent(/As of .*2026/);
    expect(
      screen.getByText("Shows today only. For month-end, export it on the last day of the month."),
    ).toBeInTheDocument();
    for (const h of [
      "Not late",
      "1-30 days late",
      "31-60 days late",
      "61-90 days late",
      "91+ days late",
      "Owed",
      "Unused credit",
    ]) {
      expect(screen.getByRole("columnheader", { name: h })).toBeInTheDocument();
    }
  });

  it("17: the No due date and From expenses columns hide at zero, and each note shows only with an amount", () => {
    renderWithProviders(<FinanceReportsPage />);
    expect(screen.getByRole("columnheader", { name: "No due date" })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "From expenses" })).toBeInTheDocument();
    expect(
      screen.getByText(
        "Owed includes $125.00 on draft bills. A draft can still change, or may already be paid. Check it before you pay.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText("$135.10 of Owed has no due date, so we can't tell whether it is late."),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "$4,000.00 is on draft bills made from expenses. It is not in Owed, because it may already be paid. If you still owe it, mark the bill received and it moves into Owed. Outstanding on a supplier's page includes it.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "$12.00 was paid over the bill amount. It is not taken off Owed. Outstanding on a supplier's page is lower because of it.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("Unused credit is not taken off Owed.")).toBeInTheDocument();
  });

  it("17b: with those amounts at zero, the two columns and all five notes are gone", () => {
    ok({
      ...REPORT,
      rows: [
        { ...ZERO, supplierId: "s-acme", supplierName: "Acme Supply", current: 110, owed: 110 },
      ],
      totals: { ...ZERO, current: 110, owed: 110 },
    });
    renderWithProviders(<FinanceReportsPage />);
    expect(screen.queryByRole("columnheader", { name: "No due date" })).not.toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: "From expenses" })).not.toBeInTheDocument();
    expect(screen.queryByText(/on draft bills/)).not.toBeInTheDocument();
    expect(screen.queryByText(/has no due date/)).not.toBeInTheDocument();
    expect(screen.queryByText(/paid over the bill amount/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Unused credit is not taken off/)).not.toBeInTheDocument();
    const acme = within(screen.getByRole("table")).getByText("Acme Supply").closest("tr")!;
    expect(within(acme).getAllByText("$0.00").length).toBeGreaterThan(0);
  });

  it("18: the last row of the table body is Total as of Dec 12, 2026", () => {
    renderWithProviders(<FinanceReportsPage />);
    const rows = within(screen.getByRole("table")).getAllByRole("row");
    const bodyRows = rows.filter((r) => r.closest("tbody"));
    const last = bodyRows[bodyRows.length - 1];
    expect(last).toHaveTextContent("Total as of Dec 12, 2026");
    expect(last).not.toHaveTextContent("Cargo Foods");
    expect(screen.getByRole("table").querySelector("tfoot")).toBeNull();
  });

  it("19: a resolved supplier links; No supplier on the bill and Unknown supplier do not", () => {
    renderWithProviders(<FinanceReportsPage />);
    const table = screen.getByRole("table");
    expect(within(table).getByText("Acme Supply").closest("a")).toHaveAttribute(
      "href",
      "/vendor-bills?search=Acme%20Supply",
    );
    expect(within(table).getByText("Cargo Foods").closest("a")).toHaveAttribute(
      "href",
      "/suppliers/s-cargo",
    );
    expect(within(table).getByText("No supplier on the bill").closest("a")).toBeNull();
    expect(within(table).getByText("Unknown supplier").closest("a")).toBeNull();
  });

  it("19b (ruling B): without Finance, a supplier with money owed is plain text; one with none still links", () => {
    mockDenied = ["FINANCE"];
    renderWithProviders(<FinanceReportsPage />);
    const table = screen.getByRole("table");
    expect(within(table).getByText("Acme Supply")).toBeInTheDocument();
    expect(within(table).getByText("Acme Supply").closest("a")).toBeNull();
    expect(within(table).getByText("Cargo Foods").closest("a")).toHaveAttribute(
      "href",
      "/suppliers/s-cargo",
    );
  });

  it("19c (ruling C): without Catalog, the supplier-page link is plain text; the bills link stays", () => {
    mockDenied = ["CATALOG"];
    renderWithProviders(<FinanceReportsPage />);
    const table = screen.getByRole("table");
    expect(within(table).getByText("Cargo Foods")).toBeInTheDocument();
    expect(within(table).getByText("Cargo Foods").closest("a")).toBeNull();
    expect(within(table).getByText("Acme Supply").closest("a")).toHaveAttribute(
      "href",
      "/vendor-bills?search=Acme%20Supply",
    );
  });

  it("the Total row prints the business day, not the read time: asOf Dec 13 03:00Z, day Dec 12", () => {
    ok({ ...REPORT, asOf: "2026-12-13T03:00:00.000Z", day: "2026-12-12" });
    renderWithProviders(<FinanceReportsPage />);
    expect(within(screen.getByRole("table")).getByText(/^Total as of/)).toHaveTextContent(
      "Total as of Dec 12, 2026",
    );
  });

  it("the table scrolls inside a named, keyboard-reachable region; the Supplier column stays pinned", () => {
    renderWithProviders(<FinanceReportsPage />);
    const region = screen.getByRole("region", { name: "What you owe suppliers" });
    expect(region).toHaveAttribute("tabindex", "0");
    expect(region).toHaveClass("overflow-x-auto");
    const table = within(region).getByRole("table", { name: /supplier/i });
    expect(within(table).getByRole("columnheader", { name: "Supplier" })).toHaveClass("sticky");
    expect(within(table).getByText("Acme Supply").closest("td")).toHaveClass("sticky");
    expect(
      within(table)
        .getByText(/^Total as of/)
        .closest("td"),
    ).toHaveClass("sticky");
  });

  it("phone card: name and Owed first, then only the non-zero extras", () => {
    renderWithProviders(<FinanceReportsPage />);
    const card = screen.getByTestId("ap-aging-card-s-acme");
    expect(card).toHaveTextContent("Acme Supply");
    expect(card).toHaveTextContent("$520.10");
    expect(card).toHaveTextContent(
      "Late $300.00 · No due date $60.10 · From expenses $4,000.00 · Unused credit $20.00",
    );
    expect(screen.getByTestId("ap-aging-card-s-bolt")).not.toHaveTextContent("From expenses");
  });

  it("20: no date range; the empty state; the error state with Try again; the first load", () => {
    const dated = renderWithProviders(<FinanceReportsPage />);
    expect(document.querySelector('input[type="date"]')).toBeNull();
    expect(screen.queryByRole("button", { name: "This Month" })).not.toBeInTheDocument();
    dated.unmount();

    // The same query finds the toolbar on a dated report, so it can go red.
    search = "report=expense-details";
    const other = renderWithProviders(<FinanceReportsPage />);
    expect(document.querySelector('input[type="date"]')).not.toBeNull();
    expect(screen.getByRole("button", { name: "This Month" })).toBeInTheDocument();
    other.unmount();
    search = "report=ap-aging";

    ok({ ...REPORT, rows: [], totals: { ...ZERO } });
    const empty = renderWithProviders(<FinanceReportsPage />);
    expect(screen.getByText("You have no unpaid supplier bills.")).toBeInTheDocument();
    empty.unmount();

    const refetch = jest.fn();
    ok(undefined, { isError: true, refetch });
    const err = renderWithProviders(<FinanceReportsPage />);
    expect(screen.getByText("We couldn't load this report.")).toBeInTheDocument();
    screen.getByRole("button", { name: "Try again" }).click();
    expect(refetch).toHaveBeenCalled();
    err.unmount();

    ok(undefined, { isLoading: true });
    renderWithProviders(<FinanceReportsPage />);
    expect(document.querySelector('[aria-busy="true"]')).not.toBeNull();
  });

  it("20b: figures stay on screen while refreshing", () => {
    ok(REPORT, { isFetching: true });
    renderWithProviders(<FinanceReportsPage />);
    expect(screen.getAllByText("$899.16").length).toBeGreaterThan(0);
    expect(document.querySelector('[aria-busy="true"]')).toBeNull();
  });

  it("is first under Purchases & Expenses in the report list", () => {
    search = "report=expense-details";
    renderWithProviders(<FinanceReportsPage />);
    const rail = screen.getByTestId("reports-rail");
    const buttons = within(rail).getAllByRole("button");
    const names = buttons.map((b) => b.textContent);
    expect(names.indexOf("What you owe suppliers")).toBe(names.indexOf("Expense Details") - 1);
  });

  describe("ruling A: who sees it", () => {
    it("is hidden, and sends no request, for staff with neither Finance nor Pricing", () => {
      mockDenied = ["FINANCE", "PRICING"];
      renderWithProviders(<FinanceReportsPage />);
      expect(screen.queryByText("What you owe suppliers")).not.toBeInTheDocument();
      expect(useApAging).not.toHaveBeenCalled();
    });

    it("is hidden in the list too when the page is opened on another report", () => {
      mockDenied = ["FINANCE", "PRICING"];
      search = "report=expense-details";
      renderWithProviders(<FinanceReportsPage />);
      expect(screen.queryByText("What you owe suppliers")).not.toBeInTheDocument();
    });

    it.each([["FINANCE"], ["PRICING"]])("is shown with only %s", (denied) => {
      mockDenied = ["FINANCE", "PRICING"].filter((g) => g !== denied);
      renderWithProviders(<FinanceReportsPage />);
      expect(screen.getAllByText("What you owe suppliers").length).toBeGreaterThan(0);
      expect(useApAging).toHaveBeenCalled();
    });

    it("waits for the permission read: skeleton, no request, no report; then shows with Finance", () => {
      mockPending = true;
      mockDenied = [];
      const { unmount } = renderWithProviders(<FinanceReportsPage />);
      expect(document.querySelector('[aria-busy="true"]')).not.toBeNull();
      expect(useApAging).not.toHaveBeenCalled();
      expect(screen.queryByRole("table")).not.toBeInTheDocument();
      unmount();

      mockPending = false;
      mockDenied = ["PRICING"];
      renderWithProviders(<FinanceReportsPage />);
      expect(useApAging).toHaveBeenCalled();
      expect(screen.getByRole("table")).toBeInTheDocument();
    });

    it("is shown to an admin (nothing denied)", () => {
      mockDenied = [];
      renderWithProviders(<FinanceReportsPage />);
      expect(screen.getAllByText("What you owe suppliers").length).toBeGreaterThan(0);
    });
  });
});
