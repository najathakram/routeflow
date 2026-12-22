import * as React from "react";
import userEvent from "@testing-library/user-event";
import { act, renderWithProviders, screen } from "@/test-utils/render";
import EditInvoicePage from "./page";

/**
 * W-2680: typing in a product line's box only searches. The line keeps its product, pack, price and
 * stored id until another product is picked; 10 boxes must never turn into 120 units.
 */

const updateMutate = jest.fn();
const previewMutate = jest.fn();
let mockInvoice: Record<string, unknown>;
let mockCreated: Record<string, unknown>;
let mockOnScan: ((code: string) => void) | undefined;

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "inv-1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/invoices", () => ({
  useInvoice: () => ({ data: mockInvoice, isLoading: false, isError: false }),
  useUpdateInvoice: () => ({ mutate: updateMutate, mutateAsync: jest.fn(), isPending: false }),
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
    data: {
      data: [
        { id: "p-cola", name: "Acme Cola", pricePerUnit: 24, unitsPerBox: 12 },
        { id: "p-lime", name: "Acme Lime", pricePerUnit: 30, unitsPerBox: 24 },
      ],
    },
  }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn(() => Promise.reject(new Error("not found"))), post: jest.fn() },
}));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: (p: {
    isOpen: boolean;
    onCreated: (x: unknown) => void;
    onClose: () => void;
  }) =>
    p.isOpen ? (
      <>
        <button onClick={() => p.onCreated(mockCreated)}>Save new product</button>
        <button onClick={p.onClose}>Close new product</button>
      </>
    ) : null,
}));
jest.mock("@/components/BarcodeScannerButton", () => ({
  BarcodeScannerButton: (p: { onScan: (code: string) => void }) => {
    mockOnScan = p.onScan;
    return null;
  },
}));

const cola = {
  id: "li-1",
  productId: "p-cola",
  description: "Acme Cola",
  qty: 120,
  boxes: 10,
  pieces: 0,
  unitsPerBox: 12,
  unitPrice: 24,
  taxRate: 0,
  discount: 0,
};
const invoice = (extra: Record<string, unknown> = {}) => ({
  id: "inv-1",
  invoiceNumber: "INV-0001",
  customerId: "c1",
  status: "DRAFT",
  issueDate: "2026-09-20T00:00:00.000Z",
  discount: 0,
  shippingFee: 0,
  items: [cola],
  ...extra,
});

const box = () =>
  screen.getAllByPlaceholderText(/search for a product|description \/ product/i)[0]!;
const total = () =>
  screen.getAllByText("Total").find((el) => el.tagName === "DT")!.nextSibling!.textContent;
const open = () => {
  renderWithProviders(<EditInvoicePage />);
  return userEvent.setup();
};
const save = async (user: ReturnType<typeof userEvent.setup>) => {
  // An issued invoice reads "Review changes": its body goes to the preview first.
  await user.click(screen.getByRole("button", { name: /(save|review) changes/i }));
  const [body] = (updateMutate.mock.calls[0] ?? previewMutate.mock.calls[0])!;
  return (body as { items: Array<Record<string, unknown>> }).items;
};
const kept = { id: "li-1", productId: "p-cola", qty: 120, boxes: 10, pieces: 0, unitPrice: 24 };

beforeEach(() => {
  updateMutate.mockReset();
  previewMutate.mockReset();
  mockInvoice = invoice();
  mockCreated = { id: "p-new", name: "Acme New", pricePerUnit: 36, unitsPerBox: 6 };
});

describe("W-2680 typing in a product line's box", () => {
  it.each([
    ["a draft with no order", {}],
    ["an order draft with the switch off", { orderId: "o1" }],
    ["an issued invoice with no order", { status: "SENT", issuedEditOn: true, editAction: "EDIT" }],
  ])("on %s, typing and leaving keeps the 10 boxes", async (_name, extra) => {
    mockInvoice = invoice(extra);
    const user = open();
    await user.type(box(), "x");
    await user.tab();
    expect(total()).toBe("$240.00");
    expect(box()).toHaveValue("Acme Cola");
    expect((await save(user))[0]).toMatchObject(kept);
  });

  it("clearing the box and clicking outside brings the name back", async () => {
    const user = open();
    await user.clear(box());
    await user.click(document.body);
    expect(box()).toHaveValue("Acme Cola");
    expect((await save(user))[0]).toMatchObject(kept);
  });

  it("Escape then leaving keeps the line", async () => {
    const user = open();
    await user.type(box(), "x{Escape}");
    await user.tab();
    expect(box()).toHaveValue("Acme Cola");
    expect((await save(user))[0]).toMatchObject(kept);
  });

  it("a locked legacy line stays locked", async () => {
    mockInvoice = invoice({ items: [{ ...cola, qty: 4, boxes: 2, pieces: 1, unitsPerBox: null }] });
    const user = open();
    await user.type(box(), "x");
    await user.tab();
    expect(screen.getByTestId("locked-line")).toBeInTheDocument();
  });

  it("picking the same product again keeps the line", async () => {
    const user = open();
    await user.type(box(), "x");
    await user.click(await screen.findByRole("button", { name: /^acme cola/i }));
    expect((await save(user))[0]).toMatchObject(kept);
  });

  const setPrice = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.clear(screen.getByLabelText("Unit price"));
    await user.type(screen.getByLabelText("Unit price"), "20");
  };

  it.each([
    ["a draft", {}],
    ["a sent sale", { status: "SENT", orderId: "o1", issuedEditOn: true, editAction: "EDIT" }],
  ])("on %s, picking the same product again keeps a hand-set price", async (_name, extra) => {
    mockInvoice = invoice(extra);
    const user = open();
    await setPrice(user);
    await user.type(box(), "x");
    await user.click(await screen.findByRole("button", { name: /^acme cola/i }));
    expect((await save(user))[0]).toMatchObject({ ...kept, unitPrice: 20 });
  });

  it("picking another boxed product makes a new line on its pack and price", async () => {
    const user = open();
    await setPrice(user);
    await user.type(box(), "x");
    await user.click(await screen.findByRole("button", { name: /^acme lime/i }));
    const [line] = await save(user);
    expect(line).toMatchObject({
      productId: "p-lime",
      qty: 120,
      boxes: 5,
      pieces: 0,
      unitPrice: 30,
    });
    expect(line).not.toHaveProperty("id");
  });

  const create = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.type(box(), "zz");
    await user.click(await screen.findByRole("button", { name: /create new product/i }));
    await user.click(screen.getByRole("button", { name: "Save new product" }));
  };

  it("Create product (boxed) from a boxed line is a new line of 1 box", async () => {
    const user = open();
    await create(user);
    const [line] = await save(user);
    expect(line).toMatchObject({ productId: "p-new", qty: 6, boxes: 1, pieces: 0 });
    expect(line).not.toHaveProperty("id");
  });

  it("Create product (not boxed) from a boxed line takes no old pack", async () => {
    mockCreated = { id: "p-new", name: "Acme New", pricePerUnit: 3, unitsPerBox: null };
    const user = open();
    await create(user);
    const [line] = await save(user);
    expect(line).toMatchObject({ productId: "p-new" });
    expect(line).not.toHaveProperty("id");
    expect(line).not.toHaveProperty("boxes");
  });

  it("an unknown barcode, then closing the create window, keeps the pack", async () => {
    const user = open();
    await act(async () => mockOnScan!("000000000000"));
    await user.click(screen.getByRole("button", { name: "Close new product" }));
    expect((await save(user))[0]).toMatchObject(kept);
  });

  it.each([
    ["a new empty line", 1],
    ["a stored line with no product", 0],
  ])("on %s, typing sets the wording as before", async (_name, index) => {
    if (index === 0) mockInvoice = invoice({ items: [{ ...cola, productId: null }] });
    const user = open();
    if (index === 1) await user.click(screen.getByRole("button", { name: /add line item/i }));
    const input = screen.getAllByPlaceholderText("Description / product…").at(-1)!;
    await user.clear(input);
    await user.type(input, "Delivery");
    await user.tab();
    expect(input).toHaveValue("Delivery");
    expect((await save(user))[index]).toMatchObject({ description: "Delivery" });
  });
});
