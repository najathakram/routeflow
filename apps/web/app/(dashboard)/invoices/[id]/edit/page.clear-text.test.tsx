import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen } from "@/test-utils/render";
import EditInvoicePage from "./page";

/**
 * B1579 N7 harness, copied from page.stale-h4.test.tsx (H4).
 */

let mockInvoice: Record<string, unknown> | undefined;
const updateMutate = jest.fn();

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "inv-1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/invoices", () => ({
  useInvoice: () => ({ data: mockInvoice, isLoading: false, isError: false }),
  useUpdateInvoice: () => ({ mutate: updateMutate, mutateAsync: jest.fn(), isPending: false }),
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

const draft = (items: unknown[], extra: Record<string, unknown> = {}) => ({
  id: "inv-1",
  invoiceNumber: "INV-0001",
  customerId: "c1",
  status: "DRAFT",
  issueDate: "2026-09-20T00:00:00.000Z",
  discount: 0,
  shippingFee: 0,
  items,
  ...extra,
});

const OPENED = "2026-10-13T10:00:00.000Z";

const GUM = [{ id: "li-1", description: "Gum", qty: 1, unitPrice: 2, taxRate: 0, discount: 0 }];

/**
 * B1579 N7 (bundled, same class): on web edit a stored note or terms could not be cleared. The form sent
 * `notes.trim() || undefined`, so a blanked field sent no key and the server kept the old text. W-663: "" clears.
 */
describe("B1579 N7: web edit clears a stored note and terms", () => {
  beforeEach(() => updateMutate.mockReset());

  it('clearing the stored note and terms sends them as ""', async () => {
    const user = userEvent.setup();
    mockInvoice = draft(GUM, { updatedAt: OPENED, notes: "Old note", terms: "Old terms" });
    renderWithProviders(<EditInvoicePage />);
    await user.clear(screen.getByPlaceholderText(/add any notes for the customer/i));
    await user.clear(screen.getByPlaceholderText(/e\.g\. net 30, payment due/i));
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    expect(updateMutate).toHaveBeenCalledTimes(1);
    expect(updateMutate.mock.calls[0][0]).toMatchObject({ notes: "", terms: "" });
  });

  it("control: an untouched stored note and terms are sent as they are", async () => {
    mockInvoice = draft(GUM, { updatedAt: OPENED, notes: "Old note", terms: "Old terms" });
    renderWithProviders(<EditInvoicePage />);
    await userEvent.setup().click(screen.getByRole("button", { name: /save changes/i }));
    expect(updateMutate.mock.calls[0][0]).toMatchObject({ notes: "Old note", terms: "Old terms" });
  });
});
