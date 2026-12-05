import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import NewInvoicePage from "./page";

/**
 * B1579 N4/N5 (Lens ruling 2026-12-02): a new invoice's notes and terms are seeded once from the business default. A staff
 * member who clears the seeded text must get no note / no terms: the create and the sale send the key as "" (the server
 * stores null). A field nobody touched sends no key, so the server keeps its default ("Order #N" on a sale). Harness from
 * page.create-key-refusal.test.tsx and page.sale-key.test.tsx.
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

let mockSettings: Record<string, unknown> = {};
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => {
      if (url.startsWith("/products/barcode/"))
        return Promise.resolve({ data: { id: "prod-1", name: "Widget", pricePerUnit: "9.99" } });
      if (url === "/settings") return Promise.resolve({ data: mockSettings });
      return Promise.resolve({ data: {} });
    },
    post: () => Promise.resolve({ data: {} }),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [] } }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));

const mockCreateBodies: Array<Record<string, unknown>> = [];
const mockSaleBodies: Array<Record<string, unknown>> = [];
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreateInvoice: () => ({
    mutate: (v: Record<string, unknown>) => mockCreateBodies.push(v),
    mutateAsync: (v: Record<string, unknown>) => {
      mockCreateBodies.push(v);
      return new Promise(() => {});
    },
    isPending: false,
  }),
  useUpdateInvoice: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useCreateInvoiceFromOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useInvoiceSettings: () => ({ data: undefined }),
}));
jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useCreateSale: () => ({
    mutate: (v: Record<string, unknown>) => mockSaleBodies.push(v),
    isPending: false,
  }),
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

const DEFAULTS = { invoiceNotes: "Thanks for your business", invoiceTerms: "Payment due in full" };
const notesBox = () => screen.getByPlaceholderText(/add any notes visible to the customer/i);
const termsBox = () => screen.getByPlaceholderText(/terms and conditions for this invoice/i);

/** Opens the page in a mode, picks the customer, scans one line, and (with defaults) waits for the seed. */
async function open(mode: "sale" | "charge") {
  const user = userEvent.setup();
  renderWithProviders(<NewInvoicePage />);
  await user.click(
    screen.getByRole("button", {
      name: mode === "sale" ? /new sale/i : /other charge \(a fee or correction with no order\)/i,
    }),
  );
  await user.click(screen.getByPlaceholderText(/search customers/i));
  await user.click(await screen.findByText("Acme Co"));
  capturedOnScan!("012345678905");
  await screen.findByDisplayValue("Widget");
  if (mockSettings.invoiceNotes) await screen.findByDisplayValue(DEFAULTS.invoiceNotes);
  return user;
}

describe("B1579: a cleared prefilled note or terms stays cleared on a new invoice", () => {
  beforeEach(() => {
    mockCreateBodies.length = 0;
    mockSaleBodies.length = 0;
    capturedOnScan = undefined;
  });

  it('N4 create: the seeded default note and terms, cleared, are sent as ""', async () => {
    mockSettings = DEFAULTS;
    const user = await open("charge");
    await user.clear(notesBox());
    await user.clear(termsBox());
    await user.click(screen.getByRole("button", { name: /save and send/i }));
    await waitFor(() => expect(mockCreateBodies).toHaveLength(1));
    expect(mockCreateBodies[0].notes).toBe("");
    expect(mockCreateBodies[0].terms).toBe("");
  });

  it('N4 sale: the seeded default note and terms, cleared, are sent as ""', async () => {
    mockSettings = DEFAULTS;
    const user = await open("sale");
    await user.clear(notesBox());
    await user.clear(termsBox());
    await user.click(screen.getByRole("button", { name: /create sale & invoice/i }));
    await waitFor(() => expect(mockSaleBodies).toHaveLength(1));
    expect(mockSaleBodies[0].notes).toBe("");
    expect(mockSaleBodies[0].terms).toBe("");
  });

  it("control: the seeded default, kept, is sent as typed", async () => {
    mockSettings = DEFAULTS;
    const user = await open("charge");
    await user.click(screen.getByRole("button", { name: /save and send/i }));
    await waitFor(() => expect(mockCreateBodies).toHaveLength(1));
    expect(mockCreateBodies[0].notes).toBe(DEFAULTS.invoiceNotes);
    expect(mockCreateBodies[0].terms).toBe(DEFAULTS.invoiceTerms);
  });

  it("N5: no default and never touched sends no note or terms (the server's default applies)", async () => {
    mockSettings = {};
    const user = await open("sale");
    await user.click(screen.getByRole("button", { name: /create sale & invoice/i }));
    await waitFor(() => expect(mockSaleBodies).toHaveLength(1));
    expect(mockSaleBodies[0].notes).toBeUndefined();
    expect(mockSaleBodies[0].terms).toBeUndefined();
  });

  it('a note typed and then deleted is sent as "" (edited counts as touched)', async () => {
    mockSettings = {};
    const user = await open("charge");
    await user.type(notesBox(), "Call first");
    await user.clear(notesBox());
    await user.click(screen.getByRole("button", { name: /save and send/i }));
    await waitFor(() => expect(mockCreateBodies).toHaveLength(1));
    expect(mockCreateBodies[0].notes).toBe("");
    expect(mockCreateBodies[0].terms).toBeUndefined();
  });
});
