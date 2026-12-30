import * as React from "react";
import { screen, renderWithProviders } from "@/test-utils/render";
import ExpensesPage from "./page";

/**
 * W-2753: on a phone the other-expenses list scrolls inside its box; the page itself hides anything
 * wider than the screen. jsdom has no layout, so this pins the classes on the box.
 */
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/vendor-bills",
  useSearchParams: () => new URLSearchParams("tab=other"),
}));
jest.mock("@/lib/page-title-context", () => ({
  usePageTitle: () => ({ setTitle: jest.fn() }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn().mockResolvedValue({ data: {} }), post: jest.fn() },
}));
jest.mock("@/components/ScanInvoiceModal", () => ({ ScanInvoiceModal: () => null }));
jest.mock("@/lib/api/finance", () => ({
  ...jest.requireActual("@/lib/api/finance"),
  useExpenses: () => ({
    data: {
      data: [{ id: "e1", amount: 10, date: "2026-03-10" }],
      meta: { page: 1, limit: 25, total: 1, totalPages: 1 },
    },
    isLoading: false,
  }),
}));

describe("Other expenses on a phone (W-2753)", () => {
  it("the list scrolls sideways in its own box", () => {
    renderWithProviders(<ExpensesPage />);
    const box = screen.getByRole("table").parentElement!;
    expect(box).toHaveClass("overflow-x-auto", "print:overflow-visible");
  });
});
