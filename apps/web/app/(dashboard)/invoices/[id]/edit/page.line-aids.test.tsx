import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import EditInvoicePage from "./page";
import { CostPage } from "@/test-utils/cost-page";

/**
 * W-1870 PR-4 (E1-E7): the invoice edit page gets the order-create aids under its Unit price cell: the customer's past
 * prices (the edited invoice never its own history), a start at the last price on a NEWLY PICKED line only, the
 * stock on hand, and cost behind the eye. Nothing here ever replaces a saved line's price.
 */

let mockInvoice: Record<string, unknown> | undefined;
let mockCustomer: Record<string, unknown>;
const C2 = { id: "c2", businessName: "Acme Two", pricingTier: 1 };
let mockCustomerPrices: unknown[] = [];
const updateMutate = jest.fn();
const apiGet = jest.fn();

const COLA = {
  id: "p-cola",
  name: "Acme Cola 12oz",
  sku: "COLA-12",
  unit: "case",
  unitsPerBox: 12,
  pricePerUnit: 12.5,
  priceTier2: 12,
  priceTier3: 11.5,
  averageCost: 0.8,
  category: "Drinks",
};

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "inv-1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/invoices", () => ({
  useInvoice: () => ({ data: mockInvoice, isLoading: false, isError: false }),
  useUpdateInvoice: () => ({ mutate: updateMutate, mutateAsync: jest.fn(), isPending: false }),
  useChangeInvoiceCustomer: () => ({
    mutate: (_dto: unknown, h: { onSuccess: (r: unknown) => void }) => {
      mockInvoice = { ...mockInvoice, updatedAt: "T2", customerId: "c2" };
      h.onSuccess({ updatedAt: "T2" });
    },
    mutateAsync: jest.fn(),
    isPending: false,
  }),
}));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: { data: [C2] } }),
  useCustomer: (id: string) => ({ data: id === "c2" ? C2 : mockCustomer, isLoading: false }),
  useCustomerPrices: () => ({ data: mockCustomerPrices, isLoading: false }),
}));
const SODA = {
  ...COLA,
  id: "p-soda",
  name: "Acme Soda 12oz",
  sku: "SODA-12",
  priceTier2: undefined,
  priceTier3: undefined,
};
const PROD_B = {
  ...COLA,
  id: "p-b",
  name: "Acme Bolt",
  sku: "BOLT",
  unitsPerBox: undefined,
  pricePerUnit: 3,
};
let c2HasMemory = false;
let c2MemoryFails = false;

jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [COLA, SODA] } }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: (...a: unknown[]) => apiGet(...a), post: jest.fn() },
}));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: ({
    isOpen,
    onCreated,
  }: {
    isOpen: boolean;
    onCreated: (p: unknown) => void;
  }) => (isOpen ? <button onClick={() => onCreated(PROD_B)}>Mock create B</button> : null),
}));
// A scan that finds nothing opens "create product" with the row's product left as it was.
jest.mock("@/components/BarcodeScannerButton", () => ({
  BarcodeScannerButton: ({ onScan }: { onScan: (c: string) => void }) => (
    <button onClick={() => onScan("999")}>Mock scan</button>
  ),
}));

const MEMORY: Record<string, Record<string, unknown>> = {
  "p-cola": {
    lastPrice: 11,
    stickyPrice: null,
    listPriceAtTime: 12.5,
    lastDay: "2026-09-26",
    lastUnitsPerBox: 12,
  },
  "p-saved": {
    lastPrice: 4,
    stickyPrice: null,
    listPriceAtTime: 5,
    lastDay: "2026-09-20",
    lastUnitsPerBox: null,
  },
};
MEMORY["p-soda"] = { ...MEMORY["p-cola"] };
const SUMMARY = {
  "p-cola": {
    last3: [{ date: "2026-09-26", unitPrice: 11, unitLabel: "Case", unitsPerBox: 12 }],
    low: 11,
    high: 11,
    unitLabel: "Case",
    unitsPerBox: 12,
  },
  // PR-9: the saved line's own past sale, so its one price chip exists
  "p-saved": {
    last3: [
      { date: "2026-09-20", unitPrice: 4, unitLabel: "Each", unitsPerBox: null, salePack: 1 },
    ],
    low: 4,
    high: 4,
  },
};

function respond(url: string, cfg?: { params?: Record<string, unknown> }) {
  const other = url.includes("/c2/") || cfg?.params?.customerId === "c2"; // Acme Two has bought nothing yet
  if (url === "/orders/price-history") {
    return {
      data: other
        ? c2HasMemory
          ? { "p-cola": { ...MEMORY["p-cola"], lastPrice: 10 } }
          : {}
        : MEMORY,
    };
  }
  if (url.endsWith("/price-summary")) return { data: other ? {} : SUMMARY };
  if (url === "/orders/stock-availability") {
    return {
      data: { allowOversell: false, items: [{ productId: "p-cola", availablePieces: 30 }] },
    };
  }
  if (url.endsWith("/price-history")) {
    return {
      data: {
        customerId: "c1",
        customerName: "Acme One",
        productId: "p-saved",
        productName: "Acme Widget",
        costVisible: false,
        rows: [],
        summaries: [],
        references: {},
      },
    };
  }
  if (url === "/settings/margin") return { data: { defaultMarginFloor: 0.15, categoryFloors: {} } };
  if (url === "/products") return { data: { data: [COLA] } };
  return { data: {} };
}

const draft = (extra: Record<string, unknown> = {}) => ({
  id: "inv-1",
  invoiceNumber: "INV-0001",
  customerId: "c1",
  customer: { id: "c1", businessName: "Acme One" },
  status: "DRAFT",
  updatedAt: "T1",
  issueDate: "2026-09-20T00:00:00.000Z",
  discount: 0,
  shippingFee: 0,
  items: [
    {
      id: "li-1",
      productId: "p-saved",
      description: "Acme Widget",
      qty: 2,
      unitPrice: 5,
      taxRate: 0,
      discount: 0,
    },
  ],
  ...extra,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockInvoice = draft();
  mockCustomer = { id: "c1", businessName: "Acme One", pricingTier: 1 };
  mockCustomerPrices = [];
  c2HasMemory = false;
  c2MemoryFails = false;
  apiGet.mockImplementation((url: string, cfg?: never) =>
    url.startsWith("/products/barcode/") ||
    (c2MemoryFails &&
      url === "/orders/price-history" &&
      (cfg as never as { params: { customerId: string } }).params.customerId === "c2")
      ? Promise.reject(new Error("not found"))
      : Promise.resolve(respond(url, cfg)),
  );
});

const callsTo = (match: (url: string) => boolean) =>
  apiGet.mock.calls.filter(([url]) => match(String(url)));

async function addLine(name = "Acme Cola 12oz") {
  await userEvent.click(screen.getByRole("button", { name: /add line item/i }));
  const boxes = screen.getAllByPlaceholderText("Description / product…");
  const box = boxes[boxes.length - 1]!;
  await userEvent.type(box, "Acme");
  await userEvent.click(await screen.findByRole("button", { name: new RegExp(name) }));
}

const unitPriceInputs = () => screen.getAllByLabelText("Unit price") as HTMLInputElement[];

describe("W-1870 PR-4: invoice edit line aids", () => {
  it("E1: history, summary and memory reads all carry excludeInvoiceId = this invoice", async () => {
    renderWithProviders(<EditInvoicePage />);
    await waitFor(() =>
      expect(callsTo((u) => u.endsWith("/price-summary")).length).toBeGreaterThan(0),
    );
    await waitFor(() => expect(callsTo((u) => u === "/orders/price-history").length).toBe(1));
    for (const [, cfg] of callsTo((u) => u.endsWith("/price-summary"))) {
      expect((cfg as { params: Record<string, unknown> }).params.excludeInvoiceId).toBe("inv-1");
    }
    const [[, memCfg]] = callsTo((u) => u === "/orders/price-history");
    expect((memCfg as { params: Record<string, unknown> }).params.excludeInvoiceId).toBe("inv-1");
    // the saved line already shows its aids (history button) in the Unit price cell
    // the popover's own read leaves this invoice out too
    await userEvent.click(await screen.findByRole("button", { name: /price history/i }));
    await waitFor(() =>
      expect(
        callsTo((u) => u === "/customers/c1/products/p-saved/price-history").length,
      ).toBeGreaterThan(0),
    );
    for (const [, cfg] of callsTo((u) => u.endsWith("/products/p-saved/price-history"))) {
      expect((cfg as { params: Record<string, unknown> }).params.excludeInvoiceId).toBe("inv-1");
    }
  });

  it("E2: a line picked here starts at the last price; the saved line never does", async () => {
    renderWithProviders(<EditInvoicePage />);
    await waitFor(() => expect(callsTo((u) => u === "/orders/price-history").length).toBe(1));
    // let the memory settle before the pick
    await screen.findByRole("button", { name: /price history/i });
    expect(unitPriceInputs()[0]!.value).toBe("5.00");
    await addLine();
    await waitFor(() => expect(unitPriceInputs()[1]!.value).toBe("11.00"));
    expect(screen.getAllByTestId("price-source")).toHaveLength(1);
    // PR-9: the chip says where the price came from; the source note keeps only the undo link
    expect(
      screen.getByRole("button", { name: /^Price history: Last price, Sep 26/ }),
    ).toHaveTextContent("Last price · Sep 26");
    expect(screen.getByTestId("price-source")).toHaveTextContent(/^Back to \$/);
    // the saved line is untouched: still its stored price, no source line on it
    expect(unitPriceInputs()[0]!.value).toBe("5.00");
  });

  it("E2 (STOP): a SPECIAL tier price, or no settled memory, never lets a start replace the price", async () => {
    mockCustomer = { id: "c1", businessName: "Acme One", pricingTier: 3 };
    renderWithProviders(<EditInvoicePage />);
    await screen.findByRole("button", { name: /price history/i });
    await addLine();
    await waitFor(() => expect(unitPriceInputs()[1]!.value).toBe("11.50"));
    expect(screen.queryByTestId("price-source")).toBeNull();
  });

  it("E2 (STOP by tier): a tier-2 customer on a product with no tier-2 price never starts, even when the price equals list", async () => {
    mockCustomer = { id: "c1", businessName: "Acme One", pricingTier: 2 };
    renderWithProviders(<EditInvoicePage />);
    await screen.findByRole("button", { name: /price history/i });
    await addLine("Acme Soda 12oz");
    await waitFor(() => expect(unitPriceInputs()[1]!.value).toBe("12.50"));
    expect(screen.queryByTestId("price-source")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() => expect(updateMutate).toHaveBeenCalled());
    const items = updateMutate.mock.calls[0]![0].items as {
      productId: string;
      unitPrice: number;
    }[];
    expect(items.find((i) => i.productId === "p-soda")!.unitPrice).toBe(12.5);
  });

  it("E2 (STOP by per-product tier): a tier-1 customer with a price row at tier 3 for the product never starts", async () => {
    mockCustomerPrices = [{ productId: "p-soda", pricingTier: 3, product: SODA }];
    renderWithProviders(<EditInvoicePage />);
    await screen.findByRole("button", { name: /price history/i });
    await addLine("Acme Soda 12oz");
    await waitFor(() => expect(unitPriceInputs()[1]!.value).toBe("12.50"));
    expect(screen.queryByTestId("price-source")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() => expect(updateMutate).toHaveBeenCalled());
    const items = updateMutate.mock.calls[0]![0].items as {
      productId: string;
      unitPrice: number;
    }[];
    expect(items.find((i) => i.productId === "p-soda")!.unitPrice).toBe(12.5);
  });

  it("E3: a started line asks for no Reason; Back to $tier resets price and offered price", async () => {
    renderWithProviders(<EditInvoicePage />);
    await screen.findByRole("button", { name: /price history/i });
    await addLine();
    await waitFor(() => expect(unitPriceInputs()[1]!.value).toBe("11.00"));
    expect(screen.queryByRole("button", { name: /^(Add a reason|Reason:)/ })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Back to $12.50" }));
    expect(unitPriceInputs()[1]!.value).toBe("12.50");
    expect(screen.queryByTestId("price-source")).toBeNull();
    expect(screen.queryByRole("button", { name: /^(Add a reason|Reason:)/ })).toBeNull();
    // and the new line is saved at the tier price, sent as typed
    await userEvent.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() => expect(updateMutate).toHaveBeenCalled());
    const items = updateMutate.mock.calls[0]![0].items as {
      productId: string;
      unitPrice: number;
    }[];
    expect(items.find((i) => i.productId === "p-cola")!.unitPrice).toBe(12.5);
  });

  it("E3: the started price is the price that is saved", async () => {
    renderWithProviders(<EditInvoicePage />);
    await screen.findByRole("button", { name: /price history/i });
    await addLine();
    await waitFor(() => expect(unitPriceInputs()[1]!.value).toBe("11.00"));
    await userEvent.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() => expect(updateMutate).toHaveBeenCalled());
    const items = updateMutate.mock.calls[0]![0].items as {
      productId: string;
      unitPrice: number;
    }[];
    expect(items.find((i) => i.productId === "p-cola")!.unitPrice).toBe(11);
    expect(items.find((i) => i.productId === "p-saved")!.unitPrice).toBe(5);
  });

  it("E4: stock is on hand only, with no shortage sentence, for an order-less and an order-linked invoice", async () => {
    for (const extra of [
      {},
      { orderId: "ord-1", status: "SENT", issuedEditOn: true, editAction: "EDIT" },
    ]) {
      mockInvoice = draft({
        ...extra,
        items: [
          {
            id: "li-1",
            productId: "p-cola",
            description: "Acme Cola 12oz",
            qty: 600,
            boxes: 50,
            pieces: 0,
            unitsPerBox: 12,
            unitPrice: 12.5,
            taxRate: 0,
            discount: 0,
          },
        ],
      });
      const { unmount } = renderWithProviders(<EditInvoicePage />);
      await waitFor(() => expect(screen.getByTestId("line-stock")).toHaveTextContent(/left/));
      expect(screen.getByTestId("line-stock")).toHaveAttribute("data-level", "ok");
      expect(screen.queryByTestId("line-stock-message")).toBeNull();
      expect(
        callsTo((u) => u === "/orders/stock-availability").every(
          ([, c]) => (c as { params: { mode: string } }).params.mode === "edit",
        ),
      ).toBe(true);
      unmount();
    }
  });

  it("E5: cost is behind the eye; the below-floor warning still shows", async () => {
    mockInvoice = draft({
      items: [
        {
          id: "li-1",
          productId: "p-cola",
          description: "Acme Cola 12oz",
          qty: 12,
          boxes: 1,
          pieces: 0,
          unitsPerBox: 12,
          unitPrice: 9.6,
          taxRate: 0,
          discount: 0,
        },
      ],
    });
    renderWithProviders(
      <CostPage>
        <EditInvoicePage />
      </CostPage>,
    );
    const eye = await screen.findByRole("button", { name: "Show cost" });
    await screen.findByRole("button", { name: /set to floor/i });
    expect(screen.queryByText(/cost \$/)).toBeNull();
    // 9.60 for 12 pieces at 0.80 cost is zero margin: below the 15% floor, shown without the eye
    expect(screen.getByRole("button", { name: /set to floor/i })).toBeInTheDocument();
    await userEvent.click(eye);
    expect(await screen.findByText(/cost \$9\.60/)).toBeInTheDocument();
  });

  it("E5c: locked lines of an undelivered order: the business starts shown, and the eye is there to hide it", async () => {
    mockInvoice = draft({
      orderId: "ord-1",
      order: { status: "PENDING", orderNumber: "1042" },
      pendingMirror: true,
      editAction: "EDIT_ORDER",
      linesEditableBeforeDelivery: false,
      orderRevisionNumber: 7,
      items: [
        {
          id: "li-1",
          productId: "p-cola",
          description: "Acme Cola 12oz",
          qty: 12,
          boxes: 1,
          pieces: 0,
          unitsPerBox: 12,
          unitPrice: 9.6,
          taxRate: 0,
          discount: 0,
        },
      ],
    });
    renderWithProviders(
      <CostPage start="shown">
        <EditInvoicePage />
      </CostPage>,
    );
    expect(await screen.findByText(/cost \$/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add line item" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Hide cost" }));
    expect(screen.queryByText(/cost \$/)).toBeNull();
  });

  it("E5d: no line has a cost: no eye that does nothing", async () => {
    const had = COLA.averageCost;
    (COLA as { averageCost: number | null }).averageCost = null;
    mockInvoice = draft({
      items: [
        {
          id: "li-1",
          productId: "p-cola",
          description: "Acme Cola 12oz",
          qty: 12,
          boxes: 1,
          pieces: 0,
          unitsPerBox: 12,
          unitPrice: 9.6,
          taxRate: 0,
          discount: 0,
        },
      ],
    });
    try {
      renderWithProviders(
        <CostPage>
          <EditInvoicePage />
        </CostPage>,
      );
      await screen.findByRole("button", { name: /price history/i });
      await waitFor(() => expect(screen.getByTestId("line-stock")).toBeInTheDocument());
      expect(screen.queryByRole("button", { name: /(show|hide) cost/i })).toBeNull();
    } finally {
      COLA.averageCost = had;
    }
  });

  it("E5e: only unit lines, which show no cost: no eye that does nothing (W-3786)", async () => {
    mockInvoice = draft({
      items: [
        {
          ...{ id: "li-1", productId: "p-cola", description: "Acme Cola 12oz", unitLabel: "Case" },
          ...{ qty: 12, boxes: 1, pieces: 0, unitsPerBox: 12, unitPrice: 9.6 },
          ...{ taxRate: 0, discount: 0 },
        },
      ],
    });
    renderWithProviders(
      <CostPage>
        <EditInvoicePage />
      </CostPage>,
    );
    await screen.findByText(/^Edit invoice/);
    expect(unitPriceInputs()[0]!.value).toMatch(/^9\.6/);
    expect(screen.queryByRole("button", { name: /(show|hide) cost/i })).toBeNull();
  });

  it("E5b: no right to see cost: no eye and no figure", async () => {
    renderWithProviders(
      <CostPage mayShow={false}>
        <EditInvoicePage />
      </CostPage>,
    );
    await screen.findByRole("button", { name: /price history/i });
    expect(screen.queryByRole("button", { name: /cost/i })).toBeNull();
    expect(screen.queryByText(/cost \$/)).toBeNull();
  });

  it("E6: changing the customer re-prices an unsaved started line for the new customer; saved lines stay", async () => {
    renderWithProviders(<EditInvoicePage />);
    await screen.findByRole("button", { name: /price history/i });
    await addLine();
    await waitFor(() => expect(unitPriceInputs()[1]!.value).toBe("11.00"));
    expect(screen.getByTestId("price-source")).toBeInTheDocument();
    // a started line alone does not hold the card shut
    expect(screen.getByRole("button", { name: "Change" })).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: "Change" }));
    await userEvent.type(screen.getByLabelText("Search customers"), "Acme");
    await userEvent.click(await screen.findByRole("button", { name: "Acme Two" }));
    await userEvent.click(screen.getByRole("button", { name: "Move to Acme Two" }));
    // the line is Acme Two's own price (their tier, no memory), its source line is gone, the saved line is untouched
    await waitFor(() => expect(unitPriceInputs()).toHaveLength(2));
    await waitFor(() => expect(unitPriceInputs()[1]!.value).toBe("12.50"));
    expect(screen.queryByTestId("price-source")).toBeNull();
    expect(unitPriceInputs()[0]!.value).toBe("5.00");
    // reads are for the new customer only
    expect(callsTo((u) => u.endsWith("/price-summary")).pop()![0]).toBe(
      "/customers/c2/price-summary",
    );
  });

  it("E6: a new customer WITH a memory row for the carried product still gets the tier price, no restart", async () => {
    c2HasMemory = true;
    renderWithProviders(<EditInvoicePage />);
    await screen.findByRole("button", { name: /price history/i });
    await addLine();
    await waitFor(() => expect(unitPriceInputs()[1]!.value).toBe("11.00"));
    await userEvent.click(screen.getByRole("button", { name: "Change" }));
    await userEvent.type(screen.getByLabelText("Search customers"), "Acme");
    await userEvent.click(await screen.findByRole("button", { name: "Acme Two" }));
    await userEvent.click(screen.getByRole("button", { name: "Move to Acme Two" }));
    await waitFor(() => expect(unitPriceInputs()).toHaveLength(2));
    await waitFor(() => expect(unitPriceInputs()[1]!.value).toBe("12.50"));
    // settle: the memory read of Acme Two has answered; the price must still be the tier price
    await waitFor(() =>
      expect(callsTo((u) => u === "/orders/price-history").length).toBeGreaterThan(1),
    );
    expect(unitPriceInputs()[1]!.value).toBe("12.50");
    expect(screen.queryByTestId("price-source")).toBeNull();
  });

  it("E6: when the new customer's memory read fails the carried line is still put back at the tier price", async () => {
    c2MemoryFails = true;
    renderWithProviders(<EditInvoicePage />);
    await screen.findByRole("button", { name: /price history/i });
    await addLine();
    await waitFor(() => expect(unitPriceInputs()[1]!.value).toBe("11.00"));
    await userEvent.click(screen.getByRole("button", { name: "Change" }));
    await userEvent.type(screen.getByLabelText("Search customers"), "Acme");
    await userEvent.click(await screen.findByRole("button", { name: "Acme Two" }));
    await userEvent.click(screen.getByRole("button", { name: "Move to Acme Two" }));
    await waitFor(() => expect(unitPriceInputs()).toHaveLength(2));
    await waitFor(() => expect(unitPriceInputs()[1]!.value).toBe("12.50"));
    expect(screen.queryByTestId("price-source")).toBeNull();
  });

  it("E6: Create product from a started row leaves no start on the new product", async () => {
    renderWithProviders(<EditInvoicePage />);
    await screen.findByRole("button", { name: /price history/i });
    await addLine();
    await waitFor(() => expect(screen.getByTestId("price-source")).toBeInTheDocument());
    const scans = screen.getAllByRole("button", { name: "Mock scan" });
    await userEvent.click(scans[scans.length - 1]!);
    await userEvent.click(await screen.findByRole("button", { name: "Mock create B" }));
    await waitFor(() => expect(unitPriceInputs()[1]!.value).toBe("3.00"));
    expect(screen.queryByTestId("price-source")).toBeNull();
    expect(screen.queryByRole("button", { name: /Back to/ })).toBeNull();
    // and a customer change neither carries nor re-prices it
    expect(screen.getByRole("button", { name: "Change" })).toBeDisabled();
  });

  it("E6: any OTHER unsaved edit still holds the Change customer card shut", async () => {
    renderWithProviders(<EditInvoicePage />);
    await screen.findByRole("button", { name: /price history/i });
    await addLine();
    await userEvent.type(screen.getByPlaceholderText("e.g. PO-1234"), "PO-77");
    expect(screen.getByRole("button", { name: "Change" })).toBeDisabled();
  });

  it("E7: an issued edit (SENT) and a reverted draft with an order both exclude themselves", async () => {
    for (const extra of [
      { status: "SENT", issuedEditOn: true, editAction: "EDIT" },
      { orderId: "ord-9", status: "DRAFT", order: { orderNumber: "A-1", status: "DELIVERED" } },
    ]) {
      mockInvoice = draft(extra);
      apiGet.mockClear();
      const { unmount } = renderWithProviders(<EditInvoicePage />);
      await waitFor(() => expect(callsTo((u) => u === "/orders/price-history").length).toBe(1));
      for (const [, cfg] of [
        ...callsTo((u) => u === "/orders/price-history"),
        ...callsTo((u) => u.endsWith("/price-summary")),
      ]) {
        expect((cfg as { params: Record<string, unknown> }).params.excludeInvoiceId).toBe("inv-1");
      }
      unmount();
    }
  });
});
