import * as React from "react";
const mockSearches: Array<string | undefined> = [];
import userEvent from "@testing-library/user-event";
import { act, fireEvent, renderWithProviders, screen, within } from "@/test-utils/render";
import NewInvoicePage from "./page";
import { lineRowGrid } from "./row-grid";

jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", role: "OPERATOR" } }),
}));
const mockToast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: { data: [{ id: "cust-1", businessName: "Acme Co" }] } }),
  useCustomerPrices: () => ({ data: [] }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn((url: string) =>
      Promise.resolve({
        data: url.startsWith("/products/barcode/")
          ? { id: "prod-1", name: "Gum", pricePerUnit: "5" }
          : url === "/settings"
            ? { taxRate: 0 }
            : {},
      }),
    ),
    post: jest.fn().mockResolvedValue({ data: {} }),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: (q: { search?: string }) => {
    mockSearches.push(q.search);
    return { data: { data: [] } };
  },
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));
const mockRevert = jest.fn();
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreateInvoice: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useUpdateInvoice: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useCreateInvoiceFromOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useInvoiceSettings: () => ({ data: undefined }),
  useRevertInvoiceToDraft: () => ({ mutateAsync: mockRevert }),
}));
const mockSaleMutate = jest.fn();
jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useCreateSale: () => ({ mutate: mockSaleMutate, isPending: false }),
  useUninvoicedOrders: () => ({ orders: [], isLoading: false }),
}));
jest.mock("@/lib/api/margin", () => ({
  useMarginConfig: () => ({ data: undefined }),
  floorForCategory: () => null,
}));
jest.mock("@/lib/api/tracked-categories", () => ({ useTrackedCategories: () => ({ data: [] }) }));
jest.mock("@/components/BarcodeScannerButton", () => ({
  BarcodeScannerButton: (props: { onScan: (code: string) => void }) => {
    void props;
    return null;
  },
}));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));

/**
 * W-1870 PR-7 P5 (A7): the top product search waits 150 ms after the last key (the line search's own wait), not 200.
 * The wait is what keeps one request per pause, so it stays; it is shortened by the 50 ms the Mac measured as the
 * first-letter lag, with no extra request.
 */
describe("W-1870 PR-7 P5: the product search wait", () => {
  beforeEach(() => {
    mockSearches.length = 0;
  });

  it("asks the catalog 150 ms after the last key, once", async () => {
    jest.useFakeTimers();
    try {
      const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
      renderWithProviders(<NewInvoicePage />);
      await user.click(await screen.findByRole("button", { name: /fee or correction/i }));
      const box = screen.getByPlaceholderText(/scan barcode, or type product name/i);
      await user.type(box, "cola");
      mockSearches.length = 0;
      await act(async () => {
        jest.advanceTimersByTime(149);
      });
      expect(mockSearches).not.toContain("cola");
      await act(async () => {
        jest.advanceTimersByTime(1);
      });
      expect(mockSearches).toContain("cola");
      expect(mockSearches.filter((q) => q === "col")).toHaveLength(0);
    } finally {
      jest.useRealTimers();
    }
  });
});
