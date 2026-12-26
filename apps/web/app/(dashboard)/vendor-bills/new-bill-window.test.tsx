import * as React from "react";
import { screen, within, fireEvent, renderWithProviders } from "@/test-utils/render";
import ExpensesPage from "./page";

/**
 * W-2971: New supplier bill is taller than a phone, so the window must cap its height and scroll its body
 * (title and buttons stay), and the product list must open outside that scroller so it is never clipped.
 */
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/vendor-bills",
  useSearchParams: () => new URLSearchParams("tab=inventory"),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn(() => Promise.resolve({ data: [] })), post: jest.fn() },
}));
jest.mock("@/components/ScanInvoiceModal", () => ({ ScanInvoiceModal: () => null }));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [{ id: "p1", name: "Acme Bag", unit: "piece" }] } }),
}));
jest.mock("@/lib/api/vendor-bills", () => ({
  ...jest.requireActual("@/lib/api/vendor-bills"),
  useVendorBills: () => ({
    data: { data: [], meta: { total: 0, page: 1, limit: 20, totalPages: 1, needsMappingCount: 0 } },
    isLoading: false,
    isError: false,
  }),
}));

describe("New supplier bill window (W-2971)", () => {
  it("caps its height, keeps Create bill outside the scroller and opens the product list outside it", async () => {
    renderWithProviders(<ExpensesPage />);
    fireEvent.click((await screen.findAllByRole("button", { name: "New bill" }))[0]);
    const dialog = await screen.findByRole("dialog", { name: /New supplier bill/ });
    // dvh, not the shared window's vh: an iPhone's browser bars are not part of the screen.
    // the shared window's vh stays for a browser without dvh
    expect(dialog.className).toContain("supports-[height:100dvh]:max-h-[92dvh]");
    expect(dialog.className).toContain(" max-h-[92vh]");
    const product = within(dialog).getByPlaceholderText(/Search product/);
    const scroller = product.closest(".overflow-y-auto") as HTMLElement;
    expect(scroller).not.toBeNull();
    expect(scroller.contains(within(dialog).getByRole("button", { name: "Create bill" }))).toBe(
      false,
    );
    fireEvent.focus(product);
    const list = (await screen.findByRole("listbox", { name: "Products" })).closest(
      "[data-anchored-list]",
    ) as HTMLElement;
    expect(list).not.toBeNull();
    expect(scroller.contains(list)).toBe(false);
    expect(list.getAttribute("data-anchored-owner")).toBe(dialog.id);
    // picking from the portalled list still fills the line and leaves the window open
    fireEvent.mouseDown(within(list).getByRole("option", { name: /Acme Bag/ }));
    expect(product).toHaveValue("Acme Bag");
    expect(screen.queryByRole("listbox", { name: "Products" })).toBeNull();
    expect(dialog).toBeInTheDocument();
  });
});
