import * as React from "react";
import { renderWithProviders, screen, within } from "@/test-utils/render";
import FinanceDashboardPage from "./page";

/**
 * W-1492 PR-2. The overview reads the 30-day ladder the aging report defaults to, shows the delivered line under
 * the total, and the two rank cards. Figures are the server's: the Overdue tile deliberately differs from the sum
 * of the buckets here, so a client-side sum would show a different number and fail.
 */
jest.mock("next/navigation", () => ({
  ...jest.requireActual("next/navigation"),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn() }),
  usePathname: () => "/finance/dashboard",
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/plan-flags", () => ({
  usePlanFlag: () => ({ enabled: true, resolved: true, failed: false }),
}));

const month = { sales: 10, receipts: 5, due: 5 };
const finance = {
  arAging: {
    total: 1000,
    overdue: 777.77,
    over30: 333.33,
    current: 400,
    days1_30: 300,
    days31_60: 150,
    days61_90: 100,
    days90plus: 50,
    deliveredNotInvoiced: 640,
    topOwers: [
      {
        customerId: "c-1",
        customerName: "Acme Foods",
        owed: 600,
        overdue: 200,
        deliveredNotInvoiced: 0,
      },
    ],
    oldestOverdue: [
      {
        invoiceId: "i-1",
        invoiceNumber: "INV-0001",
        customerId: "c-1",
        customerName: "Acme Foods",
        balance: 50,
        dueDate: "2026-06-01T00:00:00.000Z",
        daysPastDue: 190,
      },
    ],
  },
  monthlySales: { data: [], totalSales: 10, totalReceipts: 5, totalExpenses: 2 },
  topExpenses: [],
  summaryTable: {
    today: month,
    thisWeek: month,
    thisMonth: month,
    thisQuarter: month,
    thisYear: month,
  },
};
jest.mock("@/lib/api/finance", () => ({
  useFinanceDashboard: () => ({ data: finance, isLoading: false, refetch: jest.fn() }),
}));

describe("Finance overview AR cards (W-1492)", () => {
  it("labels the buckets with the 30-day ladder and shows each server figure", () => {
    renderWithProviders(<FinanceDashboardPage />);
    const card = screen
      .getByRole("heading", { name: "AR Aging" })
      .closest(".rounded-card") as HTMLElement;
    for (const label of ["Current", "1 to 30 days", "31 to 60 days", "61 to 90 days", "90+ days"])
      expect(within(card).getByText(label)).toBeTruthy();
    expect(within(card).queryByText(/1 to 15 days|16 to 30 days|45\+ days/)).toBeNull();
    expect(within(card).getByText("$150.00")).toBeTruthy();
  });
  it("shows the Overdue figure exactly as the server sent it", () => {
    renderWithProviders(<FinanceDashboardPage />);
    expect(screen.getByText("Over 30 days late").closest("a,div")!.textContent).toContain(
      "$333.33",
    );
    const kpi = screen.getByText("Past due, all ages").closest(".rounded-card") as HTMLElement;
    expect(within(kpi).getByText("$777.77")).toBeTruthy();
  });
  it("puts the delivered line under the total, outside it", () => {
    renderWithProviders(<FinanceDashboardPage />);
    expect(screen.getByText(/delivered, not yet invoiced/i)).toBeTruthy();
    expect(screen.getByText("$640.00")).toBeTruthy();
  });
  it("renders both rank cards with drill-down links", () => {
    renderWithProviders(<FinanceDashboardPage />);
    expect(screen.getByRole("link", { name: /INV-0001/ }).getAttribute("href")).toBe(
      "/invoices/i-1",
    );
    expect(
      screen.getAllByRole("link", { name: /Acme Foods/ }).map((a) => a.getAttribute("href")),
    ).toContain("/customers/c-1");
  });
  it("lets the stat rows drop to two columns on a phone", () => {
    renderWithProviders(<FinanceDashboardPage />);
    const kpi = screen.getByText("Outstanding AR").closest(".rounded-card")!
      .parentElement as HTMLElement;
    expect(kpi.classList.contains("grid-cols-2")).toBe(true);
    expect(kpi.classList.contains("lg:grid-cols-4")).toBe(true);
    const tile = screen.getByText("Outstanding AR").closest(".rounded-card") as HTMLElement;
    expect(tile.className).toContain("min-w-0");
    expect(tile.className).toContain("break-words");
    const buckets = screen.getByText("1 to 30 days").closest("button")!
      .parentElement as HTMLElement;
    expect(buckets.classList.contains("grid-cols-2")).toBe(true);
    expect(buckets.classList.contains("sm:grid-cols-5")).toBe(true);
  });
  it("keeps the action-row figures at one size: min-w-0 break-words, never the KPI enlargement", () => {
    renderWithProviders(<FinanceDashboardPage />);
    for (const label of ["Over 30 days late", "Received this week"]) {
      const tile = screen.getByText(label).closest("a,div") as HTMLElement;
      expect(tile.className).toContain("min-w-0");
      expect(tile.className).toContain("break-words");
      expect(tile.className).not.toContain("nth-child(2)");
    }
  });
});
