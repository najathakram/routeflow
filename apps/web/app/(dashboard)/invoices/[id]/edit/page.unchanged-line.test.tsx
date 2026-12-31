import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as React from "react";
import { fireEvent, renderWithProviders, screen, within } from "@/test-utils/render";
import EditInvoicePage from "./page";

/**
 * W-3832: the draft invoice of an order not delivered yet, with 80 pieces stored as 3 Cases of 24. The save keeps the 80
 * pieces of a line nobody changed, so the form shows 80.00 and a total of 100.00, not the 72.00 and 92.00 of 3 whole Cases.
 */
let mockInvoice: Record<string, unknown>;
const previewMutate = jest.fn();
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "inv-1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/invoices", () => ({
  useInvoice: () => ({ data: mockInvoice, isLoading: false, isError: false, refetch: jest.fn() }),
  useUpdateInvoice: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useVoidSale: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/invoice-issued-edit", () => ({
  useInvoiceEditPreview: () => ({ mutate: previewMutate, isPending: false }),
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
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn(async () => ({ data: {} })), post: jest.fn() },
}));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));

type Row = { name: string; qty: number; unitPrice: number; shows: string; total: string };
const table: { row: { boxes: number; unitPrice: number }; rows: Row[] } = JSON.parse(
  readFileSync(
    join(__dirname, "../../../../../../api/src/invoices/unchanged-line.table.json"),
    "utf8",
  ),
);
const LINE = {
  ...table.row,
  id: "li-1",
  orderItemId: "oi-1",
  productId: "p-1",
  description: "Widget",
};
const OTHER = {
  ...{ id: "li-2", orderItemId: "oi-2", productId: "p-2", description: "Gadget" },
  ...{ qty: 5, boxes: null, pieces: null, unitsPerBox: null, unitLabel: null },
  ...{ unitPrice: 4, subtotal: 20 },
};
function open(line: object = {}) {
  mockInvoice = {
    ...{ id: "inv-1", invoiceNumber: "INV-1", customerId: "c1", status: "DRAFT" },
    ...{ customer: { id: "c1", businessName: "Acme Retail" } },
    ...{ orderId: "o1", order: { orderNumber: "ORD-1", status: "PENDING" }, pendingMirror: true },
    ...{ editAction: "EDIT_ORDER", linesEditableBeforeDelivery: true, orderRevisionNumber: 1 },
    ...{ issueDate: "2026-12-20T00:00:00.000Z", updatedAt: "2026-12-21T10:00:00.000Z" },
    ...{ discount: 0, shippingFee: 0, payments: [] },
    items: [{ ...LINE, ...line }, OTHER].map((l) => ({ discount: 0, taxRate: 0, ...l })),
  };
  renderWithProviders(<EditInvoicePage />);
}
const type = (label: string, v: number) => {
  const field = screen.getAllByLabelText(label)[0];
  fireEvent.change(field, { target: { value: String(v) } });
  fireEvent.blur(field);
};
const shown = () => [
  screen.getAllByTestId("line-amount")[0].textContent,
  within(screen.getByTestId("invoice-summary-card")).getByText("Total").nextElementSibling!
    .textContent,
];

describe("invoice edit: a unit line nobody changed shows its stored amount (W-3832)", () => {
  it.each(table.rows.map((r) => [r.name, r] as const))("%s", (_name, r) => {
    open();
    if (r.qty !== table.row.boxes) type("Qty", r.qty);
    if (r.unitPrice !== table.row.unitPrice) type("Unit price", r.unitPrice);
    expect(shown()).toEqual([r.shows, r.total]);
  });

  it("typed and typed back is unchanged; its stored category tax stays in the total", () => {
    open({
      ...{ trackedCategoryId: "cat-1", categoryTaxType: "EXCISE_PER_UNIT", categoryTaxRate: 0.1 },
      ...{ categoryPriceIncludesTax: false, categoryTaxAmount: 8 },
    });
    expect(shown()).toEqual(["$80.00", "$108.00"]);
    type("Qty", 4);
    expect(shown()).toEqual(["$96.00", "$125.60"]);
    type("Qty", 3);
    type("Unit price", 30);
    type("Unit price", 24);
    expect(shown()).toEqual(["$80.00", "$108.00"]);
  });

  it.each([
    ["no size stored", { unitsPerBox: null }, "$80.00", "$100.00"],
    [
      "no size and no split stored",
      { unitsPerBox: null, boxes: null, pieces: null },
      "$80.00",
      "$100.00",
    ],
    ["80 pieces stored at 72.00", { subtotal: 72 }, "$72.00", "$92.00"],
    ["3 Cases + 8 pcs stored at 75.00", { pieces: 8, subtotal: 75 }, "$75.00", "$95.00"],
    [
      "10.00 taken of a discount of 30.00 (W-3647)",
      { lineDiscount: 30, discount: 10, subtotal: 70 },
      "$70.00",
      "$90.00",
    ],
  ])("%s: its stored amount, and the total with it", (_name, line, amount, total) => {
    open(line);
    expect(shown()).toEqual([amount, total]);
  });
});
