import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor, act } from "@/test-utils/render";
import NewInvoicePage from "./page";
import { codedToastCopy } from "@/lib/generic-toast-copy";

/**
 * C-1 PR 1b on the New invoice page: a create the API refuses with 409 REGULATED_AUTH_REQUIRED opens the License modal
 * (plain invoice: three exits and a 24-hour override; bill-an-order: the order's id, no toast that sends the user away).
 */
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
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
          ? { id: "prod-1", name: "Widget", pricePerUnit: "9.99" }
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
  useProducts: () => ({ data: { data: [] } }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));
const createMutate = jest.fn();
const fromOrderMutate = jest.fn();
const saleMutate = jest.fn();
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreateInvoice: () => ({ mutate: createMutate, mutateAsync: jest.fn(), isPending: false }),
  useUpdateInvoice: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useCreateInvoiceFromOrder: () => ({ mutate: fromOrderMutate, isPending: false }),
  useInvoiceSettings: () => ({ data: undefined }),
}));
jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useCreateSale: () => ({ mutate: saleMutate, isPending: false }),
  useUninvoicedOrders: () => ({
    orders: [
      { id: "ord-9", orderNumber: "SO-9", lineItems: [], total: "10.00", status: "DELIVERED" },
    ],
    isLoading: false,
  }),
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

const refusal = {
  response: {
    status: 409,
    data: {
      code: "REGULATED_AUTH_REQUIRED",
      blockedCategories: [
        { trackedCategoryId: "cat-1", categoryName: "Tobacco", reason: "NO_AUTH" },
      ],
    },
  },
};

async function pickCustomer(basis: RegExp) {
  const user = userEvent.setup();
  renderWithProviders(<NewInvoicePage />);
  await user.click(await screen.findByRole("button", { name: basis }));
  await user.click(screen.getByPlaceholderText(/search customers/i));
  await user.click(await screen.findByText("Acme Co"));
  return user;
}

beforeEach(() => {
  jest.clearAllMocks();
  capturedOnScan = undefined;
});

describe("C-1 PR 1b - New invoice page license guard", () => {
  it("W1: a plain create refused for a license opens the License modal, not an error toast", async () => {
    const user = await pickCustomer(/fee or correction/i);
    capturedOnScan!("012345678905");
    await screen.findByDisplayValue("Widget");
    await user.click(screen.getByRole("button", { name: /save and issue/i }));
    expect(createMutate).toHaveBeenCalledTimes(1);
    act(() => createMutate.mock.calls[0][1].onError(refusal));
    expect(await screen.findByText("License needed")).toBeInTheDocument();
    expect(screen.getByText("Acme Co has no license on file for Tobacco.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Remove Tobacco items/ })).toBeInTheDocument();
    expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
  });

  it("W-3425: Undo for a removed line waits while the window is open", async () => {
    const user = await pickCustomer(/fee or correction/i);
    await act(async () => capturedOnScan!("012345678905"));
    await screen.findByDisplayValue("Widget");
    await user.click(screen.getByRole("button", { name: /add line item/i }));
    await user.click(screen.getAllByTitle("Remove item")[1]);
    expect(screen.getByText("Removed item")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /save and issue/i }));
    act(() => createMutate.mock.calls[0][1].onError(refusal));
    expect(await screen.findByText("License needed")).toBeInTheDocument();
    expect(screen.queryByText("Removed item")).toBeNull();
    await user.keyboard("{Escape}");
    expect(await screen.findByText("Removed item")).toBeInTheDocument();
  });

  it("W2: a bill-an-order refusal opens the modal (no Remove exit) instead of the dead-end toast", async () => {
    const user = await pickCustomer(/bill an order/i);
    await user.click(await screen.findByRole("button", { name: "Bill whole order" }));
    expect(fromOrderMutate).toHaveBeenCalledWith("ord-9", expect.anything());
    act(() => fromOrderMutate.mock.calls[0][1].onError(refusal));
    expect(await screen.findByText("License needed")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Remove Tobacco items/ })).not.toBeInTheDocument();
    expect(mockToast).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: "License required for a regulated line" }),
    );
  });

  it("a coded bill-an-order refusal shows its own sentence", async () => {
    const coded = {
      response: { status: 409, data: { code: "ORDER_INVOICES_NEED_REVIEW", message: "raw" } },
    };
    const user = await pickCustomer(/bill an order/i);
    await user.click(await screen.findByRole("button", { name: "Bill whole order" }));
    act(() => fromOrderMutate.mock.calls[0][1].onError(coded));
    expect(codedToastCopy(coded)).toBeTruthy();
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ description: codedToastCopy(coded), variant: "error" }),
    );
  });

  it("any other bill-an-order failure still toasts", async () => {
    const user = await pickCustomer(/bill an order/i);
    await user.click(await screen.findByRole("button", { name: "Bill whole order" }));
    act(() => fromOrderMutate.mock.calls[0][1].onError(new Error("boom")));
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Could not create the invoice", variant: "error" }),
    );
  });
});
