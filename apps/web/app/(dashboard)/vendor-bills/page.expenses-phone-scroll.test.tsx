import * as React from "react";
import { fireEvent, screen, renderWithProviders } from "@/test-utils/render";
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

  // W-2960: the trash and its question share one 44 px column, so neither is cut off at the table's edge.
  it("the trash button asks Delete or Cancel inside its own width", () => {
    renderWithProviders(<ExpensesPage />);
    const trash = screen.getByRole("button", { name: "Delete expense" });
    expect(trash).toHaveClass("touch-reveal", "focus:opacity-100", "h-11", "w-11");
    fireEvent.click(trash);
    const box = screen.getByRole("button", { name: "Delete" }).parentElement!;
    expect(box).toHaveClass("w-11", "flex-col");
    expect(box).toContainElement(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("button", { name: "Delete expense" })).toBeInTheDocument();
  });

  // W-3936: a double tap on the trash meets Cancel, never Delete.
  it("Cancel takes the trash's place and size; Delete is under it", () => {
    renderWithProviders(<ExpensesPage />);
    const trash = screen.getByRole("button", { name: "Delete expense" });
    expect(trash.closest("td")).toHaveClass("align-top"); // the row grows downward only
    fireEvent.click(trash);
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(cancel).toHaveClass("h-11");
    expect(cancel.parentElement!.firstElementChild).toBe(cancel);
    expect(cancel.nextElementSibling).toBe(screen.getByRole("button", { name: "Delete" }));
  });
});
