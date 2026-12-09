import * as React from "react";
import { screen, within, renderWithProviders, fireEvent, waitFor } from "@/test-utils/render";
import SupplierDetailPage from "./page";

/** OB-3 (F140): the detail page can Deactivate / Reactivate with the same hooks the list card uses. */

const deactivate = jest.fn().mockResolvedValue({});
const update = jest.fn().mockResolvedValue({});
let mockActive = true;
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "s1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/suppliers/s1",
}));
jest.mock("@/lib/api/suppliers", () => ({
  useSupplier: () => ({
    data: { id: "s1", name: "Acme Foods", isActive: mockActive },
    isLoading: false,
    isError: false,
  }),
  useUpdateSupplier: () => ({ mutateAsync: update, isPending: false }),
  useDeactivateSupplier: () => ({ mutateAsync: deactivate, isPending: false }),
}));
jest.mock("@/lib/api/vendor-bills", () => ({
  useVendorBills: () => ({ data: { data: [] } }),
}));
jest.mock("@/lib/api/supplier-payments", () => ({
  useSupplierStatement: () => ({ data: undefined }),
}));

beforeEach(() => jest.clearAllMocks());

describe("supplier detail Deactivate / Reactivate", () => {
  it("active supplier: Deactivate asks first, then calls the mutation once with the id", async () => {
    mockActive = true;
    renderWithProviders(<SupplierDetailPage />);
    fireEvent.click(screen.getByRole("button", { name: "Deactivate" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Deactivate supplier?")).toBeInTheDocument();
    expect(deactivate).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Yes" }));
    await waitFor(() => expect(deactivate).toHaveBeenCalledTimes(1));
    expect(deactivate).toHaveBeenCalledWith("s1");
    expect(update).not.toHaveBeenCalled();
  });

  it("inactive supplier: the label flips to Reactivate and sets isActive true", async () => {
    mockActive = false;
    renderWithProviders(<SupplierDetailPage />);
    expect(screen.queryByRole("button", { name: "Deactivate" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Reactivate" }));
    await waitFor(() => expect(update).toHaveBeenCalledWith({ id: "s1", isActive: true }));
    expect(deactivate).not.toHaveBeenCalled();
  });
});
