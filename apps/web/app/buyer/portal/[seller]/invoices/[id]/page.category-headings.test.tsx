import { invoiceItem } from "@/test-utils/buyer-invoice-fixtures";
import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import type { BuyerInvoiceDetail } from "@/lib/api/buyer";
import Page from "./page";

/**
 * W-1485 R8 (SA-1308): the buyer invoice detail prints a heading over each section of a grouped invoice's stored line
 * order ("Other items" last). An invoice with no grouping renders exactly as before.
 */
const lineFor = (id: string, description: string, productCategoryLabel: string | null) => ({
  ...invoiceItem({
    id,
    description,
    productId: `p-${id}`,
    qty: 1,
    unitPrice: 10,
    discount: 0,
    subtotal: 10,
    priceType: "STANDARD",
    notes: null,
  }),
  productCategoryLabel,
});

function makeInvoice(overrides: Partial<BuyerInvoiceDetail> = {}): BuyerInvoiceDetail {
  return {
    id: "inv-1",
    invoiceNumber: "INV-0001",
    status: "SENT",
    subtotal: 40,
    taxAmount: 0,
    discount: 0,
    shippingFee: 0,
    total: 40,
    dueDate: null,
    sentAt: null,
    viewedAt: null,
    paidAt: null,
    issueDate: "2026-01-01",
    pdfUrl: null,
    notes: null,
    terms: null,
    orderId: null,
    items: [
      lineFor("a", "Acme Cola", "Beverages"),
      lineFor("b", "Acme Chips", "Snacks"),
      lineFor("c", "Acme Water", "beverages "),
      lineFor("d", "Acme Misc", null),
    ],
    payments: [],
    customer: { id: "cust-1", businessName: "Acme Beverages Co" },
    ...overrides,
  };
}

const mockUseBuyerInvoice = jest.fn((..._args: unknown[]) => ({
  data: makeInvoice(),
  isLoading: false,
  isError: false,
}));

jest.mock("next/navigation", () => ({
  useParams: () => ({ seller: "acme", id: "inv-1" }),
  useRouter: () => ({ push: jest.fn() }),
}));

jest.mock("@/lib/buyer-auth-context", () => ({
  ...jest.requireActual("@/lib/buyer-auth-context"),
  useBuyerAuth: () => ({ activeSeller: { id: "seller-1", slug: "acme" }, isLoading: false }),
}));

jest.mock("@/lib/api/buyer", () => ({
  ...jest.requireActual("@/lib/api/buyer"),
  useBuyerInvoice: (...args: unknown[]) => mockUseBuyerInvoice(...args),
}));

jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn(), dismiss: jest.fn() }),
}));

const textRows = () => screen.getAllByRole("row").map((r) => r.textContent ?? "");
const at = (rows: string[], text: string) => rows.findIndex((t) => t.includes(text));

describe("buyer invoice detail: category headings (W-1485)", () => {
  it("a grouped invoice prints Beverages, Snacks, Other items in order, each line after its heading", () => {
    mockUseBuyerInvoice.mockReturnValue({
      data: makeInvoice({ lineGrouping: "category" }),
      isLoading: false,
      isError: false,
    });
    renderWithProviders(<Page />);
    const rows = textRows();
    const order = [
      at(rows, "Beverages"),
      at(rows, "Acme Cola"),
      at(rows, "Acme Water"),
      at(rows, "Snacks"),
      at(rows, "Acme Chips"),
      at(rows, "Other items"),
      at(rows, "Acme Misc"),
    ];
    expect(order.every((i) => i > -1)).toBe(true);
    expect([...order].sort((x, y) => x - y)).toEqual(order);
    expect(screen.getAllByText("Acme Cola")).toHaveLength(1);
  });

  it("an invoice with no grouping shows no Other items and keeps the given order", () => {
    mockUseBuyerInvoice.mockReturnValue({ data: makeInvoice(), isLoading: false, isError: false });
    renderWithProviders(<Page />);
    expect(screen.queryByText("Other items")).toBeNull();
    expect(screen.queryByText("Snacks")).toBeNull();
    const rows = textRows();
    const order = ["Acme Cola", "Acme Chips", "Acme Water", "Acme Misc"].map((t) => at(rows, t));
    expect(order.every((i) => i > -1)).toBe(true);
    expect([...order].sort((x, y) => x - y)).toEqual(order);
  });
});
