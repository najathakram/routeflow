import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, within } from "@/test-utils/render";
import { CreateEstimateModal } from "./EstimateFormModal";

/**
 * W-2971: the estimate window grows a row per line, so it caps its height and scrolls its body; its search
 * lists sit in the flow (an absolute list is clipped by a scroll body) and stay reachable with Tab.
 */
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/estimates",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/api/units-v2", () => ({ usePricesV2Enabled: () => false }));
jest.mock("@/lib/api/customers", () => ({
  ...jest.requireActual("@/lib/api/customers"),
  useCustomers: () => ({
    data: { data: [{ id: "c1", businessName: "Acme Foods" }], meta: { total: 1 } },
  }),
  useCustomer: () => ({ data: undefined, isLoading: false, isError: false }),
  useCustomerPrices: () => ({ data: [], isLoading: false, isError: false, refetch: jest.fn() }),
}));

describe("estimate window (W-2971)", () => {
  it("caps its height, keeps the buttons outside the scroller and opens the list in the flow", async () => {
    renderWithProviders(<CreateEstimateModal isOpen onClose={jest.fn()} onSuccess={jest.fn()} />);
    const dialog = await screen.findByRole("dialog");
    // Held by its top edge: the lists in the flow must not move the window while a person types.
    expect(dialog.className).toContain("translate-y-0");
    expect(dialog.className).not.toContain("-translate-y-1/2");
    expect(dialog.className).toContain("supports-[height:100dvh]:max-h-[calc(96dvh-");
    expect(dialog.className).toContain("supports-[height:100dvh]:top-[max(4dvh,");
    // the shared window's vh stays for a browser without dvh
    expect(dialog.className).toContain(" max-h-[92vh]");
    expect(dialog.className).toContain(" top-[4vh]");
    const user = userEvent.setup();
    const box = within(dialog).getByPlaceholderText(/search customers/i);
    await user.type(box, "Acme");
    const row = await within(dialog).findByRole("button", { name: /Acme Foods/ });
    expect(row.closest("ul")?.className).not.toMatch(/absolute/);
    const scroller = box.closest(".overflow-y-auto") as HTMLElement;
    expect(scroller.contains(within(dialog).getByRole("button", { name: "Create estimate" }))).toBe(
      false,
    );
    await user.tab();
    expect(row).toHaveFocus();
  });
});
