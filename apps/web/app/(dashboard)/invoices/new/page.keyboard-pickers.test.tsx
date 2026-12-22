import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import NewInvoicePage from "./page";

/**
 * W-1870 PR-0 V7: the customer and product suggestions take ArrowDown and Enter from the keyboard, and text typed in a
 * line's product box survives "Add line item".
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

async function openSale() {
  const user = userEvent.setup();
  renderWithProviders(<NewInvoicePage />);
  await user.click(await screen.findByRole("button", { name: /^new invoice/i }));
  return user;
}

describe("W-1870 PR-0 V7: the pickers work from the keyboard", () => {
  it("customer: ArrowDown highlights the suggestion and Enter picks it", async () => {
    const user = await openSale();
    await user.click(screen.getByPlaceholderText(/search customers/i));
    await user.keyboard("{ArrowDown}{Enter}");
    expect(await screen.findByText("Acme Co")).toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/search customers/i)).not.toBeInTheDocument();
  });

  it("product: type, ArrowDown, ArrowDown, Enter picks the second suggestion", async () => {
    const user = await openSale();
    await user.click(screen.getByPlaceholderText(/search customers/i));
    await user.click(await screen.findByText("Acme Co"));
    const box = screen.getAllByPlaceholderText(/description \/ product/i)[0];
    await user.type(box, "g");
    await screen.findByText("Gadget", { selector: "span" });
    await user.keyboard("{ArrowDown}{ArrowDown}{Enter}");
    await waitFor(() => expect(box).toHaveValue("Gadget"));
  });

  it("product: text typed in the line input is kept when Add line item is pressed", async () => {
    const user = await openSale();
    await user.click(screen.getByPlaceholderText(/search customers/i));
    await user.click(await screen.findByText("Acme Co"));
    const box = screen.getAllByPlaceholderText(/description \/ product/i)[0];
    await user.type(box, "Wid");
    await user.click(screen.getByRole("button", { name: /add line item/i }));
    expect(screen.getAllByPlaceholderText(/description \/ product/i)).toHaveLength(2);
    expect(screen.getAllByPlaceholderText(/description \/ product/i)[0]).toHaveValue("Wid");
  });

  it("the scan/search box above the lines keeps its typed text when Add line item is pressed", async () => {
    const user = await openSale();
    await user.click(screen.getByPlaceholderText(/search customers/i));
    await user.click(await screen.findByText("Acme Co"));
    const scan = document.querySelector('input[type="search"]') as HTMLInputElement;
    await user.type(scan, "Wid");
    await user.click(screen.getByRole("button", { name: /add line item/i }));
    expect(scan).toHaveValue("Wid");
  });
});
