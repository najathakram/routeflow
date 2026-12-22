import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen } from "@/test-utils/render";
import EditInvoicePage from "./page";

/** W-2583: the edit page of a SENT sale invoice (server says so: order-linked and editAction EDIT). */
let mockInvoice: Record<string, unknown>;
const updateMutate = jest.fn();
const previewMutate = jest.fn();
const toast = jest.fn();

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "inv-1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast }),
}));
jest.mock("@/lib/api/invoices", () => ({
  useInvoice: () => ({ data: mockInvoice, isLoading: false, isError: false }),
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
  useProducts: () => ({
    data: { data: [{ id: "p-box", name: "Cola box", pricePerUnit: 24, unitsPerBox: 12 }] },
  }),
}));
jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn(), post: jest.fn() } }));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));
jest.mock("../../../credit-notes/_components/CreditMemoForm", () => ({
  useCreditMemoModes: () => ({ products: true, amount: true }),
  CreditMemoForm: ({ open, invoice }: { open: boolean; invoice: { invoiceNumber: string } }) =>
    open ? <div role="dialog" aria-label={`New credit memo for ${invoice.invoiceNumber}`} /> : null,
}));

const caseLine = {
  id: "li-1",
  orderItemId: "oi-1",
  productId: "p-oj",
  description: "Orange juice",
  qty: 48,
  boxes: 2,
  pieces: 0,
  unitsPerBox: 24,
  unitLabel: "Case",
  unitPrice: 20,
  taxRate: 0,
  discount: 0,
};
const invoice = (extra: Record<string, unknown> = {}) => ({
  id: "inv-1",
  invoiceNumber: "INV-x",
  customerId: "c1",
  customer: { id: "c1", businessName: "Acme" },
  orderId: "o1",
  status: "SENT",
  issueDate: "2026-09-20T00:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
  discount: 0,
  shippingFee: 0,
  issuedEditOn: true,
  editAction: "EDIT",
  items: [caseLine],
  payments: [],
  ...extra,
});

const review = async () => {
  await userEvent.setup().click(screen.getByRole("button", { name: /review changes/i }));
  return previewMutate.mock.calls.at(-1)![0];
};

beforeEach(() => {
  [updateMutate, previewMutate, toast].forEach((m) => m.mockReset());
  mockInvoice = invoice();
});

describe("W-2583 sent sale edit", () => {
  it("Case line opens and sends its unit name and count", async () => {
    renderWithProviders(<EditInvoicePage />);
    expect(screen.getByLabelText("Qty")).toHaveValue("2");
    expect(screen.getByText("Case")).toBeInTheDocument();
    const dto = await review();
    expect(dto.items[0]).toMatchObject({ qty: 2, unitLabel: "Case", unitPrice: 20 });
    expect(dto.items[0]).not.toHaveProperty("boxes");
  });

  it("notes and a line in one request", async () => {
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.type(screen.getByPlaceholderText(/add any notes/i), "gate code 4");
    await user.clear(screen.getByLabelText("Qty"));
    await user.type(screen.getByLabelText("Qty"), "3");
    const dto = await review();
    expect(dto).toMatchObject({ notes: "gate code 4" });
    expect(dto.items[0]).toMatchObject({ qty: 3, unitLabel: "Case" });
  });

  it("the sale's fixed fields are read-only, each with a reason", () => {
    renderWithProviders(<EditInvoicePage />);
    for (const name of [/issue date/i, /invoice discount/i, /shipping fee/i, "Disc. $", "Tax %"])
      expect(screen.getByLabelText(name)).toBeDisabled();
    expect(screen.getByText(/issue date stays as sent/i)).toBeInTheDocument();
    expect(screen.getByText(/discount is fixed once/i)).toBeInTheDocument();
    expect(screen.getByText(/shipping is fixed once/i)).toBeInTheDocument();
    expect(screen.getByText(/wording, line discount and tax stay/i)).toBeInTheDocument();
  });

  it("boxed product adds 1 box", async () => {
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /add line item/i }));
    const inputs = screen.getAllByPlaceholderText(/description \/ product/i);
    await user.type(inputs.at(-1)!, "Cola");
    await user.click(await screen.findByRole("button", { name: /cola box/i }));
    const dto = await review();
    expect(dto.items[1]).toMatchObject({ productId: "p-box", qty: 12, boxes: 1, pieces: 0 });
  });

  it("last line removed shows the credit memo message", async () => {
    renderWithProviders(<EditInvoicePage />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Remove line" }));
    expect(
      screen.getByText(
        "Everything came back? Give a credit memo instead. Profit will still count the cost of these goods.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("Add at least one line item.")).toBeNull();
  });
});

describe("W-2583 last-line notice buttons open the existing flows", () => {
  const removeLast = async (extra: Record<string, unknown>) => {
    mockInvoice = invoice(extra);
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Remove line" }));
    return user;
  };

  it.each([
    ["paid", { status: "PAID", paidAmount: 40 }],
    ["part-paid", { status: "PARTIAL", paidAmount: 10 }],
  ])("Give credit memo on a %s sale", async (_n, extra) => {
    const user = await removeLast({ ...extra, voidSaleOffered: true });
    expect(screen.queryByRole("button", { name: "Void sale" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Give credit memo" }));
    expect(screen.getByRole("dialog", { name: "New credit memo for INV-x" })).toBeInTheDocument();
  });

  it("Void sale on an unpaid sale", async () => {
    const user = await removeLast({ paidAmount: 0, voidSaleOffered: true });
    await user.click(screen.getByRole("button", { name: "Void sale" }));
    expect(screen.getByRole("dialog", { name: "Void sale INV-x" })).toBeInTheDocument();
  });
});

describe("W-2583 guards: not a sent sale, as before", () => {
  it.each([
    ["a draft", { status: "DRAFT", editAction: "EDIT", issuedEditOn: false }],
    ["an invoice with no order", { orderId: null }],
  ])("%s keeps its fields editable and its unit refusal", (_n, extra) => {
    mockInvoice = invoice(extra);
    renderWithProviders(<EditInvoicePage />);
    expect(screen.getByText(/can't be edited here yet/i)).toBeInTheDocument();
  });

  it("switch off (the server offers the order edit): not editable", () => {
    mockInvoice = invoice({ editAction: "EDIT_ORDER", editBlocked: { reason: "ORDER_LINKED" } });
    renderWithProviders(<EditInvoicePage />);
    expect(screen.queryByRole("button", { name: /review changes/i })).toBeNull();
  });

  it("an order-less invoice keeps every field open and one line minimum", () => {
    mockInvoice = invoice({ orderId: null, items: [{ ...caseLine, unitLabel: null }] });
    renderWithProviders(<EditInvoicePage />);
    expect(screen.getByLabelText("Disc. $")).toBeEnabled();
    expect(screen.getByLabelText("Tax %")).toBeEnabled();
    expect(screen.getByRole("button", { name: "Remove line" })).toBeDisabled();
  });
});
