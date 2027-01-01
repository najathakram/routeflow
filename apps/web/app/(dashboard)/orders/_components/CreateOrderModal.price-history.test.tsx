import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, fireEvent, within, waitFor } from "@/test-utils/render";
import { CostPage } from "@/test-utils/cost-page";
import { CreateOrderModal } from "./CreateOrderModal";

// JSDOM has no scrollIntoView implementation at all (not a stub — genuinely absent), and
// addLineItem's scroll-to-added-row effect calls it. No prior test in this file exercised
// that path (only the customer-not-selected submit guard), so this gap was never hit before.
/**
 * The REAL configuration of the new-order line list: every line is rendered with `onTapPrice` (tap the
 * price to edit it), so the inline price input never shows. The price-history button must still be
 * visible, disabled until a customer is chosen, open the panel without opening the price sheet, and
 * "Use this price" must set the line price through the same path a typed price takes.
 */
window.HTMLElement.prototype.scrollIntoView = jest.fn();

const createOrderMutate = jest.fn();
const mockApiGet = jest.fn();
// Mutable so a test can put the mutation in its error state (the modal's inline API-error banner).
let mockPriceHistory: Record<string, unknown> | undefined;
let mockCreateOrderError: unknown = null;
// Mutable so a test can put a customer in the picker / give them per-product tier prices.
let mockCustomers: Array<Record<string, unknown>> = [];
let mockCustomerPrices: Array<Record<string, unknown>> = [];
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: { data: mockCustomers } }),
  // Like the real hook: nothing until a customer is selected.
  useCustomerPrices: (customerId?: string) => ({ data: customerId ? mockCustomerPrices : [] }),
  useCustomer: () => ({ data: undefined }),
}));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [] } }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/orders", () => ({
  useCreateOrder: () => ({
    mutate: createOrderMutate,
    isPending: false,
    error: mockCreateOrderError,
    reset: jest.fn(),
  }),
  useActiveOrderForCustomer: () => ({ data: undefined }),
  useCustomerPriceHistory: () => ({ data: mockPriceHistory }),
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
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategories: () => ({ data: [] }),
}));
jest.mock("@/lib/api/tobacco", () => ({
  useHasAddon: () => false,
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => mockApiGet(url),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

// B499 — the product-search row's BarcodeScannerButton. The real component's webcam path
// needs getUserMedia + a dynamic @zxing/browser import, impractical in JSDOM — mock it the
// same way the sibling pages' own barcode call sites are exercised elsewhere: capture the
// live onScan/onError props so a test can trigger them directly, same as a real scan would.
let capturedOnScan: ((code: string) => void) | undefined;
let capturedOnError: ((message: string) => void) | undefined;
let capturedOnOpenContinuous: (() => void) | undefined;
jest.mock("@/components/BarcodeScannerButton", () => ({
  BarcodeScannerButton: (props: {
    onScan: (code: string) => void;
    onError?: (message: string) => void;
    onOpenContinuous?: () => void;
    title?: string;
  }) => {
    capturedOnScan = props.onScan;
    capturedOnError = props.onError;
    capturedOnOpenContinuous = props.onOpenContinuous;
    return (
      <button type="button" title={props.title} aria-label={props.title}>
        {props.title}
      </button>
    );
  },
}));

// NOTE: this stubs InlineCreateProductModal for EVERY test in this file (none rendered the real
// one). A test that needs the real create-product form must un-mock it locally.
// The unknown-barcode fallback: capture the props so a test can assert the modal opens with the
// scanned code as its SKU without rendering the real product form.
let capturedInlineCreate: { isOpen: boolean; initialSku?: string } | undefined;
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: (props: { isOpen: boolean; initialSku?: string }) => {
    capturedInlineCreate = props;
    return null;
  },
}));

let mockPriceEditAllowed = true;
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  usePriceEditAllowed: () => mockPriceEditAllowed,
}));

// scan_v2: the flag and the camera are the two seams. The flag is a mutable stub; the camera hook
// hands the test the screen's onDetect so a barcode can be injected without getUserMedia.
let mockScanV2 = false;
jest.mock("@/lib/api/addons", () => ({
  ...jest.requireActual("@/lib/api/addons"),
  useScanV2: () => mockScanV2,
  useOrderUiV2: () => ({ enabled: false, resolved: true }), // order_ui_v2 has its own file (add-line)
}));
let cameraDetect: ((code: string) => void) | undefined;
let cameraEnabled: boolean | undefined;
jest.mock("./scan/useContinuousScanCamera", () => ({
  useContinuousScanCamera: ({
    enabled,
    onDetect,
  }: {
    enabled: boolean;
    onDetect: (c: string) => void;
  }) => {
    cameraDetect = onDetect;
    cameraEnabled = enabled;
    return {
      videoRef: { current: null },
      torchAvailable: false,
      torchOn: false,
      toggleTorch: jest.fn(),
      refocus: jest.fn(),
      error: null,
    };
  },
}));
jest.mock("@/lib/scan-cue", () => ({ playScanCue: jest.fn(), unlockScanCue: jest.fn() }));

const mockResolveProductByCode = jest.fn();

// units_v1: the flag and the product's ladder, mutable per test (default: flag OFF = today's modal).
let mockUnitsEnabled = false;
let mockProductUnits: unknown[] = [];
jest.mock("@/lib/api/product-units", () => ({
  useUnitsEnabled: () => mockUnitsEnabled,
  useProductUnits: (_id: string, enabled: boolean) => ({
    data: enabled ? mockProductUnits : undefined,
  }),
}));
jest.mock("@/lib/barcode-resolve", () => ({
  resolveProductByCode: (code: string) => mockResolveProductByCode(code),
}));

const mockToast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));

// SA-090f (#1271) pin: scheduleScannerRefocus runs in EVERY addLineItem post-commit tail
// (unlike the toast, which is skipped on the scan screen) — the one call a test can force to
// throw there without needing a real DOM focus target.
const mockScheduleScannerRefocus = jest.fn();
jest.mock("@/lib/refocus-scanner", () => ({
  scheduleScannerRefocus: (...args: unknown[]) => mockScheduleScannerRefocus(...args),
  isTextEntryActive: () => false,
}));

const tiered = {
  notFound: false,
  archived: false,
  product: { id: "prod-1", name: "Widget", pricePerUnit: "10", priceTier2: "8", unit: "each" },
};
const acme = { id: "c1", businessName: "Acme Foods", pricingTier: 2 };
const historyResponse = {
  customerId: "c1",
  customerName: "Acme Foods",
  productId: "prod-1",
  productName: "Widget",
  costVisible: false,
  rows: [
    {
      date: "2026-09-20T00:00:00.000Z",
      source: "INVOICE",
      unitPrice: 9,
      unitLabel: "each",
      unitsPerBox: null,
      qty: 4,
      boxes: null,
      pieces: null,
      avgCostAtSale: null,
      invoiceId: "inv-1",
      invoiceNumber: "INV-0001",
      orderId: "ord-1",
      orderNumber: "ORD-0001",
      priceType: null,
    },
  ],
  summaries: [{ unitLabel: "each", last: 9, low: 9, high: 9, qtySold: 4, currentAvgCost: null }],
};

const pickCustomer = async (name: string) => {
  fireEvent.change(screen.getByPlaceholderText("Search by business name…"), {
    target: { value: name.slice(0, 3) },
  });
  fireEvent.click(await screen.findByText(name));
};

describe("CreateOrderModal - the remembered price pre-fill (SA-1072)", () => {
  const priceControl = () =>
    screen.getAllByLabelText("Change price")[0].closest("button, [role=button]") as HTMLElement;
  const scanned = async (pricingTier: number) => {
    mockCustomers = [{ ...acme, pricingTier }];
    renderWithProviders(<CreateOrderModal isOpen onClose={jest.fn()} />);
    await pickCustomer("Acme Foods");
    capturedOnScan!("111");
    await screen.findByText("Widget");
    return priceControl().textContent;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockCustomerPrices = [];
    mockScanV2 = false;
    mockUnitsEnabled = false;
    mockProductUnits = [];
    mockResolveProductByCode.mockResolvedValue(tiered);
    mockApiGet.mockResolvedValue({ data: { taxRate: 0 } });
  });
  afterEach(() => {
    mockPriceHistory = undefined;
    mockPriceEditAllowed = true;
  });

  // W-3621: a sent price is refused (403) without the price right; with none sent the server books the memory itself.
  it.each([
    ["typed down to 7", { lastPrice: 7, stickyPrice: null }, "$10.00"],
    ["typed up to 12", { lastPrice: 12, stickyPrice: 12 }, "$12.00"],
  ])("no price right, %s: the line sends no unitPrice", async (_, row, shown) => {
    mockPriceEditAllowed = false;
    mockPriceHistory = { "prod-1": { ...row, listPriceAtTime: 10 } };
    expect(await scanned(1)).toContain(shown);
    fireEvent.click(screen.getByRole("button", { name: "Create Order" }));
    await waitFor(() => expect(createOrderMutate).toHaveBeenCalled());
    expect(createOrderMutate.mock.calls[0][0].items[0]).not.toHaveProperty("unitPrice");
  });

  // W-3487: today's own price, typed, is a typed price: sent with the order, and it counts for the whole line on a merge.
  const typePrice = (...values: string[]) => {
    fireEvent.click(priceControl());
    const sheet = screen.getByRole("dialog", { name: /^Edit / });
    const box = within(sheet).getByLabelText("Price");
    fireEvent.focus(box);
    values.forEach((value) => fireEvent.change(box, { target: { value } }));
    fireEvent.click(within(sheet).getByRole("button", { name: "Close" }));
  };
  const sent = async (nth = 0) => {
    fireEvent.click(await screen.findByRole("button", { name: nth ? /^Merge/ : "Create Order" }));
    await waitFor(() => expect(createOrderMutate).toHaveBeenCalledTimes(nth + 1));
    return createOrderMutate.mock.calls[nth][0];
  };

  it.each<[number | null, string]>([
    [null, "no free units"],
    [3, "free units, which stay at the list price"],
  ])("the list price typed over an offered 7.00 is named and sent (%s: %s)", async (freeUnits) => {
    mockPriceHistory = { "prod-1": { lastPrice: 7, stickyPrice: null, listPriceAtTime: 10 } };
    const lines = [{ productId: "prod-1", qty: 1, unitPrice: 7, unitsPerBox: null, freeUnits }];
    const activeOrder = { id: "o1", orderNumber: "ORD-7", status: "PENDING", total: 7, lines };
    const data = { code: "MERGE_CHOICE_REQUIRED", message: "choose", activeOrder };
    createOrderMutate.mockImplementationOnce((_body, { onError }) =>
      onError({ response: { status: 409, data } }),
    );
    expect(await scanned(1)).toContain("$7.00");
    typePrice("10");
    const items = [{ productId: "prod-1", qty: 1, unitPrice: 10 }];
    expect((await sent()).items).toEqual(items);
    expect((await screen.findByTestId("merge-changes")).textContent).toBe(
      "Widget: all 2 at $10.00 (was $7.00).",
    );
    // merge-header.db.spec.ts ("the page's own request") sends this body through the real merge
    expect(await sent(1)).toEqual({
      customerId: "c1",
      items,
      notes: "",
      urgent: false,
      fulfillPath: "ROUTE",
      mergeChoice: "merge",
      idempotencyKey: expect.any(String),
    });
  });

  it("the customer's special price typed over another one is sent too", async () => {
    mockPriceHistory = {};
    expect(await scanned(2)).toContain("$8.00");
    typePrice("9", "8");
    expect((await sent()).items[0].unitPrice).toBe(8);
  });

  it.each<[string, () => Promise<void>]>([
    ["cleared", async () => typePrice("10", "")],
    [
      "typed for another customer",
      async () => {
        mockCustomers = [{ ...acme, id: "c2", businessName: "Beta Foods", pricingTier: 1 }];
        fireEvent.click(screen.getByRole("button", { name: "Change customer" }));
        await pickCustomer("Beta Foods");
      },
    ],
  ])("the list price %s is not sent", async (_, then) => {
    mockPriceHistory = {};
    await scanned(1);
    typePrice("10");
    await then();
    expect((await sent()).items[0]).not.toHaveProperty("unitPrice");
  });

  it("B13: a tier price remembered from a SPECIAL line doesn't pre-fill", async () => {
    mockPriceHistory = { "prod-1": { lastPrice: 12, stickyPrice: null, listPriceAtTime: 10 } };
    expect(await scanned(1)).toContain("$10.00");
  });

  it("B15 guard: a real upsell still pre-fills", async () => {
    mockPriceHistory = { "prod-1": { lastPrice: 12, stickyPrice: 12, listPriceAtTime: 10 } };
    expect(await scanned(1)).toContain("$12.00");
  });

  it("B15 guard: a discount below the tier still pre-fills", async () => {
    mockPriceHistory = { "prod-1": { lastPrice: 7, stickyPrice: null, listPriceAtTime: 10 } };
    expect(await scanned(1)).toContain("$7.00");
  });

  it('B15 guard: "Last:" still shows the remembered tier price', async () => {
    mockPriceHistory = { "prod-1": { lastPrice: 12, stickyPrice: null, listPriceAtTime: 10 } };
    await scanned(1);
    fireEvent.click(priceControl());
    expect(await screen.findByText(/Last: \$12\.00/)).toBeInTheDocument();
  });
});

describe("CreateOrderModal - price history button (real onTapPrice configuration)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCustomers = [acme];
    mockCustomerPrices = [];
    mockScanV2 = true; // the customer's tier re-prices a line scanned before the customer (D1)
    mockUnitsEnabled = false;
    mockProductUnits = [];
    mockResolveProductByCode.mockResolvedValue(tiered);
    mockApiGet.mockImplementation((url: string) =>
      url.includes("/price-history")
        ? Promise.resolve({ data: historyResponse })
        : Promise.resolve({ data: { taxRate: 0 } }),
    );
  });

  it("is visible on the line, disabled until a customer is chosen, then opens the panel (not the price sheet)", async () => {
    renderWithProviders(<CreateOrderModal isOpen onClose={jest.fn()} />);
    capturedOnScan!("111");
    await screen.findByText("Widget");
    // the tap-to-edit price: there is NO inline price input in this configuration
    expect(screen.getAllByLabelText("Change price").length).toBeGreaterThan(0);

    const btn = screen.getByRole("button", { name: "Price history" });
    expect(btn).toBeDisabled();

    await pickCustomer("Acme Foods");
    const ready = await screen.findByRole("button", { name: "Price history" });
    expect(ready).toBeEnabled();

    // userEvent (not fireEvent): it honours `pointer-events: none`, so a popover portaled outside the
    // Radix Dialog (body pointer-events off) is NOT clickable here.
    await userEvent.setup().click(ready);
    const panel = await screen.findByRole("dialog", { name: "Price history" });
    expect(await within(panel).findByText("Customer: Acme Foods")).toBeInTheDocument();
    // the price sheet did not open
    expect(screen.queryByRole("dialog", { name: /^edit /i })).not.toBeInTheDocument();
    expect(mockApiGet).toHaveBeenCalledWith("/customers/c1/products/prod-1/price-history");
  });

  it("the batched price-summary request is made only while the modal is open", async () => {
    mockApiGet.mockImplementation((url: string) =>
      url.includes("/price-summary")
        ? Promise.resolve({ data: {} })
        : Promise.resolve({ data: { taxRate: 0 } }),
    );
    const summaryCalls = () =>
      mockApiGet.mock.calls.filter((c) => String(c[0]).includes("/price-summary")).length;
    const { rerender, queryClient } = renderWithProviders(
      <CreateOrderModal isOpen onClose={jest.fn()} />,
    );
    capturedOnScan!("111");
    await screen.findByText("Widget");
    await pickCustomer("Acme Foods");
    await waitFor(() => expect(summaryCalls()).toBe(1));

    // closed (state is kept until the next open): nothing may refetch the summary behind the scenes
    rerender(<CreateOrderModal isOpen={false} onClose={jest.fn()} />);
    mockApiGet.mockClear();
    await queryClient.invalidateQueries({ queryKey: ["customers"] });
    await new Promise((r) => setTimeout(r, 30));
    expect(summaryCalls()).toBe(0);
  });

  it("Use this price sets the line price through the normal path (a one-time Discounted price)", async () => {
    renderWithProviders(<CreateOrderModal isOpen onClose={jest.fn()} />);
    capturedOnScan!("111");
    await screen.findByText("Widget");
    await pickCustomer("Acme Foods");
    expect(await screen.findByText("$8.00 / each")).toBeInTheDocument(); // the customer's tier price

    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Price history" }));
    const panel = await screen.findByRole("dialog", { name: "Price history" });
    await user.click(await within(panel).findByRole("button", { name: "Use this price ($9.00)" }));

    expect(screen.queryByRole("dialog", { name: "Price history" })).not.toBeInTheDocument();
    expect(await screen.findByText("$9.00 / each")).toBeInTheDocument();
  });

  const openReadyLine = async () => {
    renderWithProviders(<CreateOrderModal isOpen onClose={jest.fn()} />);
    capturedOnScan!("111");
    await screen.findByText("Widget");
    await pickCustomer("Acme Foods");
    await screen.findByText("$8.00 / each");
    return {
      user: userEvent.setup(),
      trigger: await screen.findByRole("button", { name: "Price history" }),
    };
  };

  it.each([["{Enter}"], [" "]])(
    "key %j on the trigger opens the popover (form never eats it)",
    async (key) => {
      const { user, trigger } = await openReadyLine();
      trigger.focus();
      expect(trigger).toHaveFocus();
      await user.keyboard(key);
      expect(await screen.findByRole("dialog", { name: "Price history" })).toBeInTheDocument();
    },
  );

  it("Enter on a focused Use button applies the price and closes (the form never eats it)", async () => {
    const { user, trigger } = await openReadyLine();
    await user.click(trigger);
    const panel = await screen.findByRole("dialog", { name: "Price history" });
    const use = await within(panel).findByRole("button", { name: "Use this price ($9.00)" });
    use.focus();
    expect(use).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(screen.queryByRole("dialog", { name: "Price history" })).not.toBeInTheDocument();
    expect(await screen.findByText("$9.00 / each")).toBeInTheDocument();
  });
});

describe("CreateOrderModal - the page's cost eye (W-3689)", () => {
  const withCost = { ...tiered, product: { ...tiered.product, averageCost: "3.27" } };
  const open = async (
    page: Partial<React.ComponentProps<typeof CostPage>>,
    product: unknown = withCost,
  ) => {
    jest.clearAllMocks();
    mockCustomerPrices = [];
    mockPriceHistory = undefined;
    mockCustomers = [acme];
    mockResolveProductByCode.mockResolvedValue(product);
    renderWithProviders(
      <CostPage {...page}>
        <CreateOrderModal isOpen onClose={jest.fn()} />
      </CostPage>,
    );
    await pickCustomer("Acme Foods");
    expect(screen.queryByRole("button", { name: /(show|hide) cost/i })).toBeNull(); // nothing to show yet
    capturedOnScan!("111");
    await screen.findByText("Widget");
  };
  const html = () => document.body.innerHTML;

  it("hidden: no cost in the window until the eye is pressed", async () => {
    await open({});
    expect(html()).not.toMatch(/3\.27|cost \$/);
    fireEvent.click(screen.getByRole("button", { name: "Show cost" }));
    expect(screen.getByText(/cost \$3\.27/)).toBeInTheDocument();
  });

  it("the business starts shown: the cost is there at once", async () => {
    await open({ start: "shown" });
    expect(screen.getByText(/cost \$3\.27/)).toBeInTheDocument();
  });

  it("no line has a cost: no eye that does nothing", async () => {
    await open({}, { ...tiered, product: { ...tiered.product, averageCost: null } });
    expect(screen.queryByRole("button", { name: /cost/i })).toBeNull();
  });

  it("no right to see cost: no eye, no figure", async () => {
    await open({ mayShow: false });
    expect(screen.queryByRole("button", { name: /cost/i })).toBeNull();
    expect(html()).not.toMatch(/3\.27|cost \$/);
  });
});
