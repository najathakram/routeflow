import * as React from "react";

import { PageTitleHeading, PageTitleProvider } from "@/lib/page-title-context";
import { renderWithProviders, screen } from "@/test-utils/render";
import EditInvoicePage from "./page";

/**
 * W-1870 PR-8: the edit page renders its own visible h1 ("Edit invoice INV-...") and the top bar also rendered an
 * sr-only h1 with the invoice number, so a screen reader heard two. The page now says it owns its h1 (OB-13's
 * `setTitle(..., { pageHasH1: true })`), so the top bar renders none. Wired through the REAL title provider.
 */

let mockInvoice: Record<string, unknown> | undefined;
let mockLoading = false;
let mockError = false;

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "inv-1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
}));
jest.mock("@/lib/api/drafts", () => ({ useDrafts: () => ({ data: [] }) }));
jest.mock("@/lib/api/invoices", () => ({
  useInvoice: () => ({ data: mockInvoice, isLoading: mockLoading, isError: mockError }),
  useUpdateInvoice: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: undefined }),
  useCustomer: () => ({ data: undefined, isLoading: false }),
  useCustomerPrices: () => ({ data: undefined, isLoading: false }),
}));
jest.mock("@/lib/api/products", () => ({
  useProductsByIds: () => ({ data: [] }),
  useProducts: () => ({ data: undefined }),
}));
jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn(), post: jest.fn() } }));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));

const draft = () => ({
  id: "inv-1",
  invoiceNumber: "INV-0001",
  customerId: "c1",
  status: "DRAFT",
  issueDate: "2026-09-20T00:00:00.000Z",
  dueDate: "2026-10-20T00:00:00.000Z",
  discount: 0,
  shippingFee: 0,
  items: [
    {
      id: "li-1",
      productId: "p1",
      description: "Item",
      qty: 4,
      boxes: null,
      pieces: null,
      unitsPerBox: null,
      unitPrice: 24,
      discount: 0,
      taxRate: 0,
      subtotal: 96,
    },
  ],
});

describe("edit page heading (W-1870 PR-8)", () => {
  beforeEach(() => {
    mockInvoice = draft();
    mockLoading = false;
    mockError = false;
  });

  function renderPage() {
    renderWithProviders(
      <PageTitleProvider>
        <PageTitleHeading />
        <EditInvoicePage />
      </PageTitleProvider>,
    );
  }

  it("while the invoice loads, the top bar's h1 is the one heading", () => {
    mockInvoice = undefined;
    mockLoading = true;
    renderPage();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  });

  it("when the invoice is not found, the top bar's h1 is the one heading", () => {
    mockInvoice = undefined;
    mockError = true;
    renderPage();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  });

  it("exposes exactly one h1: the page's own, with no second one from the top bar", () => {
    renderWithProviders(
      <PageTitleProvider>
        <PageTitleHeading />
        <EditInvoicePage />
      </PageTitleProvider>,
    );
    const h1s = screen.getAllByRole("heading", { level: 1 });
    expect(h1s.map((h) => h.textContent)).toEqual(["Edit invoice INV-0001"]);
  });
});
