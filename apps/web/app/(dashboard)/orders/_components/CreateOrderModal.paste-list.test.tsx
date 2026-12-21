import * as React from "react";
import { renderWithProviders, screen, waitFor, act, fireEvent, within } from "@/test-utils/render";
import { CreateOrderModal } from "./CreateOrderModal";
import userEvent from "@testing-library/user-event";
import { apiClient } from "@/lib/api-client";

/**
 * W-2475: "Paste list" on the staff order composer, end to end through the real modal. Every pasted row goes
 * through the add-line path's `ordered` seam, so a paste adds exactly what typing that code adds (SA-580) and can
 * never reach the classic `qty + 1` merge (developer_mode off keeps it).
 */
window.HTMLElement.prototype.scrollIntoView = jest.fn();

const createOrderMutate = jest.fn();
let mockCustomers: Array<Record<string, unknown>> = [];
let mockHistory: Record<string, unknown> | undefined = {};
let mockHistoryPending = false;
let mockHistoryError = false;
const mockHistoryRefetch = jest.fn();
let mockSearchProducts: unknown[] = [];
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: { data: mockCustomers } }),
  useCustomerPrices: (id?: string) => ({ data: id ? [] : [] }),
  useCustomer: () => ({ data: undefined }),
}));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: mockSearchProducts } }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/orders", () => ({
  useCreateOrder: () => ({
    mutate: createOrderMutate,
    isPending: false,
    error: null,
    reset: jest.fn(),
  }),
  useActiveOrderForCustomer: () => ({ data: undefined }),
  useCustomerPriceHistory: () => ({
    data: mockHistory,
    isPending: mockHistoryPending,
    isError: mockHistoryError,
    refetch: mockHistoryRefetch,
  }),
}));
jest.mock("@/lib/api/drafts", () => ({
  useCreateDraft: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useUpdateDraft: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useDeleteDraft: () => ({ mutate: jest.fn() }),
  useDraft: () => ({ data: undefined, isFetching: false }),
}));
jest.mock("@/lib/api/margin", () => ({
  useMarginConfig: () => ({ data: undefined }),
  floorForCategory: () => null,
}));
jest.mock("@/lib/api/tracked-categories", () => ({ useTrackedCategories: () => ({ data: [] }) }));
jest.mock("@/lib/api/tobacco", () => ({ useHasAddon: () => false }));
jest.mock("@/components/CustomerAccountStrip", () => ({ CustomerAccountStrip: () => null }));
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));
let capturedOnScan: ((code: string) => void) | undefined;
jest.mock("@/components/BarcodeScannerButton", () => ({
  BarcodeScannerButton: (props: { onScan: (code: string) => void; title?: string }) => {
    capturedOnScan = props.onScan;
    return (
      <button type="button" title={props.title}>
        scan
      </button>
    );
  },
}));
let capturedInlineCreate: { isOpen: boolean } | undefined;
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: (props: { isOpen: boolean }) => {
    capturedInlineCreate = props;
    return null;
  },
}));
jest.mock("@/lib/api/addons", () => ({
  ...jest.requireActual("@/lib/api/addons"),
  useScanV2: () => false,
  useOrderUiV2: () => ({ enabled: false, resolved: true }), // developer_mode off: the classic merge exists
}));
jest.mock("./scan/ScanOrderScreen", () => ({ ScanOrderScreen: () => null }));
const mockFetchProductUnits = jest.fn();
jest.mock("@/lib/api/product-units", () => ({
  useUnitsEnabled: () => false,
  useProductUnits: () => ({ data: undefined }),
  fetchProductUnits: (id: string) => mockFetchProductUnits(id),
  productUnitsKey: (id: string) => ["product-units", id],
  UNITS_FLAG: "flag.units_v1",
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { role: "OPERATOR" } }),
}));
const mockResolve = jest.fn();
jest.mock("@/lib/barcode-resolve", () => ({
  ...jest.requireActual("@/lib/barcode-resolve"),
  resolveProductByCode: (code: string) => mockResolve(code),
}));
const mockToast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));

const lvl = (o: Record<string, unknown>) => ({
  id: o.label,
  price: null,
  priceTier2: null,
  priceTier3: null,
  priceTier4: null,
  priceTier5: null,
  isDefaultSelling: false,
  sortOrder: 0,
  ...o,
});
const CARTON = lvl({ label: "Carton", factorToBase: 24, price: "50.00", isDefaultSelling: true });
const PIECE_DEFAULT = lvl({ label: "Piece", factorToBase: 1, isDefaultSelling: true });
const SHARED = "0123456789012";
const chips = {
  id: "p1",
  name: "Acme Chips",
  sku: "ACME-100",
  unitSku: "ACME-100U",
  barcode: SHARED,
  barcodes: [],
  unit: "case",
  unitsPerBox: 12,
  pricePerUnit: "30.00",
  isActive: true,
};
const cust = { id: "c1", businessName: "Acme Foods", pricingTier: 1 };
let mockFlags: string[] = [];

const open = async () => {
  renderWithProviders(<CreateOrderModal isOpen onClose={jest.fn()} />);
  fireEvent.change(screen.getByPlaceholderText("Search by business name…"), {
    target: { value: "Acm" },
  });
  fireEvent.click(await screen.findByText("Acme Foods"));
};
const pasteButton = () => screen.getByRole("button", { name: "Paste list" });
const paste = async (text: string) => {
  await waitFor(() => expect(pasteButton()).toBeEnabled());
  fireEvent.click(pasteButton());
  const box = await screen.findByPlaceholderText(/ACME-100, 3/);
  fireEvent.change(box, { target: { value: text } });
};
const confirm = async (label: RegExp | string = /^Add \d+ lines?$/) => {
  const add = await screen.findByRole("button", { name: label });
  await waitFor(() => expect(add).toBeEnabled());
  fireEvent.click(add);
};
const save = () => fireEvent.click(screen.getByRole("button", { name: /save as draft/i }));
const scan = async (code: string) => {
  await act(async () => {
    capturedOnScan!(code);
  });
  await waitFor(() => expect(screen.getAllByTitle("Remove").length).toBeGreaterThan(0));
};

beforeEach(() => {
  jest.clearAllMocks();
  mockCustomers = [cust];
  mockHistory = {};
  mockHistoryPending = false;
  mockHistoryError = false;
  mockSearchProducts = [chips];
  mockFlags = [];
  capturedInlineCreate = undefined;
  mockFetchProductUnits.mockReset();
  mockFetchProductUnits.mockResolvedValue([]);
  mockResolve.mockImplementation(async (code: string) =>
    [chips.sku, chips.unitSku, SHARED].includes(code)
      ? {
          product: chips,
          source: code === chips.sku ? "sku" : code === chips.unitSku ? "unitSku" : "barcode",
        }
      : { notFound: true },
  );
  (apiClient.get as jest.Mock).mockImplementation((url: string) =>
    Promise.resolve({
      data: String(url).includes("/billing/subscription") ? { flags: mockFlags } : { taxRate: 0 },
    }),
  );
});

describe("Paste list on the order composer", () => {
  it("'ACME-100, 3' on a 12-per-pack product submits {qty:36, boxes:3, pieces:0}", async () => {
    await open();
    await paste("ACME-100, 3");
    await confirm();
    await waitFor(() => expect(screen.getAllByTitle("Remove")).toHaveLength(1));
    save();
    expect(createOrderMutate.mock.calls[0][0].items).toEqual([
      expect.objectContaining({ productId: "p1", qty: 36, boxes: 3, pieces: 0 }),
    ]);
  });

  it("developer_mode off: 'ACME-100, 3' onto a settled 1-pack line submits boxes 4, qty 48", async () => {
    await open();
    await scan("ACME-100"); // a settled 1-pack line (a SKU is a pack code)
    await paste("ACME-100, 3");
    await confirm();
    await waitFor(() =>
      expect(screen.queryByPlaceholderText(/ACME-100, 3/)).not.toBeInTheDocument(),
    );
    save();
    expect(createOrderMutate.mock.calls[0][0].items).toEqual([
      expect.objectContaining({ productId: "p1", qty: 48, boxes: 4, pieces: 0 }),
    ]);
  });

  it("developer_mode off: a shared code, 2, onto a settled 1-pack line submits {qty:36, boxes:3, pieces:0}", async () => {
    await open();
    await scan("ACME-100");
    await paste(`${SHARED}, 2`);
    await confirm();
    await waitFor(() =>
      expect(screen.queryByPlaceholderText(/ACME-100, 3/)).not.toBeInTheDocument(),
    );
    save();
    expect(createOrderMutate.mock.calls[0][0].items).toEqual([
      expect.objectContaining({ productId: "p1", qty: 36, boxes: 3, pieces: 0 }),
    ]);
  });

  it("a pasted row leaves no pending line; a row for a product with a pending tap line is refused and reported", async () => {
    mockFlags = ["flag.units_v1"];
    mockFetchProductUnits.mockReturnValue(new Promise(() => {})); // the ladder never answers
    await open();
    await paste("ACME-100, 3");
    // a plain SKU never waits for the ladder, and the line it adds is not pending
    await confirm();
    await waitFor(() => expect(screen.getAllByTitle("Remove")).toHaveLength(1));
    expect(screen.queryByText(/loading units/)).not.toBeInTheDocument();
  });

  it("a pending tap line refuses a paste row and says so", async () => {
    mockFlags = ["flag.units_v1"];
    mockFetchProductUnits.mockReturnValue(new Promise(() => {}));
    await open();
    await scan(SHARED); // a shared code starts a PENDING default-unit line (1 tap)
    await paste("ACME-100, 2");
    await confirm();
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: "1 row not added" })),
    );
    expect(mockToast).not.toHaveBeenCalledWith(
      expect.objectContaining({
        title: expect.stringMatching(/^Added \d+ lines? from your list$/),
      }),
    );
  });

  describe("the preview text equals the added line's unit and submitted split", () => {
    const cases: Array<[string, string[], unknown[] | string, string, Record<string, unknown>]> = [
      ["pack default", ["flag.units_v1"], [], "3 boxes", { qty: 36, boxes: 3, pieces: 0 }],
      ["Carton default", ["flag.units_v1"], [CARTON], "3 Cartons", { qty: 3, unitLabel: "Carton" }],
      [
        "derived Piece default",
        ["flag.units_v1"],
        [PIECE_DEFAULT],
        "3 pcs",
        { qty: 3, boxes: 0, pieces: 3 },
      ],
      ["units off (403)", [], "403", "3 boxes", { qty: 36, boxes: 3, pieces: 0 }],
    ];
    it.each(cases)("%s", async (_name, flags, ladder, text, submitted) => {
      mockFlags = flags;
      if (ladder === "403") mockFetchProductUnits.mockRejectedValue({ response: { status: 403 } });
      else mockFetchProductUnits.mockResolvedValue(ladder);
      await open();
      await paste(`${SHARED}, 3`);
      const dialog = await screen.findByRole("dialog", { name: "Paste a list" });
      expect(await within(dialog).findByText(text)).toBeInTheDocument();
      await confirm();
      await waitFor(() => expect(screen.getAllByTitle("Remove")).toHaveLength(1));
      save();
      expect(createOrderMutate.mock.calls[0][0].items).toEqual([
        expect.objectContaining({ productId: "p1", ...submitted }),
      ]);
      if (ladder === "403") expect(mockFetchProductUnits).not.toHaveBeenCalled();
    });
  });

  it("Paste list is disabled with its hint until a customer is chosen and the customer's prices have settled", async () => {
    mockHistoryPending = true;
    renderWithProviders(<CreateOrderModal isOpen onClose={jest.fn()} />);
    expect(pasteButton()).toBeDisabled();
    expect(screen.getByText("Choose a customer first to paste a list.")).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText("Search by business name…"), {
      target: { value: "Acm" },
    });
    fireEvent.click(await screen.findByText("Acme Foods"));
    expect(pasteButton()).toBeDisabled();
    expect(await screen.findByText("Loading this customer's prices…")).toBeInTheDocument();
  });

  it("a failed price-history read keeps Paste list closed with a plain reason and a retry (L-341)", async () => {
    mockHistory = undefined;
    mockHistoryError = true;
    await open();
    expect(pasteButton()).toBeDisabled();
    expect(await screen.findByText("Prices didn't load. Try again.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(mockHistoryRefetch).toHaveBeenCalledTimes(1);
  });

  it("confirm adds the lines without a throw; an unknown code opens no create-product dialog; a bulk add clears the single-pick Undo", async () => {
    await open();
    fireEvent.change(screen.getByPlaceholderText(/search by name, sku or scan barcode/i), {
      target: { value: "chips" },
    });
    fireEvent.click(await screen.findByRole("option", { name: /Acme Chips/ }));
    expect(await screen.findByTestId("last-pick-undo")).toBeInTheDocument();
    await paste("ACME-100U, 2\nNOPE-1, 1");
    await confirm("Add 1 line");
    await waitFor(() =>
      expect(screen.queryByPlaceholderText(/ACME-100, 3/)).not.toBeInTheDocument(),
    );
    expect(screen.queryByTestId("last-pick-undo")).not.toBeInTheDocument();
    expect(capturedInlineCreate?.isOpen ?? false).toBe(false);
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Added 1 line from your list" }),
    );
  });

  it("Escape in the paste dialog closes it and leaves Create Order open", async () => {
    await open();
    await paste("ACME-100, 3");
    fireEvent.keyDown(await screen.findByRole("dialog", { name: "Paste a list" }), {
      key: "Escape",
    });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Paste a list" })).not.toBeInTheDocument(),
    );
    expect(screen.getByRole("dialog", { name: "Create Order" })).toBeInTheDocument();
  });

  it("Enter on the focused Add button adds the line, and Enter on Cancel closes the dialog", async () => {
    const user = userEvent.setup();
    await open();
    await paste("ACME-100, 3");
    const add = await screen.findByRole("button", { name: "Add 1 line" });
    await waitFor(() => expect(add).toBeEnabled());
    add.focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.getAllByTitle("Remove")).toHaveLength(1));
    expect(screen.queryByRole("dialog", { name: "Paste a list" })).not.toBeInTheDocument();

    fireEvent.click(pasteButton());
    await screen.findByRole("dialog", { name: "Paste a list" });
    screen.getByRole("button", { name: "Cancel" }).focus();
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Paste a list" })).not.toBeInTheDocument(),
    );
  });

  it("Enter on the Paste list button opens the dialog", async () => {
    const user = userEvent.setup();
    await open();
    await waitFor(() => expect(pasteButton()).toBeEnabled());
    pasteButton().focus();
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("dialog", { name: "Paste a list" })).toBeInTheDocument();
  });
});
