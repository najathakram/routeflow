import * as React from "react";
import { fireEvent, screen, renderWithProviders, waitFor, within } from "@/test-utils/render";
import type { PaymentReviewRow } from "@routeflow/types/api/payment-review";
import ReviewPaymentsPage from "./page";
import FinancePaymentsPage from "../page";

/**
 * W-1491 P1b (T24, T25): the read-only "Review payments" page, and the link to it from the payments page header.
 */

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/finance/payments",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/page-title-context", () => ({
  usePageTitle: () => ({ setTitle: jest.fn() }),
}));

const mockGet = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: (...a: unknown[]) => mockGet(...a), post: jest.fn() },
}));
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useInvoicePayments: () => ({
    data: {
      data: [],
      meta: { total: 0, page: 1, limit: 25, totalPages: 1 },
      summary: { totalReceived: 0, count: 0, advanceBalance: 0 },
    },
    isLoading: false,
  }),
  useInvoices: () => ({ data: { data: [] } }),
}));
jest.mock("@/lib/api/customers", () => ({
  ...jest.requireActual("@/lib/api/customers"),
  useCustomers: () => ({ data: { data: [{ id: "cust-1", businessName: "Acme Foods" }] } }),
}));

const row = (over: Partial<PaymentReviewRow>): PaymentReviewRow => ({
  category: "UNAPPLIED",
  kind: "ADVANCE",
  id: "adv-1",
  customerId: "cust-1",
  customerName: "Acme Foods",
  customerOwes: 120,
  invoiceId: null,
  invoiceNumber: null,
  amount: 75,
  method: "CASH",
  reference: null,
  date: "2026-10-01T10:00:00.000Z",
  invoiceBalance: null,
  reason: null,
  ...over,
});

const PAGES: Record<string, PaymentReviewRow[]> = {
  UNAPPLIED: [row({})],
  POSSIBLE_DUPLICATE: [
    row({
      category: "POSSIBLE_DUPLICATE",
      kind: "PAYMENT",
      id: "pay-1",
      customerName: "Beta Bakery",
      amount: 40,
      groupKey: "g1",
    }),
    row({
      category: "POSSIBLE_DUPLICATE",
      kind: "PAYMENT",
      id: "pay-2",
      customerName: "Beta Bakery",
      amount: 40,
      groupKey: "g1",
    }),
  ],
};

beforeEach(() => {
  mockGet.mockReset();
  mockGet.mockImplementation((_url: string, cfg: { params: { category: string } }) =>
    Promise.resolve({
      data: {
        category: cfg.params.category,
        rows: PAGES[cfg.params.category] ?? [],
        hasMore: false,
      },
    }),
  );
});

describe("Review payments page (W-1491 P1b)", () => {
  it("the five tabs read the review API and show customer, amount, date and the owed figure", async () => {
    renderWithProviders(<ReviewPaymentsPage />);

    const tabs = screen.getAllByRole("tab").map((t) => t.textContent);
    expect(tabs).toEqual([
      "Unused advances",
      "Maybe entered twice",
      "Unfinished drafts",
      "Checks not cleared",
      "Payments in question",
    ]);
    expect(screen.queryByText(/overpaid/i)).toBeNull();

    expect(await screen.findByText("Acme Foods")).toBeTruthy();
    expect(screen.getAllByText("$75.00").length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Oct 1, 2026/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Owes \$120\.00/).length).toBeGreaterThan(0);
    expect(mockGet).toHaveBeenCalledWith(
      "/payment-review",
      expect.objectContaining({
        params: expect.objectContaining({ category: "UNAPPLIED", limit: 25, offset: 0 }),
      }),
    );

    fireEvent.click(screen.getByRole("tab", { name: "Maybe entered twice" }));
    await waitFor(() => expect(screen.getAllByText("Beta Bakery").length).toBeGreaterThan(0));
    expect(screen.getAllByText(/same payment/i).length).toBeGreaterThan(0);

    // Read only: no checkbox for any row, no action buttons.
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    const main = screen.getByRole("tabpanel");
    expect(within(main).queryAllByRole("button")).toHaveLength(0);
  });

  it("a key shared by no other row on screen is not shown as a group", async () => {
    PAGES.POSSIBLE_DUPLICATE = [
      row({ category: "POSSIBLE_DUPLICATE", kind: "PAYMENT", id: "w1", groupKey: "wk-1" }),
      row({ category: "POSSIBLE_DUPLICATE", kind: "PAYMENT", id: "w2", groupKey: "wk-2" }),
    ];
    renderWithProviders(<ReviewPaymentsPage />);
    fireEvent.click(screen.getByRole("tab", { name: "Maybe entered twice" }));
    await waitFor(() => expect(screen.getAllByText("Acme Foods")).toHaveLength(2));
    expect(screen.queryByText(/same payment/i)).toBeNull();
  });

  it("an empty tab says in one line what it checks", async () => {
    renderWithProviders(<ReviewPaymentsPage />);
    fireEvent.click(screen.getByRole("tab", { name: "Checks not cleared" }));
    expect(await screen.findByText(/checks that have not cleared/i)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/automatic|bank/i);
  });

  it("the payments page header links to Review and clean up", () => {
    renderWithProviders(<FinancePaymentsPage />);
    const link = screen.getByRole("link", { name: "Review and clean up" });
    expect(link.getAttribute("href")).toBe("/finance/payments/review");
  });
});
