import * as React from "react";
import userEvent from "@testing-library/user-event";
import { fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { CreateEstimateModal } from "./EstimateFormModal";

/** W-2989: one press on Create estimate brings the first missing thing into view, focused, with its words. */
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

jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({
    data: { data: [{ id: "p1", name: "Acme Bag", unit: "piece", pricePerUnit: "4" }] },
  }),
}));

describe("estimate window: Create says why (W-2989)", () => {
  it("a missing customer gets the focus and its words", async () => {
    renderWithProviders(<CreateEstimateModal isOpen onClose={jest.fn()} onSuccess={jest.fn()} />);
    const dialog = await screen.findByRole("dialog");
    await userEvent.setup().click(within(dialog).getByRole("button", { name: "Create estimate" }));
    const box = within(dialog).getByPlaceholderText(/search customers/i);
    expect(box).toHaveFocus();
    expect(box).toHaveAttribute("aria-invalid", "true");
    expect(box).toHaveAccessibleDescription("Select a customer.");
  });

  it("adding a product after a refused press leaves the focus in the product search", async () => {
    renderWithProviders(<CreateEstimateModal isOpen onClose={jest.fn()} onSuccess={jest.fn()} />);
    const dialog = await screen.findByRole("dialog");
    const user = userEvent.setup();
    await user.type(within(dialog).getByPlaceholderText(/search customers/i), "Acme");
    await user.click(await within(dialog).findByRole("button", { name: /Acme Foods/ }));
    const expiry = dialog.querySelectorAll<HTMLInputElement>('input[type="date"]')[1]!;
    fireEvent.change(expiry, { target: { value: "" } });
    await user.click(within(dialog).getByRole("button", { name: "Create estimate" }));
    expect(expiry).toHaveFocus();
    const search = within(dialog).getByPlaceholderText(/search by name/i);
    await user.type(search, "Acme");
    await user.click(await within(dialog).findByRole("button", { name: /Acme Bag/ }));
    await waitFor(() => expect(search).toHaveFocus());
    expect(within(dialog).queryByText("Add at least one product.")).toBeNull();
  });
});
