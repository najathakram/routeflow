import * as React from "react";
import userEvent from "@testing-library/user-event";
import { act, fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import NewInvoicePage from "./page";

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
  useProducts: () => ({ data: { data: [] } }),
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
let capturedOnScan: ((code: string) => void) | undefined;
jest.mock("@/components/BarcodeScannerButton", () => ({
  BarcodeScannerButton: (props: { onScan: (code: string) => void }) => {
    capturedOnScan = props.onScan;
    return null;
  },
}));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));

async function openOtherCharge() {
  const user = userEvent.setup();
  renderWithProviders(<NewInvoicePage />);
  await user.click(
    await screen.findByRole("button", { name: /^fee or correction \(no products\)$/i }),
  );
  return user;
}

describe("W-1870 r2 F05: Add line item keeps the keys going", () => {
  beforeEach(() => jest.clearAllMocks());

  it("after Add line item the new row's product search has focus, so typing lands there", async () => {
    const user = await openOtherCharge();
    await user.click(screen.getByRole("button", { name: /add line item/i }));
    const searches = screen.getAllByPlaceholderText(/description \/ product/i);
    expect(searches).toHaveLength(2);
    expect(searches[1]).toHaveFocus();
    await user.keyboard("Gum");
    expect(searches[1]).toHaveValue("Gum");
    expect(searches[0]).toHaveValue("");
  });

  it("Add custom item does the same", async () => {
    const user = await openOtherCharge();
    await user.click(screen.getByRole("button", { name: /add custom item/i }));
    expect(screen.getAllByPlaceholderText(/description \/ product/i)[1]).toHaveFocus();
  });
});

describe("W-1870 PR-10 fix 4: focus never drops to the body", () => {
  beforeEach(() => jest.clearAllMocks());

  it("after Remove line, focus goes to the next line's product; with no next line, to Add line item", async () => {
    const user = await openOtherCharge();
    await user.click(screen.getByRole("button", { name: /add line item/i }));
    await user.click(screen.getByRole("button", { name: /add line item/i }));
    let searches = screen.getAllByPlaceholderText(/description \/ product/i);
    expect(searches).toHaveLength(3);
    await user.click(screen.getAllByTitle("Remove item")[0]);
    searches = screen.getAllByPlaceholderText(/description \/ product/i);
    expect(searches).toHaveLength(2);
    await waitFor(() => expect(searches[0]).toHaveFocus()); // the old second line, now first
    await user.click(screen.getAllByTitle("Remove item")[1]); // the last line: no next
    // focus lands on the next frame, after the removed row has unmounted: wait the way a keystroke would
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /add line item/i })).toHaveFocus(),
    );
  });

  it("W-3421: after the last line is removed, a box the person has moved to keeps the cursor", async () => {
    const user = await openOtherCharge();
    await user.click(screen.getByRole("button", { name: /add line item/i }));
    const customer = screen.getByPlaceholderText(/search customers/i);
    fireEvent.click(screen.getAllByTitle("Remove item")[1]);
    act(() => customer.focus()); // before the next frame
    await act(async () => void (await new Promise((done) => setTimeout(done, 60))));
    expect(customer).toHaveFocus();
  });

  it("the product results list opens above the sticky action bar (z-50 over the bar's z-40)", async () => {
    const user = await openOtherCharge();
    await user.type(screen.getAllByPlaceholderText(/description \/ product/i)[0], "zz");
    const list = (await screen.findByRole("listbox")).parentElement!;
    expect(list.className).toContain("z-50");
    expect(screen.getByTestId("invoice-action-bar").className).toContain("z-40");
  });

  it("after the customer pick, focus goes to the first line's product field", async () => {
    const user = await openOtherCharge();
    await user.click(screen.getByPlaceholderText(/search customers/i));
    await user.click(await screen.findByText("Acme Co"));
    await waitFor(() =>
      expect(screen.getAllByPlaceholderText(/description \/ product/i)[0]).toHaveFocus(),
    );
  });

  it("after Remove customer, focus goes to the customer search field", async () => {
    const user = await openOtherCharge();
    await user.click(screen.getByPlaceholderText(/search customers/i));
    await user.click(await screen.findByText("Acme Co"));
    // the pick sets focus on the next frame: let it land, or a slow runner removes the customer first and the pick wins
    await waitFor(() =>
      expect(screen.getAllByPlaceholderText(/description \/ product/i)[0]).toHaveFocus(),
    );
    await user.click(await screen.findByTitle("Remove customer"));
    await waitFor(() => expect(screen.getByPlaceholderText(/search customers/i)).toHaveFocus());
  });
});
