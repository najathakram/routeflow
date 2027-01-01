import * as React from "react";
import { fireEvent, renderWithProviders, screen, within } from "@/test-utils/render";
import type { Invoice } from "@/lib/api/invoices";
import { editBody, servedOnly, type LineItemState } from "./_components/edit-body";
import EditInvoicePage from "./page";

/**
 * W-3623: a draft with no order and a line of 3 Cases of 24 at 24.00 (72.00). The server saves such a line
 * (assertNoUnitLineOnIssuedEdit refuses a unit only on a sent or order-linked invoice), so the page opens it and sends its
 * unit and count back. The invoices the server would refuse keep the sentence, said before anything is typed.
 */
let mockInvoice: Record<string, unknown>;
const updateMutate = jest.fn();
const previewMutate = jest.fn();
const mockSetTitle = jest.fn();
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "inv-1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: mockSetTitle }) }));
jest.mock("@/lib/api/invoices", () => ({
  useInvoice: () => ({ data: mockInvoice, isLoading: false, isError: false, refetch: jest.fn() }),
  useUpdateInvoice: () => ({ mutate: updateMutate, mutateAsync: jest.fn(), isPending: false }),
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

const CASES = {
  ...{ id: "li-1", orderItemId: null, productId: "p-1", description: "Widget" },
  ...{ qty: 72, boxes: 3, pieces: 0, unitsPerBox: 24, unitLabel: "Case" },
  ...{ unitPrice: 24, discount: 0, taxRate: 0, subtotal: 72 },
};
const SENT = { status: "SENT", issuedEditOn: true, editAction: "EDIT" };
const OF_ORDER = { orderId: "o1", order: { orderNumber: "ORD-1", status: "DELIVERED" } };

function open(line: object = {}, over: Record<string, unknown> = {}) {
  mockInvoice = {
    ...{ id: "inv-1", invoiceNumber: "INV-1", orderId: null, status: "DRAFT", editAction: "EDIT" },
    ...{ customerId: "c1", customer: { id: "c1", businessName: "Acme Retail" } },
    ...{ issueDate: "2026-09-20T00:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z" },
    ...{ discount: 0, shippingFee: 0, payments: [], items: [{ ...CASES, ...line }] },
    ...over,
  };
  renderWithProviders(<EditInvoicePage />);
}
const type = (label: string, v: string) => {
  const field = screen.getByLabelText(label);
  fireEvent.change(field, { target: { value: v } });
  fireEvent.blur(field);
};
const total = () =>
  within(screen.getByTestId("invoice-summary-card")).getByText("Total").nextElementSibling!
    .textContent;
const amount = () => screen.getByTestId("line-amount").textContent;
const saved = () => {
  fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
  expect(previewMutate).not.toHaveBeenCalled();
  return updateMutate.mock.calls.at(-1)?.[0].items[0];
};
const refusal = () => screen.queryByText(/sold by the .* and can.t be edited here yet/i);
const pageHasH1 = () => mockSetTitle.mock.calls.at(-1)?.[1].pageHasH1;

beforeEach(() => [updateMutate, previewMutate, mockSetTitle].forEach((m) => m.mockReset()));

describe("W-3623: a draft with no order opens with its 3 Cases", () => {
  it("opens on 72.00, and a save with nothing changed sends 3 Cases", () => {
    open();
    expect(refusal()).toBeNull();
    expect(pageHasH1()).toBe(true);
    expect(screen.getByLabelText("Qty")).toHaveValue("3");
    expect(screen.getByText("Cases")).toBeInTheDocument();
    expect([amount(), total()]).toEqual(["$72.00", "$72.00"]);
    const sent = saved();
    expect(sent).toMatchObject({ id: "li-1", qty: 3, unitLabel: "Case", unitPrice: 24 });
    for (const key of ["boxes", "pieces", "unitsPerBox", "promoFreeUnits"])
      expect(sent).not.toHaveProperty(key);
  });

  it("3 to 5 Cases: 120.00", () => {
    open();
    type("Qty", "5");
    expect([amount(), total()]).toEqual(["$120.00", "$120.00"]);
    expect(saved()).toMatchObject({ qty: 5, unitLabel: "Case", unitPrice: 24 });
  });

  it("5 Cases are 120 pieces: a tax of 0.10 a piece adds 12.00", () => {
    open({
      ...{ trackedCategoryId: "cat-1", categoryTaxType: "EXCISE_PER_UNIT", categoryTaxRate: 0.1 },
      ...{ categoryPriceIncludesTax: false, categoryTaxAmount: 7.2 },
    });
    expect(total()).toBe("$79.20");
    type("Qty", "5");
    expect(total()).toBe("$132.00");
  });

  it("a line sold by the Each keeps its count: 5 at 5.00", () => {
    open({
      ...{ unitLabel: "Each", qty: 5, boxes: null, pieces: null, unitsPerBox: 1 },
      ...{ unitPrice: 5, subtotal: 25 },
    });
    expect(amount()).toBe("$25.00");
    expect(saved()).toMatchObject({ qty: 5, unitLabel: "Each", unitPrice: 5 });
  });

  it("the line discount and the tax stay open: this is no sent sale", () => {
    open();
    expect(screen.getByLabelText("Tax %")).toBeEnabled();
    type("Disc. $", "2");
    expect(amount()).toBe("$70.00");
    expect(saved()).toMatchObject({ qty: 3, unitLabel: "Case", discount: 2 });
  });

  it.each([editBody, servedOnly])("%p: Case to Box says so with a blank unit", (body) => {
    const box = { key: "li-1", id: "li-1", productId: "p-1", description: "Widget" };
    const line: LineItemState = {
      ...box,
      ...{ qty: 12, unitsPerBox: 12, unitPrice: 13, taxRate: 0, discount: 0 },
    };
    const header = {
      ...{ issueDate: "2026-09-20", dueDate: "", discount: "0", shippingFee: "0", notes: "" },
      ...{ terms: "", paymentTermsLabel: "", referenceNumber: "", subject: "" },
    };
    const current = { items: [CASES] } as unknown as Invoice;
    const input = { id: "inv-1", expectedUpdatedAt: undefined, header, lines: [line], current };
    const [sent] = body({ ...input, saleEdit: false, orderLines: false }).items;
    expect(sent).toMatchObject({ unitLabel: "", qty: 12, boxes: 1, pieces: 0 });
    const [added] = body({
      ...{ ...input, saleEdit: false, orderLines: false },
      lines: [{ ...line, id: undefined }],
    }).items;
    expect(added).not.toHaveProperty("unitLabel");
  });
});

describe("W-3623: what the server would refuse still says so before anything is typed", () => {
  const stays = () => {
    expect(refusal()).toBeInTheDocument();
    expect(pageHasH1()).toBe(false);
    expect(screen.queryByRole("button", { name: /save changes/i })).toBeNull();
    expect(screen.getByRole("link", { name: /back to invoice/i })).toBeInTheDocument();
  };

  it("a sent invoice with no order: never told to delete a draft", () => {
    open({}, SENT);
    stays();
    expect(screen.queryByText(/delete this draft/i)).toBeNull();
    expect(
      screen.getByText(/add a credit memo or a new invoice to change what is owed/i),
    ).toBeInTheDocument();
  });

  it("a draft of an order that is not edited as a sale", () => {
    open({}, OF_ORDER);
    stays();
    expect(screen.getByText(/delete this draft and create it again/i)).toBeInTheDocument();
  });

  it.each([
    ["loose pieces beside the Cases", { qty: 80, pieces: 8, subtotal: 80 }],
    ["loose pieces only", { qty: 8, boxes: 0, pieces: 8, subtotal: 8 }],
    ["free Cases", { promoFreeUnits: 1, subtotal: 48 }],
    ["a count that isn't stored", { boxes: null, pieces: null }],
    ["a size that isn't stored", { qty: 3, boxes: null, pieces: null, unitsPerBox: null }],
    ["pieces that disagree with the Cases", { qty: 80 }],
  ])("a draft line with %s, which the count alone would lose", (_what, line) => {
    open(line);
    stays();
    expect(screen.getByText(/delete this draft and create it again/i)).toBeInTheDocument();
  });

  it("one such line beside a whole one keeps the whole invoice shut", () => {
    open({}, { items: [CASES, { ...CASES, id: "li-2", qty: 80, pieces: 8 }] });
    stays();
  });
});
