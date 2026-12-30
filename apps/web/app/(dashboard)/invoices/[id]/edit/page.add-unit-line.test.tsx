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
let mockFlagFailed = false;
let mockDefaultSelling = false;
/** null = a Case with no price of its own: 12 times the each. */
let mockCasePrice: number | null = 30;
let mockTier: number | undefined;
let mockPricesLoading = false;
/** "ok" answers at once; "slow" answers when `answerLadder()` runs; "failed" never does. */
let mockLadder: "ok" | "slow" | "failed" = "ok";
const mockListeners = new Set<() => void>();
const answerLadder = () =>
  act(() => {
    mockLadder = "ok";
    mockListeners.forEach((l) => l());
  });
const mockCola = { parentProductId: "fam", parent: { id: "fam", name: "Cola" } };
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
  useUnitsFlag: () => ({ enabled: mockUnitsOn, isLoading: false, isError: mockFlagFailed }),
  useProductUnits: (id: string) => {
    const ladder = jest.requireActual("react").useSyncExternalStore(
      (l: () => void) => (mockListeners.add(l), () => mockListeners.delete(l)),
      () => mockLadder,
    );
    if (!mockUnitsOn) return { data: undefined, isLoading: false, isError: false };
    if (ladder !== "ok")
      return { data: undefined, isLoading: ladder === "slow", isError: ladder === "failed" };
    return {
      data:
        id === "p-mint" || id === "p-box"
          ? [
              {
                id: "u-case",
                label: "Case",
                factorToBase: 12,
                price: mockCasePrice,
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
  useCustomer: () => ({
    data: mockTier ? { id: "c1", pricingTier: mockTier } : undefined,
    isLoading: false,
  }),
  useCustomerPrices: () => ({ data: undefined, isLoading: mockPricesLoading }),
}));
jest.mock("@/lib/api/products", () => ({
  useProductsByIds: (ids: string[]) => ({
    data: [
      { id: "p-mint", name: "Mint", pricePerUnit: 3, ...mockCola },
      { id: "p-kiwi", name: "Kiwi", pricePerUnit: 4, ...mockCola },
      { id: "p-chips", name: "Chips", pricePerUnit: 3 },
      { id: "p-box", name: "Cola box", pricePerUnit: 24, unitsPerBox: 12 },
    ].filter((p) => ids.includes(p.id)),
  }),
  useProducts: () => ({
    data: {
      data: [
        { id: "p-box", name: "Cola box", pricePerUnit: 24, unitsPerBox: 12 },
        { id: "p-mint", name: "Mint", pricePerUnit: 3, priceTier2: 2 },
        { id: "p-kiwi", name: "Kiwi", pricePerUnit: 4 },
        { id: "p-chips", name: "Chips", pricePerUnit: 3 },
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
jest.mock("../../_components/InvoiceLineAids", () => ({
  InvoiceLineAids: ({
    item,
    onUsePrice,
  }: {
    item: { key: string };
    onUsePrice: (key: string, price: number) => void;
  }) => <button onClick={() => onUsePrice(item.key, 2.5)}>Use this price</button>,
  InvoiceLineCost: () => null,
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
  mockFlagFailed = false;
  mockDefaultSelling = false;
  mockCasePrice = 30;
  mockTier = undefined;
  mockPricesLoading = false;
  mockLadder = "ok";
  mockRefetch.mockReset().mockImplementation(async () => {
    if (mockFresh) mockInvoice = mockFresh;
    return { data: mockInvoice, isError: false };
  });
});

const add = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
  await user.click(screen.getByRole("button", { name: /add line item/i }));
  await user.type(
    screen.getAllByPlaceholderText(/search for a product|description \/ product/i).at(-1)!,
    name,
  );
  await user.click(await screen.findByRole("button", { name: new RegExp(`^${name}`) }));
};
const addMint = async () => {
  renderWithProviders(<EditInvoicePage />);
  const user = userEvent.setup();
  await add(user, "Mint");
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

  it("a line already on the invoice with no levels gets no control", async () => {
    mockInvoice = invoice({
      items: [{ ...caseLine }],
    });
    renderWithProviders(<EditInvoicePage />);
    expect(picker()).toBeNull();
  });

  /** The added lines two Saves in a row send: the same, and what the row showed at the first. */
  const savedTwice = async () => {
    const first = (await review()).items.filter((l: any) => !l.id);
    expect((await review()).items.filter((l: any) => !l.id)).toEqual(first);
    return first;
  };

  it("Save before the list arrives sends the line as shown; a late default never changes it", async () => {
    mockDefaultSelling = true;
    mockLadder = "slow";
    await addMint();
    expect(screen.getAllByRole("status").at(-1)).toHaveTextContent("Sold by: unit. Loading");
    const [added] = await savedTwice();
    expect(added).toMatchObject({ qty: 1, unitPrice: 3 });
    expect(added).not.toHaveProperty("unitLabel");
    await answerLadder();
    expect(picker()).toHaveValue("");
    const [after] = await savedTwice();
    expect(after).toEqual(added);
  });

  it("a default that arrives before Save, on an untouched line, is used", async () => {
    mockDefaultSelling = true;
    mockLadder = "slow";
    await addMint();
    await answerLadder();
    expect((await savedTwice())[0]).toMatchObject({ qty: 1, unitLabel: "Case", unitPrice: 30 });
  });

  it("2 Cases: the stock words and the review step count Cases, not pieces", async () => {
    const user = await addMint();
    await user.selectOptions(picker()!, "Case");
    await user.clear(screen.getAllByLabelText("Qty").at(-1)!);
    await user.type(screen.getAllByLabelText("Qty").at(-1)!, "2");
    expect(screen.getByText("24 pcs")).toBeInTheDocument();
    const answer = {
      route: "in_place",
      wouldRefuse: null,
      retryable: false,
      statusAfter: "SENT",
      totalAfter: 130,
      subtotalAfter: 130,
      taxAfter: 0,
      balanceAfter: 130,
      stock: [{ productId: "p-mint", pieces: -24 }],
    };
    previewMutate.mockImplementation((_body: unknown, opts: any) =>
      opts.onSuccess({
        ...answer,
        orderId: "o1",
        periodKey: null,
        stockOwner: "order",
        statusBefore: "SENT",
        totalBefore: 100,
        taxBefore: 0,
        taxDifference: 0,
        paid: 0,
        excess: 0,
        resyncs: { commission: false, ledger: false },
        stockEffect: [],
        saleEdit: { shippedCuts: [], byAnswer: { KEPT: answer, CAME_BACK: answer } },
      }),
    );
    updateMutate.mockImplementation((_body: unknown, opts: any) =>
      opts.onSuccess({ status: "SENT" }),
    );
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    expect(screen.getByText("Stock goes out: 2 Cases.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /save changes/i }));
    expect(toast.mock.calls.at(-1)![0].description).toContain("2 Cases left stock.");
  });

  /** Changes the product of the one stored line to `name`. */
  const swapStored = async (name: string) => {
    mockInvoice = invoice({
      items: [{ ...caseLine, unitLabel: null, productId: "p-oj", qty: 5, boxes: null }],
    });
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    const search = screen.getAllByPlaceholderText(/search for a product/i)[0]!;
    await user.clear(search);
    await user.type(search, name);
    await user.click(await screen.findByRole("button", { name: new RegExp(`^${name}`) }));
    return user;
  };

  it.each([
    [30, "20.00", 20],
    [null, "24.00", 24],
  ])(
    "a changed product, tier 2 customer, Case price %s: the Case reads and sends %s",
    async (casePrice, shown, sent) => {
      mockTier = 2;
      mockCasePrice = casePrice;
      const user = await swapStored("Mint");
      await user.selectOptions(picker()!, "Case");
      expect(screen.getByLabelText("Unit price")).toHaveValue(shown);
      expect((await savedTwice())[0]).toMatchObject({ unitLabel: "Case", unitPrice: sent });
    },
  );

  it("a changed product never starts on the default Case: 5 stay 5 pieces until a person chooses", async () => {
    mockDefaultSelling = true;
    mockTier = 2;
    const user = await swapStored("Mint");
    expect(picker()).toHaveValue("");
    const [line] = await savedTwice();
    expect(line).toMatchObject({ productId: "p-mint", qty: 5, unitPrice: 2 });
    expect(line).not.toHaveProperty("unitLabel");
    await user.selectOptions(picker()!, "Case");
    await user.clear(screen.getByLabelText("Qty"));
    await user.type(screen.getByLabelText("Qty"), "5");
    expect((await savedTwice())[0]).toMatchObject({ qty: 5, unitLabel: "Case", unitPrice: 20 });
  });

  it("Piece on a boxed product: the count reads and sends pieces", async () => {
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /add line item/i }));
    await user.type(screen.getAllByPlaceholderText(/search for a product/i).at(-1)!, "Cola");
    await user.click(await screen.findByRole("button", { name: /^Cola box/ }));
    await user.selectOptions(screen.getByRole("combobox", { name: /sell cola box by/i }), "Piece");
    expect(screen.getAllByLabelText("Qty").at(-1)).toHaveValue("12");
    expect((await savedTwice())[0]).toMatchObject({ qty: 12, boxes: 1, pieces: 0, unitPrice: 24 });
  });

  it("Piece shows 'pcs' and the price of one piece; Box shows neither; a typed price moves it", async () => {
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /add line item/i }));
    await user.type(screen.getAllByPlaceholderText(/search for a product/i).at(-1)!, "Cola");
    await user.click(await screen.findByRole("button", { name: /^Cola box/ }));
    const unit = screen.getByRole("combobox", { name: /sell cola box by/i });
    expect(screen.queryByText(/\/pc$/)).toBeNull();
    expect(screen.getAllByLabelText("Unit price").at(-1)).toHaveAccessibleDescription("");
    await user.selectOptions(unit, "Piece");
    const price = screen.getAllByLabelText("Unit price").at(-1)!;
    expect(screen.getAllByLabelText("Qty").at(-1)).toHaveAccessibleDescription("pcs");
    expect(price).toHaveAccessibleDescription("$2.00/pc");
    await user.clear(price);
    await user.type(price, "4");
    expect(price).toHaveAccessibleDescription("$0.33/pc");
    expect((await savedTwice())[0]).toMatchObject({ qty: 12, boxes: 1, pieces: 0, unitPrice: 4 });
  });

  it.each(["5", "2.5"])("%s typed before the product stays that many each", async (count) => {
    mockDefaultSelling = true;
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /add line item/i }));
    await user.clear(screen.getAllByLabelText("Qty").at(-1)!);
    await user.type(screen.getAllByLabelText("Qty").at(-1)!, count);
    await user.type(screen.getAllByPlaceholderText(/search for a product/i).at(-1)!, "Mint");
    await user.click(await screen.findByRole("button", { name: /^Mint/ }));
    expect(picker()).toHaveValue("");
    const [line] = await savedTwice();
    expect(line).toMatchObject({ qty: Number(count), unitPrice: 3 });
    expect(line).not.toHaveProperty("unitLabel");
  });

  it("a line that started on the default Case can still change product; a changed count stays", async () => {
    mockDefaultSelling = true;
    const user = await addMint();
    expect(picker()).toHaveValue("Case");
    await user.clear(screen.getAllByLabelText("Qty").at(-1)!);
    await user.type(screen.getAllByLabelText("Qty").at(-1)!, "5");
    const search = () => screen.getAllByPlaceholderText(/search for a product/i).at(-1)!;
    await user.clear(search());
    await user.type(search(), "Cola");
    await user.click(await screen.findByRole("button", { name: /^Cola box/ }));
    await user.clear(search());
    await user.type(search(), "Mint");
    await user.click(await screen.findByRole("button", { name: /^Mint/ }));
    expect(picker()).toHaveValue("");
    expect((await savedTwice())[0]).not.toHaveProperty("unitLabel");
  });

  it("the list arrives with the cursor in Qty: the same field keeps the focus and the count", async () => {
    mockDefaultSelling = true;
    mockLadder = "slow";
    const user = await addMint();
    const qty = screen.getAllByLabelText("Qty").at(-1)!;
    await user.click(qty);
    await answerLadder();
    expect(screen.getAllByLabelText("Qty").at(-1)).toBe(qty);
    expect(qty).toHaveFocus();
    await user.clear(qty);
    await user.type(qty, "5");
    const [line] = await savedTwice();
    expect(line).toMatchObject({ qty: 5, unitPrice: 3 });
    expect(line).not.toHaveProperty("unitLabel");
  });

  it.each([
    ["Qty", "5", { qty: 5, unitPrice: 3 }],
    ["Unit price", "7", { qty: 1, unitPrice: 7 }],
  ])("a %s typed meanwhile keeps the unit it was typed against", async (field, value, want) => {
    mockDefaultSelling = true;
    mockLadder = "slow";
    await addMint();
    // change without focus: the typed-value rule alone, not the Qty field's own guard
    fireEvent.change(screen.getAllByLabelText(field).at(-1)!, { target: { value } });
    await answerLadder();
    expect(picker()).toHaveValue("");
    const [line] = await savedTwice();
    expect(line).toMatchObject(want);
    expect(line).not.toHaveProperty("unitLabel");
  });

  it("Unit price entered before the list arrives keeps each, as Qty does", async () => {
    mockDefaultSelling = true;
    mockLadder = "slow";
    const user = await addMint();
    const price = screen.getAllByLabelText("Unit price").at(-1)!;
    await user.click(price);
    await answerLadder();
    await user.clear(price);
    await user.type(price, "2.50");
    const [line] = await savedTwice();
    expect(line).toMatchObject({ qty: 1, unitPrice: 2.5 });
    expect(line).not.toHaveProperty("unitLabel");
  });

  it("a price typed and left before the list arrives stays a price for each", async () => {
    mockDefaultSelling = true;
    mockLadder = "slow";
    const user = await addMint();
    const price = screen.getAllByLabelText("Unit price").at(-1)!;
    await user.clear(price);
    await user.type(price, "2.50");
    await user.tab();
    await answerLadder();
    const [line] = await savedTwice();
    expect(line).toMatchObject({ qty: 1, unitPrice: 2.5 });
    expect(line).not.toHaveProperty("unitLabel");
  });

  it("changing to a product whose list is already loaded starts on its default too", async () => {
    mockDefaultSelling = true;
    const user = await addMint();
    const search = screen.getAllByPlaceholderText(/search for a product/i).at(-1)!;
    await user.clear(search);
    await user.type(search, "Cola");
    await user.click(await screen.findByRole("button", { name: /^Cola box/ }));
    expect((await savedTwice())[0]).toMatchObject({ qty: 1, unitLabel: "Case", unitPrice: 30 });
  });

  it("a price put on by a button before the list arrives stays a price for each", async () => {
    mockDefaultSelling = true;
    mockLadder = "slow";
    await addMint();
    // a tap that moves no focus (Safari): only the typed-value rule holds the unit here
    fireEvent.click(screen.getAllByRole("button", { name: "Use this price" }).at(-1)!);
    await answerLadder();
    const [line] = await savedTwice();
    expect(line).toMatchObject({ qty: 1, unitPrice: 2.5 });
    expect(line).not.toHaveProperty("unitLabel");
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

/** W-3151: what a line already on the sale is sold by: 1 Case of Mint, sold at 24.00. */
describe("W-3151 the unit of a stored line", () => {
  const mint = {
    ...caseLine,
    productId: "p-mint",
    description: "Mint",
    qty: 12,
    boxes: 1,
    unitsPerBox: 12,
    unitPrice: 24,
  };
  const open = () => {
    mockInvoice = invoice({ items: [mint] });
    renderWithProviders(<EditInvoicePage />);
    return userEvent.setup();
  };
  const sent = async () => (await review()).items[0];

  it("another unit takes its price; the sold unit brings the line back as stored", async () => {
    const user = open();
    const asStored = await sent();
    expect(asStored).toMatchObject({ unitLabel: "Case", qty: 1, unitPrice: 24 });
    await user.selectOptions(picker()!, "");
    expect(await sent()).toMatchObject({ id: "li-1", unitLabel: "", qty: 1, unitPrice: 3 });
    await user.clear(screen.getByLabelText("Qty"));
    await user.type(screen.getByLabelText("Qty"), "12");
    expect(await sent()).toMatchObject({ unitLabel: "", qty: 12, unitPrice: 3 });
    await user.selectOptions(picker()!, "Case");
    expect(await sent()).toEqual(asStored);
  });

  it("a price typed for one unit never follows to another; one typed after stays", async () => {
    const user = open();
    const price = () => screen.getByLabelText("Unit price");
    await user.clear(price());
    await user.type(price(), "20");
    await user.selectOptions(picker()!, "");
    expect(await sent()).toMatchObject({ unitLabel: "", unitPrice: 3 });
    await user.clear(price());
    await user.type(price(), "2");
    expect(await sent()).toMatchObject({ unitLabel: "", unitPrice: 2 });
  });

  it.each(["slow", "failed"] as const)("a %s unit list leaves the line as stored", async (how) => {
    mockLadder = how;
    open();
    expect(picker()).toBeNull();
    expect(await sent()).toMatchObject({ unitLabel: "Case", qty: 1, unitPrice: 24 });
    expect(screen.getByRole("status")).toHaveTextContent(
      how === "slow"
        ? "Sold by: Case. Loading other units\u2026"
        : "Sold by: Case. Other units couldn\u2019t be loaded.",
    );
  });

  it("a stored line changed to Piece shows the captions; an empty price names none", async () => {
    mockInvoice = invoice({
      items: [{ ...mint, productId: "p-box", description: "Cola box", unitPrice: 30 }],
    });
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    await user.selectOptions(screen.getByRole("combobox", { name: /sell cola box by/i }), "Piece");
    const price = screen.getByLabelText("Unit price");
    expect(screen.getByLabelText("Qty")).toHaveAccessibleDescription("pcs");
    expect(price).toHaveAccessibleDescription("$2.00/pc");
    await user.clear(price);
    expect(price).not.toHaveAttribute("aria-describedby");
  });

  it("a business without units gets no word about other units", () => {
    mockUnitsOn = false;
    mockFlagFailed = true;
    open();
    expect(screen.queryByText(/Other units/)).toBeNull();
  });

  it("a stored plain line is a pack of 12, not a box", () => {
    mockLadder = "slow";
    mockInvoice = invoice({ items: [{ ...mint, unitLabel: null }] });
    renderWithProviders(<EditInvoicePage />);
    expect(screen.getByRole("status")).toHaveTextContent("Sold by: pack of 12.");
  });

  it("R-4758 1: rows rewritten by a save never crash the page", async () => {
    const user = open();
    mockInvoice = invoice({ items: [{ ...mint, id: "li-2" }] });
    await user.type(screen.getByLabelText("Unit price"), "1");
    expect(picker()).not.toBeNull();
    mockInvoice = invoice({ items: [{ ...mint, id: "li-2", orderItemId: "oi-2" }] });
    await user.type(screen.getByLabelText("Unit price"), "1");
    expect(picker()).toBeNull();
  });

  it("R-4758 2: after someone else's save the picker still works on a line whose unit changed", async () => {
    previewMutate.mockImplementation((_body: unknown, opts: any) =>
      opts.onError({ response: { status: 409, data: { code: "INVOICE_STALE" } } }),
    );
    const user = open();
    await user.selectOptions(picker()!, "");
    mockFresh = invoice({
      updatedAt: "2026-12-02T10:00:00.000Z",
      items: [{ ...mint, id: "li-2", unitPrice: 25 }],
    });
    await review();
    expect(await screen.findByText(/changed while you were editing/)).toBeInTheDocument();
    await user.selectOptions(picker()!, "Case");
    expect((await review()).items[0]).toMatchObject({ unitLabel: "Case", unitPrice: 25 });
  });

  it("R-4758 3: the picker is held while the customer's prices load", () => {
    mockPricesLoading = true;
    mockTier = 2;
    open();
    expect(picker()).toBeNull();
    expect(screen.getByText("Loading customer pricing\u2026")).toBeInTheDocument();
  });

  it("R-4758 6: a sold unit gone from the product reads as ordered and can be picked back", async () => {
    mockInvoice = invoice({ items: [{ ...mint, unitLabel: "Crate", qty: 6, unitsPerBox: 6 }] });
    renderWithProviders(<EditInvoicePage />);
    const user = userEvent.setup();
    expect(picker()).toHaveDisplayValue("Crate of 6 (as ordered)");
    const asStored = await sent();
    await user.selectOptions(picker()!, "Case");
    await user.selectOptions(picker()!, "Crate");
    expect(await sent()).toEqual(asStored);
  });
});

/** W-3138: the family price never decides the unit of a line just added. */
describe("a family price beside a line just added", () => {
  const lime = {
    ...caseLine,
    description: "Lime",
    qty: 4,
    boxes: null,
    pieces: null,
    unitsPerBox: null,
    unitLabel: null,
    unitPrice: 3,
    product: { id: "p-oj", name: "Lime", ...mockCola },
  };
  const typeLime = async (items = [lime]) => {
    mockInvoice = invoice({ items });
    const user = await addMint();
    const price = screen.getAllByLabelText("Unit price")[0];
    await user.clear(price);
    await user.type(price, "2.5");
    await user.tab();
    await act(() => new Promise((r) => setTimeout(r, 0)));
    return user;
  };
  const make = () => screen.queryByRole("button", { name: /^Make / });
  const sent = async () =>
    (await review()).items.map((i: any) => [i.unitLabel ?? "", i.qty, i.unitPrice]);

  it("no question while its units load; it still starts on its Case, at the Case price", async () => {
    mockDefaultSelling = true;
    mockLadder = "slow";
    await typeLime();
    expect(make()).toBeNull();
    await answerLadder();
    expect(picker()).toHaveValue("Case");
    expect(make()).toBeNull();
    expect(await sent()).toEqual([
      ["", 4, 2.5],
      ["Case", 1, 30],
    ]);
  });

  it("the question on the other flavors names the line that is waiting for its unit", async () => {
    mockLadder = "slow";
    await typeLime([
      lime,
      { ...lime, id: "li-2", orderItemId: "oi-2", productId: "p-kiwi", description: "Kiwi" },
    ]);
    expect(screen.getAllByRole("status").map((el) => el.textContent)).toContain(
      "One other flavor is still $3.00. Mint is waiting for its unit, so it isn't included yet.",
    );
  });

  it("the question comes once the units are here and it stays a single", async () => {
    mockLadder = "slow";
    const user = await typeLime();
    expect(make()).toBeNull();
    await answerLadder();
    await user.click(make()!);
    expect(await sent()).toEqual([
      ["", 4, 2.5],
      ["", 1, 2.5],
    ]);
  });

  /** MANUAL is also how the server stores a price nobody typed: the customer's own above list, or a remembered one. */
  describe.each([
    ["a saved draft", { status: "DRAFT", orderId: null, editAction: null, issuedEditOn: false }],
    ["a sent invoice", { orderId: null }],
    ["a sent sale", {}],
  ])("a flavor added to %s", (_, over) => {
    const mango = { ...lime, id: "li-2", orderItemId: "oi-2", productId: "p-mango" };
    const saved = (unitPrice: number, priceType: string, overriddenBy: string | null) => [
      { ...lime, unitPrice, priceType, overriddenBy },
      {
        ...mango,
        description: "Mango",
        product: { id: "p-mango", name: "Mango", ...mockCola },
      },
    ];
    it.each([
      ["the customer's own price above list", 3.5, "MANUAL", null],
      ["the customer's own price below list", 2.5, "SPECIAL", null],
      ["a last price New order filled in", 2.5, "DISCOUNTED", "u1"],
    ])("%s asks nothing", async (_name, price, type, by) => {
      mockInvoice = invoice({ items: saved(price, type, by), ...over });
      await addMint();
      expect(screen.queryByText(/^You set/)).toBeNull();
      expect(make()).toBeNull();
    });

    it("a price typed here is asked for the flavor added after it; the customer's own stays", async () => {
      mockInvoice = invoice({ items: saved(3.5, "MANUAL", null), ...over });
      const user = userEvent.setup();
      renderWithProviders(<EditInvoicePage />);
      const price = screen.getAllByLabelText("Unit price")[1];
      await user.clear(price);
      await user.type(price, "2.5");
      await user.tab();
      await add(user, "Mint");
      expect(await screen.findByText(/^You set \$2\.50 .*Lime stays at \$3\.50\./)).toBeVisible();
      expect(make()).toHaveTextContent("Make it $2.50 too");
    });
  });

  describe.each([
    ["a saved draft", { status: "DRAFT", orderId: null, editAction: null, issuedEditOn: false }],
    ["a sent sale", {}],
  ])("a flavor added to %s while the question is open", (_, over) => {
    const values = () => screen.getAllByLabelText("Unit price").map((e: any) => Number(e.value));
    const remove = (user: any) =>
      user.click(screen.getAllByRole("button", { name: "Remove line" }).at(-1)!);
    const retype = async (user: any, row: number, to: string) => {
      const price = screen.getAllByLabelText("Unit price")[row];
      await user.clear(price);
      await user.type(price, to);
      await user.tab();
      await act(() => new Promise((r) => setTimeout(r, 0)));
    };
    /** Lime 2.50 is typed; the others are saved at 3.00, or at `at`. */
    const asked = async (at: Record<string, number> = {}) => {
      mockUnitsOn = false;
      const stored = (name: string, n: number) => ({
        ...lime,
        id: `li-${n}`,
        orderItemId: `oi-${n}`,
        productId: `p-${name}`,
        description: name,
        unitPrice: at[name] ?? 3,
        product: { id: `p-${name}`, name, ...mockCola },
      });
      const items = ["Lime", "Mango", "Grape", "Plum"].map(stored);
      mockInvoice = invoice({ items, ...over });
      renderWithProviders(<EditInvoicePage />);
      const user = userEvent.setup();
      await retype(user, 0, "2.5");
      return user;
    };

    it("covers all four, and one tap moves them", async () => {
      const user = await asked();
      expect(make()).toHaveTextContent("Make the other 3 $2.50");
      await add(user, "Mint");
      expect(
        screen.getByText("You set $2.50 for this family. 4 flavors are still $3.00."),
      ).toBeVisible();
      await user.click(make()!);
      expect(values()).toEqual([2.5, 2.5, 2.5, 2.5, 2.5]);
      await new Promise((r) => setTimeout(r, 650)); // a second tap at once is no Undo
      await user.click(screen.getByRole("button", { name: /^Undo:/ }));
      expect(values()).toEqual([2.5, 3, 3, 3, 3]);
      expect(make()).toHaveTextContent("Make the 4 $2.50");
    });

    it("two added in a row, the second at another price; each removed again", async () => {
      const user = await asked();
      await add(user, "Mint");
      await add(user, "Kiwi");
      expect(screen.getByText(/5 flavors are \$3\.00 to \$4\.00\./)).toBeVisible();
      await remove(user);
      expect(screen.getByText("The other 4 flavors are still $3.00.")).toBeVisible();
      await remove(user);
      expect(screen.getByText("The other 3 flavors are still $3.00.")).toBeVisible();
      await user.click(make()!);
      expect(values()).toEqual([2.5, 2.5, 2.5, 2.5]);
    });

    it("the price typed once more goes to all four", async () => {
      const user = await asked();
      await add(user, "Mint");
      await retype(user, 0, "2.25");
      expect(make()).toHaveTextContent("Make the other 4 $2.25");
    });

    it("another price typed before it does not end the question", async () => {
      const user = await asked();
      await retype(user, 1, "2");
      await add(user, "Mint");
      expect(screen.getByText(/^You set \$2\.00 .*3 flavors are still \$3\.00/)).toBeVisible();
    });

    it("a product of no family leaves the question where it is", async () => {
      const user = await asked();
      await add(user, "Chips");
      expect(make()).toHaveTextContent("Make the other 3 $2.50");
    });

    it("once the offer is taken only the new flavor is asked for", async () => {
      const user = await asked({ Plum: 2 });
      await user.click(make()!);
      await add(user, "Mint");
      expect(
        screen.getByText(
          "You set $2.50 for this family. 1 flavor is still $3.00, and Plum stays at $2.00.",
        ),
      ).toBeVisible();
    });
  });

  it("a business without units is asked at once", async () => {
    mockUnitsOn = false;
    await typeLime();
    expect(make()).toHaveTextContent("Make it $2.50 too");
  });
});
