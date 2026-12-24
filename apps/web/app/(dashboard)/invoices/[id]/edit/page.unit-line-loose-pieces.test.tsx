import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import EditInvoicePage from "./page";

/**
 * W-2801: a sent sale's line of 3 Cases + 8 pcs (44 pieces at 24.00 a Case, 88.00). The server keeps those 44 pieces while
 * the count stays 3, so the page says so before Save: the pieces under the count, and every amount worked out on 44,
 * and counted in the total by product. Another count is whole Cases, on the page as on the server.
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

const PART = {
  ...{ id: "li-1", orderItemId: "oi-1", productId: "p-1", description: "Widget" },
  product: { id: "p-1", name: "Widget", unit: "each", parentProductId: null },
  ...{ qty: 44, boxes: 3, pieces: 8, unitsPerBox: 12, unitLabel: "Case" as string | null },
  ...{ unitPrice: 24, discount: 0, taxRate: 0, subtotal: 88 },
};
const WHOLE = { ...PART, qty: 36, pieces: 0, subtotal: 72 };
const EACH = {
  ...PART,
  ...{ qty: 5, boxes: null, pieces: null, unitsPerBox: 1, unitLabel: "Each" },
  ...{ unitPrice: 5, subtotal: 25 },
};

/** Opens Edit invoice on a sent sale with this line. */
function open(line: object, over: Record<string, unknown> = {}) {
  mockInvoice = {
    ...{ id: "inv-1", invoiceNumber: "INV-1", orderId: "o1", status: "SENT" },
    ...{ customerId: "c1", customer: { id: "c1", businessName: "Acme Retail" } },
    ...{ issueDate: "2026-09-20T00:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z" },
    ...{ issuedEditOn: true, editAction: "EDIT", discount: 0, shippingFee: 0, payments: [] },
    items: [line],
    ...over,
  };
  renderWithProviders(<EditInvoicePage />);
}
const type = (label: string, v: string) => {
  const field = screen.getByLabelText(label);
  fireEvent.change(field, { target: { value: v } });
  fireEvent.blur(field);
};
/** The loose pieces, the line's amount, the subtotal, and the total (summary and beside Save). */
const shown = () => {
  const summary = within(screen.getByTestId("invoice-summary-card"));
  const sum = (name: string) => summary.getByText(name).nextElementSibling!.textContent;
  const bar = document.querySelector("[data-bar-total]")!.lastElementChild!.textContent;
  return {
    loose: screen.queryByTestId("unit-line-loose")?.textContent ?? null,
    amount: screen.getByTestId("line-amount").textContent,
    subtotal: sum("Subtotal"),
    totals: [...new Set([sum("Total"), bar])].join(),
  };
};
const all = (amount: string, loose: string | null = null, totals = amount) => ({
  ...{ loose, amount, subtotal: amount, totals },
});
const LOOSE = "+ 8 pcs";

beforeEach(() => previewMutate.mockReset());

describe("invoice edit: 3 Cases + 8 pcs says its 44 pieces before Save (W-2801)", () => {
  it("opens as the invoice holds it: 3 Cases + 8 pcs, 88.00", async () => {
    open(PART);
    expect(shown()).toEqual(all("$88.00", LOOSE));
    expect(screen.getByLabelText("Qty")).toHaveValue("3");
    expect(screen.getByText("Cases")).toBeInTheDocument();
  });

  it.each([
    ["30", "$110.00"],
    ["20", "$73.33"],
  ])("a new price of %s is worked out on 44 pieces; the save sends the count", async (p, sum) => {
    open(PART);
    type("Unit price", p);
    expect(shown()).toEqual(all(sum, LOOSE));
    fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() => expect(previewMutate).toHaveBeenCalled());
    const [sent] = previewMutate.mock.calls[0][0].items;
    expect(sent).toMatchObject({ id: "li-1", qty: 3, unitLabel: "Case", unitPrice: Number(p) });
    expect(sent).not.toHaveProperty("boxes");
    expect(sent).not.toHaveProperty("pieces");
    expect(sent).not.toHaveProperty("storedLine");
  });

  it("another count is whole Cases, and the pieces are back with the 3", async () => {
    open(PART);
    type("Qty", "4");
    expect(shown()).toEqual(all("$96.00"));
    type("Qty", "2");
    expect(shown()).toEqual(all("$48.00"));
    type("Qty", "3");
    expect(shown()).toEqual(all("$88.00", LOOSE));
    type("Unit price", "30");
    type("Qty", "4");
    expect(shown()).toEqual(all("$120.00"));
  });

  it("the unit's word follows the count, on a whole line as on a part one", () => {
    const word = () => screen.getByLabelText("Qty").nextElementSibling!.textContent;
    open(WHOLE);
    expect(word()).toBe("Cases");
    type("Qty", "4");
    expect(word()).toBe("Cases");
    type("Qty", "1");
    expect(word()).toBe("Case");
  });

  it.each([
    ["a sales tax of 10%", { taxRate: 0.1 }, {}, "$96.80", "$121.00"],
    ["an invoice discount", {}, { discount: 10 }, "$78.00", "$100.00"],
    ["a shipping fee", {}, { shippingFee: 5 }, "$93.00", "$115.00"],
  ])("with %s: opens on the stored total, 30.00 is on 44", async (_what, line, over, was, now) => {
    open({ ...PART, ...line }, over);
    expect(shown()).toEqual(all("$88.00", LOOSE, was));
    type("Unit price", "30");
    expect(shown()).toEqual(all("$110.00", LOOSE, now));
  });

  it("a line discount comes off the 44 pieces: 83.00", async () => {
    open({ ...PART, discount: 5, subtotal: 83 });
    expect(shown()).toEqual(all("$83.00", LOOSE));
  });

  it("the total by product counts the loose pieces while the line keeps them", async () => {
    open(PART, { items: [PART, { ...WHOLE, id: "li-2", orderItemId: "oi-2" }] });
    const block = await screen.findByRole("region", { name: "Total by product" });
    const counted = () => block.textContent!.replace(/\u00a0/g, " ").split("Widget")[1];
    const qty = (v: string) =>
      fireEvent.change(screen.getAllByLabelText("Qty")[0], { target: { value: v } });
    expect(counted()).toBe("6 cases · 8 pcs");
    fireEvent.change(screen.getAllByLabelText("Unit price")[0], { target: { value: "30" } });
    expect(counted()).toBe("6 cases · 8 pcs");
    qty("4");
    expect(counted()).toBe("7 cases");
    qty("3");
    expect(counted()).toBe("6 cases · 8 pcs");
  });

  it.each([
    ["3 Cases", WHOLE, "$72.00"],
    ["5 Each", EACH, "$25.00"],
    ["3 boxes + 8 pcs", { ...PART, unitLabel: null }, "$88.00"],
    ["a single line of 5", { ...EACH, unitLabel: null, unitsPerBox: null }, "$25.00"],
    ["0 Cases + 8 pcs (W-2841)", { ...PART, qty: 8, boxes: 0, subtotal: 16 }, "$0.00"],
  ])("control: %s is as today", (_what, line, amount) => {
    open(line);
    expect(shown()).toEqual(all(amount));
  });
});

describe("invoice edit: 0 Cases + 8 pcs shows its amount and saves (W-2871)", () => {
  const ZERO = { ...PART, qty: 8, boxes: 0, subtotal: 16 };
  const save = async () => {
    const calls = previewMutate.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() => expect(previewMutate).toHaveBeenCalledTimes(calls + 1));
    return previewMutate.mock.calls[calls][0];
  };
  const sentAsStored = { id: "li-1", qty: 0, unitLabel: "Case" };

  it("opens on its real amount: 0 Cases + 8 pcs, 16.00", () => {
    open(ZERO);
    expect(shown()).toEqual(all("$16.00", LOOSE));
    expect(screen.getByLabelText("Qty")).toHaveValue("0");
  });

  it.each([
    ["30", "$20.00"],
    ["20", "$13.33"],
  ])("a new price of %s is on the 8 pieces, and it saves twice", async (p, sum) => {
    open(ZERO);
    type("Unit price", p);
    expect(shown()).toEqual(all(sum, LOOSE));
    for (let i = 0; i < 2; i++) {
      const sent = await save();
      expect(sent.items[0]).toMatchObject({ ...sentAsStored, unitPrice: Number(p) });
    }
  });

  it.each([
    ["a note", "Notes", "Leave at the back"],
    ["a due date", "Due date", "2026-10-30"],
  ])("%s alone saves, twice", async (_what, label, value) => {
    open(ZERO);
    type(label, value);
    for (let i = 0; i < 2; i++) {
      expect((await save()).items[0]).toMatchObject(sentAsStored);
    }
  });

  it("another count is whole Cases, and 0 is its 8 pieces again", () => {
    open(ZERO);
    type("Qty", "1");
    expect(shown()).toEqual(all("$24.00"));
    type("Qty", "0");
    expect(shown()).toEqual(all("$16.00", LOOSE));
  });

  it("a line that is truly 0 is still refused, in today's words", () => {
    open(WHOLE);
    type("Qty", "0");
    fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
    expect(screen.getByText("All quantities must be greater than 0.")).toBeInTheDocument();
    expect(previewMutate).not.toHaveBeenCalled();
  });
});
