import * as React from "react";
import userEvent from "@testing-library/user-event";
import { act, fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import EditInvoicePage from "./page";

/** W-3149: a product ADDED to a sent sale can be sold by Case, Box or Piece, as on New sale. */
let mockInvoice: Record<string, unknown>;
let mockFresh: Record<string, unknown> | undefined;
/** The re-read after a failed save: the page then renders what it read. */
const mockRefetch = jest.fn();
let mockError = false;
const updateMutate = jest.fn();
const previewMutate = jest.fn();
const toast = jest.fn();
const push = jest.fn();
let mockPriceAllowed = true;
let mockUnitsOn = true;
let mockDefaultSelling = false;
/** "ok" answers at once; "slow" answers when `answerLadder()` runs; "failed" never does. */
let mockLadder: "ok" | "slow" | "failed" = "ok";
const mockListeners = new Set<() => void>();
const answerLadder = () =>
  act(() => {
    mockLadder = "ok";
    mockListeners.forEach((l) => l());
  });
const createdProduct = { id: "p-new", name: "New soda", pricePerUnit: 3, unitsPerBox: null };

jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  usePriceEditAllowed: () => mockPriceAllowed,
}));
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "inv-1" }),
  useRouter: () => ({ push, replace: jest.fn(), back: jest.fn() }),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast }),
}));
jest.mock("@/lib/api/product-units", () => ({
  useUnitsEnabled: () => mockUnitsOn,
  useUnitsFlag: () => ({ enabled: mockUnitsOn, isLoading: false, isError: false }),
  useProductUnits: (id: string) => {
    const ladder = jest.requireActual("react").useSyncExternalStore(
      (l: () => void) => (mockListeners.add(l), () => mockListeners.delete(l)),
      () => mockLadder,
    );
    if (ladder !== "ok")
      return { data: undefined, isLoading: ladder === "slow", isError: ladder === "failed" };
    return {
      data:
        id === "p-mint"
          ? [
              {
                id: "u-case",
                label: "Case",
                factorToBase: 12,
                price: 30,
                isDefaultSelling: mockDefaultSelling,
                sortOrder: 0,
              },
            ]
          : [],
    };
  },
}));
jest.mock("@/lib/api/invoices", () => ({
  useInvoice: () => ({
    data: mockInvoice,
    isLoading: false,
    isError: mockError,
    refetch: () => mockRefetch(),
  }),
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
    data: {
      data: [
        { id: "p-box", name: "Cola box", pricePerUnit: 24, unitsPerBox: 12 },
        { id: "p-mint", name: "Mint", pricePerUnit: 3 },
      ],
    },
  }),
}));
jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn(), post: jest.fn() } }));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: ({
    isOpen,
    onCreated,
  }: {
    isOpen: boolean;
    onCreated: (p: unknown) => void;
  }) =>
    isOpen ? <button onClick={() => onCreated(createdProduct)}>Save new product</button> : null,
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
  await userEvent.setup().click(screen.getByRole("button", { name: /save changes/i }));
  return previewMutate.mock.calls.at(-1)![0];
};

beforeEach(() => {
  [updateMutate, previewMutate, toast, push].forEach((m) => m.mockReset());
  mockInvoice = invoice();
  mockFresh = undefined;
  mockError = false;
  mockPriceAllowed = true;
  mockUnitsOn = true;
  mockDefaultSelling = false;
  mockLadder = "ok";
  mockRefetch.mockReset().mockImplementation(async () => {
    if (mockFresh) mockInvoice = mockFresh;
    return { data: mockInvoice, isError: false };
  });
});

const addMint = async () => {
  renderWithProviders(<EditInvoicePage />);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /add line item/i }));
  await user.type(screen.getAllByPlaceholderText(/search for a product/i).at(-1)!, "Mint");
  await user.click(await screen.findByRole("button", { name: /^Mint/ }));
  return user;
};
const picker = () => screen.queryByRole("combobox", { name: /sell mint by/i });

describe("W-3149 a unit on a line added to a sent sale", () => {
  it("Case: fills the Case price and sends the unit name and the count", async () => {
    const user = await addMint();
    await user.selectOptions(picker()!, "Case");
    expect(screen.getAllByLabelText("Unit price").at(-1)).toHaveValue("30.00");
    await user.clear(screen.getAllByLabelText("Qty").at(-1)!);
    await user.type(screen.getAllByLabelText("Qty").at(-1)!, "2");
    const added = (await review()).items[1];
    expect(added).toMatchObject({ productId: "p-mint", qty: 2, unitLabel: "Case", unitPrice: 30 });
    expect(added).not.toHaveProperty("boxes");
    expect(added).not.toHaveProperty("id");
  });

  it("a product sold by the Case by default starts on the Case, at its price", async () => {
    mockDefaultSelling = true;
    await addMint();
    expect(picker()).toHaveValue("Case");
    expect((await review()).items[1]).toMatchObject({ qty: 1, unitLabel: "Case", unitPrice: 30 });
  });

  it("a typed price wins", async () => {
    const user = await addMint();
    await user.selectOptions(picker()!, "Case");
    const price = screen.getAllByLabelText("Unit price").at(-1)!;
    await user.clear(price);
    await user.type(price, "20");
    expect((await review()).items[1]).toMatchObject({ unitLabel: "Case", unitPrice: 20 });
  });

  it("a line already on the invoice gets no control", async () => {
    mockInvoice = invoice({
      items: [{ ...caseLine, productId: "p-mint", description: "Mint" }],
    });
    renderWithProviders(<EditInvoicePage />);
    expect(picker()).toBeNull();
  });

  it("a slow ladder: Save waits, then saves with the default unit", async () => {
    mockDefaultSelling = true;
    mockLadder = "slow";
    const user = await addMint();
    expect(screen.getByRole("status")).toHaveTextContent("Billed by the unit. Loading");
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    expect(previewMutate).not.toHaveBeenCalled();
    await answerLadder();
    expect(previewMutate).toHaveBeenCalledTimes(1);
    const added = previewMutate.mock.calls[0][0].items[1];
    expect(added).toMatchObject({ qty: 1, unitLabel: "Case", unitPrice: 30 });
  });

  it("a slow ladder: a quantity typed meanwhile keeps the unit it was typed against", async () => {
    mockDefaultSelling = true;
    mockLadder = "slow";
    const user = await addMint();
    await user.clear(screen.getAllByLabelText("Qty").at(-1)!);
    await user.type(screen.getAllByLabelText("Qty").at(-1)!, "2");
    await answerLadder();
    expect(picker()).toHaveValue("");
    const added = (await review()).items[1];
    expect(added).toMatchObject({ qty: 2, unitPrice: 3 });
    expect(added).not.toHaveProperty("unitLabel");
  });

  it("a ladder that fails: the row names the billed unit and the line saves as before", async () => {
    mockDefaultSelling = true;
    mockLadder = "failed";
    await addMint();
    expect(screen.getByRole("status")).toHaveTextContent(
      "Billed by the unit. Other units couldn\u2019t be loaded.",
    );
    const added = (await review()).items[1];
    expect(added).toMatchObject({ productId: "p-mint", qty: 1, unitPrice: 3 });
    expect(added).not.toHaveProperty("unitLabel");
    await answerLadder(); // a late answer never switches the unit the row named
    expect(picker()).toHaveValue("");
  });

  it("units off: today's row and today's body", async () => {
    mockUnitsOn = false;
    await addMint();
    expect(picker()).toBeNull();
    const added = (await review()).items[1];
    expect(added).toMatchObject({ productId: "p-mint", qty: 1, unitPrice: 3 });
    expect(added).not.toHaveProperty("unitLabel");
  });
});
