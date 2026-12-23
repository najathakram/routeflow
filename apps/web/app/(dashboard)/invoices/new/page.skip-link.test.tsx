import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import NewInvoicePage from "./page";
import { SkipToContentLink } from "@/components/SkipToContentLink";

/**
 * W-1870 PR-0 B-skip: the dashboard's "Skip to content" link lands focus on the New sale form's first field (the customer search),
 * not on the page's main region (23 Tabs from there).
 */
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn() }),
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
          ? url.endsWith("036000291452")
            ? { id: "prod-2", name: "Gadget", pricePerUnit: "10.00" }
            : { id: "prod-1", name: "Widget", pricePerUnit: "10.00" }
          : url === "/settings"
            ? { taxRate: 0 }
            : {},
      }),
    ),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({
    data: {
      data: [
        { id: "prod-1", name: "Widget", pricePerUnit: "10.00" },
        { id: "prod-2", name: "Gadget", pricePerUnit: "12.00" },
      ],
    },
  }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreateInvoice: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useUpdateInvoice: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useCreateInvoiceFromOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useInvoiceSettings: () => ({ data: undefined }),
}));
const saleMutate = jest.fn();
jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useCreateSale: () => ({ mutate: saleMutate, isPending: false }),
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

function Shell() {
  return (
    <div>
      <SkipToContentLink />
      <main id="main-content" tabIndex={-1}>
        <NewInvoicePage />
      </main>
    </div>
  );
}

describe("W-1870 PR-0 B-skip: the skip link lands on the form", () => {
  it("on a New sale, activating Skip to content focuses the customer field", async () => {
    const user = userEvent.setup();
    renderWithProviders(<Shell />);
    await user.click(await screen.findByRole("button", { name: /^new invoice/i }));
    await user.click(screen.getByText("Skip to content"));
    expect(screen.getByPlaceholderText(/search customers/i)).toHaveFocus();
  });

  it("on the chooser the link lands on the New sale card (2 keys: Tab, Enter), not the main region (W-1870 r2 F01)", async () => {
    const user = userEvent.setup();
    renderWithProviders(<Shell />);
    await user.click(screen.getByText("Skip to content"));
    const card = await screen.findByRole("button", { name: /^new invoice/i });
    expect(card).toHaveFocus();
    expect(document.getElementById("main-content")).not.toHaveFocus();
  });

  it("Enter on the New sale card puts focus in the customer search, never on BODY (W-1870 r2 F01)", async () => {
    const user = userEvent.setup();
    renderWithProviders(<Shell />);
    await user.click(screen.getByText("Skip to content"));
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.getByPlaceholderText(/search customers/i)).toHaveFocus());
    expect(document.body).not.toHaveFocus();
  });

  it("with no form and no chooser card the link would land on the main region", async () => {
    const user = userEvent.setup();
    renderWithProviders(
      <div>
        <SkipToContentLink />
        <main id="main-content" tabIndex={-1} />
      </div>,
    );
    await user.click(screen.getByText("Skip to content"));
    expect(document.getElementById("main-content")).toHaveFocus();
  });
});
