import * as React from "react";
import userEvent from "@testing-library/user-event";
import { act, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import NewInvoicePage from "./page";
import { heldInvoiceNote } from "@/lib/held-invoice-note";

/**
 * W-3530: a private note typed on New invoice is never part of the sale, so the sale cannot fail or wait because of it;
 * the opened invoice gets it (components/InvoiceNote.test.tsx has that half). Harness from page.sale-key.test.tsx.
 */

const mockPush = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
}));

let mockCustomers: Array<Record<string, unknown>> = [];
const mockCreateSale = jest.fn();
const mockToast = jest.fn();
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: { data: mockCustomers } }),
  useCustomerPrices: () => ({ data: [] }),
}));

let mockBarcodeProduct: Record<string, unknown> | undefined;
const mockApiPost = jest.fn();
const mockApiPatch = jest.fn();
const mockApiGet = jest.fn((url: string) => {
  if (url.startsWith("/products/barcode/")) {
    return mockBarcodeProduct
      ? Promise.resolve({ data: mockBarcodeProduct })
      : Promise.reject(new Error("not found"));
  }
  return Promise.resolve({ data: {} });
});
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [] } }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));

const createInvoiceMutate = jest.fn();
const createInvoiceMutateAsync = jest.fn();
const updateInvoiceMutate = jest.fn();
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreateInvoice: () => ({
    mutate: createInvoiceMutate,
    mutateAsync: createInvoiceMutateAsync,
    isPending: false,
  }),
  useUpdateInvoice: () => ({
    mutate: updateInvoiceMutate,
    mutateAsync: jest.fn(),
    isPending: false,
  }),
  useCreateInvoiceFromOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useInvoiceSettings: () => ({ data: undefined }),
}));

jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useCreateSale: () => ({ mutate: mockCreateSale, isPending: false }),
  useUninvoicedOrders: () => ({ orders: [], isLoading: false }),
}));

jest.mock("@/lib/api/margin", () => ({
  useMarginConfig: () => ({ data: undefined }),
  floorForCategory: () => null,
}));
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategories: () => ({ data: [] }),
}));

jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => mockApiGet(url),
    post: (...args: unknown[]) => mockApiPost(...args),
    patch: (...args: unknown[]) => mockApiPatch(...args),
    delete: jest.fn(),
  },
}));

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

jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));

const WIDGET = { id: "prod-1", name: "Widget", pricePerUnit: "9.99" };

const submit = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(screen.getByRole("button", { name: /issue invoice/i }));
};
const callOpts = (n: number) =>
  mockCreateSale.mock.calls[n][1] as {
    onSuccess: (r: unknown) => void;
    onError: (e: unknown) => void;
  };

async function openSaleWithLine(form = <NewInvoicePage />) {
  const user = userEvent.setup();
  renderWithProviders(form);
  await user.click(await screen.findByRole("button", { name: /^new invoice/i }));
  await user.click(screen.getByPlaceholderText(/search customers/i));
  await user.click(await screen.findByText("Acme Co"));
  capturedOnScan!("012345678905");
  await screen.findByDisplayValue("Widget");
  return user;
}

describe("the private note on New invoice (W-3530)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    sessionStorage.clear();
    mockCustomers = [{ id: "cust-1", businessName: "Acme Co" }];
    mockBarcodeProduct = WIDGET;
    mockApiPost.mockResolvedValue({ data: {} });
    mockApiPatch.mockRejectedValue(new Error("Network Error"));
  });

  const typeNote = (user: ReturnType<typeof userEvent.setup>) =>
    user.type(screen.getByRole("textbox", { name: "Private note" }), "ACME-SECRET-NOTE");

  it("the sale goes out without it, and the invoice opens with it although its own save failed", async () => {
    const user = await openSaleWithLine();
    await typeNote(user);
    await submit(user);
    await waitFor(() => expect(mockCreateSale).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(mockCreateSale.mock.calls[0][0])).not.toContain("ACME-SECRET-NOTE");
    expect(mockApiPatch).not.toHaveBeenCalled();

    act(() => callOpts(0).onSuccess({ id: "inv-1" }));
    expect(mockPush).toHaveBeenCalledWith("/invoices/inv-1");
    expect(mockApiPatch).toHaveBeenCalledWith("/invoices/inv-1/note", {
      note: "ACME-SECRET-NOTE",
      expected: null,
    });
    expect(heldInvoiceNote("inv-1")).toBe("ACME-SECRET-NOTE");
  });

  it("no answer to the sale: the invoice it did make still gets the note", async () => {
    const user = await openSaleWithLine();
    await typeNote(user);
    await submit(user);
    await waitFor(() => expect(mockCreateSale).toHaveBeenCalledTimes(1));
    act(() =>
      callOpts(0).onError({
        response: { status: 400, data: { invoiceId: "inv-9", orderId: "o" } },
      }),
    );
    await user.click(await screen.findByRole("link", { name: /open/i }));
    expect(heldInvoiceNote("inv-9")).toBe("ACME-SECRET-NOTE");
  });

  it("nothing typed: nothing kept and nothing sent", async () => {
    const user = await openSaleWithLine();
    await submit(user);
    await waitFor(() => expect(mockCreateSale).toHaveBeenCalledTimes(1));
    act(() => callOpts(0).onSuccess({ id: "inv-1" }));
    expect(sessionStorage).toHaveLength(0);
    expect(mockApiPatch).not.toHaveBeenCalled();
  });
});
