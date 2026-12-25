import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import FinancesPage from "./page";

/** SA-1211 A1.3: "Avg order value" is order-based, so it is hidden when the buyer has no orders. */

jest.mock("next/navigation", () => ({ useParams: () => ({ seller: "acme" }) }));
jest.mock("@/lib/buyer-auth-context", () => ({
  ...jest.requireActual("@/lib/buyer-auth-context"),
  useBuyerAuth: () => ({
    activeSeller: {
      tenant: { slug: "acme", name: "Acme Wholesale" },
      customer: { businessName: "Sample Buyer Co" },
    },
  }),
}));
// The chart needs a layout engine jsdom does not have; the page's text is what matters here.
jest.mock("recharts", () => {
  const Stub = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  return {
    BarChart: Stub,
    Bar: Stub,
    XAxis: Stub,
    YAxis: Stub,
    CartesianGrid: Stub,
    Tooltip: Stub,
    ResponsiveContainer: Stub,
  };
});

let statement: unknown;
let recentPayments: unknown[] = [];
let summary: { totalOrders: number; totalSpend: number; avgOrderValue: number };
jest.mock("@/lib/api/buyer", () => ({
  ...jest.requireActual("@/lib/api/buyer"),
  useBuyerAnalytics: () => ({
    isLoading: false,
    isError: false,
    data: {
      monthlySpend: [],
      summary: { ...summary, unpaidInvoiceCount: 0, unpaidInvoiceTotal: 0 },
      invoiceBreakdown: { paid: 1, unpaid: 0, overdue: 0 },
      recentPayments,
    },
  }),
  useBuyerStatement: () => ({ data: statement }),
}));

describe("buyer portal Finances: Total spend and Avg order value", () => {
  it("an invoice-only buyer sees the spend and no Avg order value", () => {
    summary = { totalOrders: 0, totalSpend: 150, avgOrderValue: 0 };
    renderWithProviders(<FinancesPage />);
    expect(screen.getByText("$150.00")).toBeInTheDocument();
    expect(screen.queryByText(/Avg/)).not.toBeInTheDocument();
  });

  it("an ordering buyer still sees the average", () => {
    summary = { totalOrders: 2, totalSpend: 400, avgOrderValue: 75 };
    renderWithProviders(<FinancesPage />);
    expect(screen.getByText("Avg $75.00 / order")).toBeInTheDocument();
  });
});

describe("buyer portal Finances: a payment moved whole to credit (W-2591)", () => {
  afterEach(() => {
    recentPayments = [];
  });
  it("says so beside its $0.00, and only there", () => {
    summary = { totalOrders: 0, totalSpend: 150, avgOrderValue: 0 };
    const pay = (invoiceNumber: string, amount: number) => ({
      date: "2026-12-14T12:00:00.000Z",
      method: "CHECK",
      invoiceNumber,
      amount,
    });
    recentPayments = [pay("INV-1", 0), pay("INV-2", 30)];
    renderWithProviders(<FinancesPage />);
    expect(screen.getAllByText(/Moved to credit/)).toHaveLength(1);
  });
});

describe("buyer portal Finances: a payment's day is the business's (W-3064)", () => {
  // The server's day differs from the moment's day in any zone, so the page must be printing the server's.
  const at = "2026-12-15T12:00:00.000Z";
  const credit = { kind: "ADVANCE", id: "c1", remaining: 5, description: "Credit from payment" };
  const show = (day?: string) => {
    summary = { totalOrders: 0, totalSpend: 150, avgOrderValue: 0 };
    recentPayments = [{ date: at, day, method: "CASH", invoiceNumber: "INV-1", amount: 30 }];
    statement = { availableCredit: 5, creditItems: [{ ...credit, date: at, day }] };
    renderWithProviders(<FinancesPage />);
  };
  afterEach(() => {
    recentPayments = [];
    statement = undefined;
  });

  it("prints the sent day for a recent payment and for a credit", () => {
    show("2026-11-30");
    expect(screen.getAllByText(/30 Nov 2026/)).toHaveLength(2);
    expect(screen.queryByText(/15 Dec 2026/)).toBeNull();
  });

  it("with no day (an older API) formats the moment as before", () => {
    show();
    expect(screen.getAllByText(/15 Dec 2026/)).toHaveLength(2);
  });
});

describe("buyer portal Finances: refund lines (SA-1552 PR5, owner Q4)", () => {
  beforeEach(() => {
    summary = { totalOrders: 0, totalSpend: 150, avgOrderValue: 0 };
  });
  afterEach(() => {
    statement = undefined;
  });

  it("lists each refund with its day and how it left, and no staff name", () => {
    statement = {
      availableCredit: 0,
      recentRefunds: [
        { date: "2026-12-14", amount: 40, tender: "CHECK", reference: "1042" },
        { date: "2026-12-10", amount: 5, tender: "CASH", reference: null },
      ],
    };
    renderWithProviders(<FinancesPage />);
    const items = screen.getAllByRole("listitem");
    expect(items[0]).toHaveTextContent("Dec 14, 2026 · Refunded by check 1042$40.00");
    expect(items[1]).toHaveTextContent("Refunded in cash$5.00");
    expect(screen.getByTestId("buyer-refunds").textContent).not.toMatch(/Pat/);
  });

  it("a buyer with no refunds sees no refund card", () => {
    statement = { availableCredit: 0, recentRefunds: [] };
    renderWithProviders(<FinancesPage />);
    expect(screen.queryByTestId("buyer-refunds")).toBeNull();
  });
});
