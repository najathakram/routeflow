import * as React from "react";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import SuppliersPage from "./page";

// W-2344: Suppliers opens in the view the person last picked (list or grid).

let mockPrefs: Record<string, string> = {};
let mockPrefsFail = false;
const mockPatch = jest.fn();

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/suppliers",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: (url: string) =>
      url === "/users/me/preferences"
        ? mockPrefsFail
          ? Promise.reject(new Error("prefs down"))
          : Promise.resolve({ data: mockPrefs })
        : Promise.reject(new Error("no network")),
    patch: (...args: unknown[]) => {
      mockPatch(...args);
      return Promise.resolve({ data: {} });
    },
  },
}));
jest.mock("@/lib/api/suppliers", () => ({
  useSuppliers: () => ({
    data: {
      data: [{ id: "s1", name: "Acme Foods", isActive: true, outstandingBalance: 0 }],
      meta: { total: 1 },
    },
    isLoading: false,
    isError: false,
  }),
  useCreateSupplier: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useUpdateSupplier: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useDeactivateSupplier: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useDeleteSupplier: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));

beforeEach(() => {
  mockPrefs = {};
  mockPrefsFail = false;
  mockPatch.mockClear();
});

describe("suppliers remembers its view (W-2344)", () => {
  it("no saved view: opens as a list", async () => {
    renderWithProviders(<SuppliersPage />);
    expect(await screen.findByRole("table")).toBeInTheDocument();
  });

  it("a failed preferences read falls back to the list, not a stuck loading state", async () => {
    mockPrefsFail = true;
    renderWithProviders(<SuppliersPage />);
    expect(await screen.findByRole("table")).toBeInTheDocument();
  });

  it("opens in grid view when the saved view is grid", async () => {
    mockPrefs = { "list.suppliers.view": "grid" };
    renderWithProviders(<SuppliersPage />);
    expect(await screen.findByText("Acme Foods")).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getByRole("button", { name: "Grid view" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("a toggle pick saves list.suppliers.view", async () => {
    renderWithProviders(<SuppliersPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Grid view" }));
    await waitFor(() =>
      expect(mockPatch).toHaveBeenCalledWith("/users/me/preferences", {
        "list.suppliers.view": "grid",
      }),
    );
  });
});
