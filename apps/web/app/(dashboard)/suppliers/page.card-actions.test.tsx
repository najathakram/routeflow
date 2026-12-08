import * as React from "react";
import { screen, within, renderWithProviders, fireEvent, waitFor } from "@/test-utils/render";
import SuppliersPage from "./page";

/** OB-3 (F140, F150): card actions act in place; bulk delete asks first. */

const push = jest.fn();
const deactivate = jest.fn().mockResolvedValue({});
const del = jest.fn().mockResolvedValue({});
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace: jest.fn() }),
  usePathname: () => "/suppliers",
  useSearchParams: () => new URLSearchParams(),
}));

const rows = [
  { id: "s1", name: "Acme Foods", isActive: true, outstandingBalance: 0 },
  { id: "s2", name: "Bolt Supply", isActive: true, outstandingBalance: 0 },
];
const data = { data: rows, meta: { total: 2 } };
jest.mock("@/lib/api/suppliers", () => ({
  useSuppliers: () => ({ data, isLoading: false, isError: false }),
  useCreateSupplier: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useUpdateSupplier: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useDeactivateSupplier: () => ({ mutateAsync: deactivate, isPending: false }),
  useDeleteSupplier: () => ({ mutateAsync: del, isPending: false }),
}));

beforeEach(() => jest.clearAllMocks());

describe("OB-3 supplier actions", () => {
  it("grid view: Deactivate (and its confirm) never opens the supplier", async () => {
    renderWithProviders(<SuppliersPage />);
    fireEvent.click(screen.getByTitle("Grid view"));
    fireEvent.click(screen.getAllByRole("button", { name: "Deactivate" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Yes" }));
    expect(push).not.toHaveBeenCalled();
    await waitFor(() => expect(deactivate).toHaveBeenCalledWith("s1"));
  });

  it("bulk Delete 2 asks first; nothing is deleted until confirmed", async () => {
    renderWithProviders(<SuppliersPage />);
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    fireEvent.click(screen.getByLabelText("Select all"));
    fireEvent.click(screen.getByRole("button", { name: "Delete 2" }));
    expect(del).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /^delete/i }));
    await waitFor(() => expect(del).toHaveBeenCalledTimes(2));
  });
});
