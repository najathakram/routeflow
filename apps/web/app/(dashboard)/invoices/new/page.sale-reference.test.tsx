import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
jest.mock("@/lib/tenant-timezone", () => ({
  ...jest.requireActual("@/lib/tenant-timezone"),
  useTenantToday: () => "2026-10-26",
}));

import NewInvoicePage from "./page";

/** W-2585: the sale body carries the typed Reference / PO and Subject; empty fields send no key. */

jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: { data: [{ id: "cust-1", businessName: "Acme Co" }] } }),
  useCustomerPrices: () => ({ data: [] }),
}));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [] } }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreateInvoice: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useUpdateInvoice: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useCreateInvoiceFromOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useInvoiceSettings: () => ({ data: undefined }),
}));
const mockCreateSale = jest.fn();
jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useCreateSale: () => ({ mutate: mockCreateSale, isPending: false }),
  useUninvoicedOrders: () => ({ orders: [], isLoading: false }),
}));
jest.mock("@/lib/api/margin", () => ({
  useMarginConfig: () => ({ data: undefined }),
  floorForCategory: () => null,
}));
jest.mock("@/lib/api/tracked-categories", () => ({ useTrackedCategories: () => ({ data: [] }) }));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) =>
      Promise.resolve({
        data: url.startsWith("/products/barcode/")
          ? { id: "prod-1", name: "Widget", pricePerUnit: "9.99" }
          : {},
      }),
    post: jest.fn(),
    patch: jest.fn(),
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

async function sell(reference: string, subject: string) {
  const user = userEvent.setup();
  renderWithProviders(<NewInvoicePage />);
  await user.click(await screen.findByRole("button", { name: /^new invoice/i }));
  await user.click(screen.getByPlaceholderText(/search customers/i));
  await user.click(await screen.findByText("Acme Co"));
  capturedOnScan!("012345678905");
  await screen.findByDisplayValue("Widget");
  if (reference) await user.type(screen.getByPlaceholderText(/e\.g\. PO-1234/), reference);
  if (subject) await user.type(screen.getByPlaceholderText("What is this invoice for?"), subject);
  await user.click(screen.getByRole("button", { name: /^issue invoice$/i }));
  await waitFor(() => expect(mockCreateSale).toHaveBeenCalledTimes(1));
  return mockCreateSale.mock.calls[0][0] as Record<string, unknown>;
}

describe("W-2585: Reference / PO and Subject on the sale", () => {
  beforeEach(() => jest.clearAllMocks());

  it("New invoice posts Reference / PO and Subject", async () => {
    const body = await sell("  PO-9 ", " Spring order ");
    expect(body.referenceNumber).toBe("PO-9");
    expect(body.subject).toBe("Spring order");
  });

  it("empty (or blank) Reference and Subject send neither key", async () => {
    const body = await sell("   ", "");
    expect(body).not.toHaveProperty("referenceNumber");
    expect(body).not.toHaveProperty("subject");
  });
});
