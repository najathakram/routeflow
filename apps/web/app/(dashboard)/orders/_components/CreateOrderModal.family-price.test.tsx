import * as React from "react";
import userEvent from "@testing-library/user-event";
import { act, fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { CreateOrderModal } from "./CreateOrderModal";

/** W-3659: type one flavor's price on a new order; one question for the other flavors; only a press moves them. */
window.HTMLElement.prototype.scrollIntoView = jest.fn();

const createOrderMutate = jest.fn();
let customerPrices: {
  data?: { productId: string; pricingTier: number }[];
  isPending?: boolean;
};
let history: Record<string, { lastPrice: number; stickyPrice?: number | null }> | undefined;
let layerRows: Record<string, unknown[]> | undefined;
let layerPending: boolean;
let mockPriceRight: boolean;
const mockAcme = { id: "c1", businessName: "Acme Foods", pricingTier: 1 };
const mockBeta = { id: "c2", businessName: "Beta Bakery", pricingTier: 1 };

jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  usePriceEditAllowed: () => mockPriceRight,
}));
jest.mock("@/lib/api/useCustomerPriceLayer", () => {
  const { priceLayerStatus } = jest.requireActual("@routeflow/pricing");
  return {
    useCustomerPriceLayer: (customerId?: string) => {
      const enabled = (!!layerRows || layerPending) && !!customerId;
      const data = layerRows && { complete: true, products: layerRows };
      return {
        ...priceLayerStatus({ enabled, isPending: layerPending, isError: false, data }),
        layerOf: (id?: string) => (enabled && id ? layerRows?.[id] : undefined),
        error: null,
        refetch: jest.fn(),
      };
    },
  };
});
jest.mock("@/lib/tenant-features", () => ({
  useTenantFeatures: () => ({
    data: {
      capabilities: {
        fulfilment: {
          methods: ["SHIP"],
          staffDefault: "SHIP",
          staffOpensAs: "order",
          portalMethods: [],
          portalDefault: null,
          counter: "off",
          fleet: false,
          consistent: true,
        },
      },
    },
    isError: false,
    refetch: jest.fn(),
  }),
}));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: { data: [mockAcme, mockBeta] } }),
  useCustomerPrices: () => customerPrices,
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
    error: null,
    reset: jest.fn(),
  }),
  useActiveOrderForCustomer: () => ({ data: undefined }),
  useCustomerPriceHistory: () => ({ data: history, isLoading: !history }),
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
jest.mock("@/lib/api/tobacco", () => ({
  useHasAddon: () => false,
  useTenantAddons: () => ({ data: undefined, isLoading: false, isSuccess: false }),
}));
jest.mock("@/lib/api/addons", () => ({
  ...jest.requireActual("@/lib/api/addons"),
  useScanV2: () => true,
  useOrderUiV2: () => ({ enabled: false, resolved: true }),
}));
jest.mock("@/components/CustomerAccountStrip", () => ({ CustomerAccountStrip: () => null }));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn().mockResolvedValue({ data: { taxRate: 0 } }),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));
let capturedOnScan: ((code: string) => void) | undefined;
jest.mock("@/components/BarcodeScannerButton", () => ({
  BarcodeScannerButton: (props: { onScan: (code: string) => void; title?: string }) => {
    capturedOnScan = props.onScan;
    return <button type="button">{props.title}</button>;
  },
}));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));
jest.mock("@/lib/scan-cue", () => ({ playScanCue: jest.fn(), unlockScanCue: jest.fn() }));
const mockCatalog = new Map<string, Record<string, unknown>>();
jest.mock("@/lib/barcode-resolve", () => ({
  resolveProductByCode: async (code: string) => ({
    notFound: false,
    archived: false,
    product: mockCatalog.get(code),
  }),
}));

const idOf = (name: string) => `p-${name.replace(/ /g, "_")}`;
/** A product of its own, a flavor only by its name, unless `over` links it to a parent. */
const flavor = (name: string, over: Record<string, unknown> = {}) => ({
  id: idOf(name),
  name,
  pricePerUnit: "13",
  unit: "Box",
  unitsPerBox: 10,
  parentProductId: null,
  parent: null,
  ...over,
});
const [PEACH, MANGO, KIWI] = ["Peach", "Mango", "Kiwi"].map((f) => `Acme Pod 5000 ${f}`);
const three = [PEACH, MANGO, KIWI].map((n) => flavor(n));

let clock = 1_000_000;
beforeEach(() => {
  jest.clearAllMocks();
  mockCatalog.clear();
  customerPrices = { data: [] };
  history = {};
  layerRows = undefined;
  layerPending = false;
  mockPriceRight = true;
  jest.spyOn(Date, "now").mockImplementation(() => clock);
});
afterEach(() => jest.restoreAllMocks());

const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 70))));
async function pick(name = "Acme Foods") {
  fireEvent.change(screen.getByPlaceholderText("Search by business name…"), {
    target: { value: name.slice(0, 3) },
  });
  fireEvent.click(await screen.findByText(name));
  await settle();
}
async function add(p: Record<string, unknown>) {
  mockCatalog.set(p.id as string, p);
  await act(async () => capturedOnScan!(p.id as string));
  await settle();
}
async function open(products: Record<string, unknown>[], customer: string | null = "Acme Foods") {
  const view = renderWithProviders(<CreateOrderModal isOpen onClose={jest.fn()} />);
  if (customer) await pick(customer);
  for (const p of products) await add(p);
  return view;
}
// the totals under the lines name the products too
const rowOf = (name: string) =>
  screen
    .getAllByText(name)
    .map((el) => el.closest("li"))
    .find((li) => li?.querySelector("[data-line-price-trigger]"))!;
const price = (name: string) => rowOf(name).querySelector("[data-line-price-trigger]")!;
const sheet = () => screen.getByRole("dialog", { name: /^Edit / });
function type(name: string, value: string) {
  fireEvent.click(price(name));
  fireEvent.change(within(sheet()).getByLabelText("Price"), { target: { value } });
}
async function close(how: "Done" | "Close" = "Done") {
  fireEvent.click(within(sheet()).getByRole("button", { name: how }));
  await settle();
}
async function set(name: string, value: string) {
  type(name, value);
  await close();
}
async function press(name: RegExp | string) {
  clock += 1000;
  fireEvent.click(screen.getByRole("button", { name }));
  await settle();
}
const question = () => screen.queryByRole("button", { name: /^Make / });
const sent = async () => {
  await waitFor(() => expect(screen.getByRole("button", { name: /save as draft/i })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: /save as draft/i }));
  const { items } = createOrderMutate.mock.calls[0][0];
  return Object.fromEntries(
    items.map((i: { productId: string; unitPrice?: number }) => [
      i.productId.replace("p-", "").replace(/_/g, " "),
      i.unitPrice,
    ]),
  );
};

describe("New order: one flavor's price for the others (W-3659)", () => {
  it("asks once the price sheet closes, under that line, and moves nothing by itself", async () => {
    await open(three);
    type(PEACH, "16");
    expect(question()).toBeNull(); // still typing
    await close();
    const ask = question()!;
    expect(ask).toHaveTextContent("Make the other 2 $16.00");
    expect(rowOf(PEACH)).toContainElement(ask);
    expect(rowOf(PEACH)).toHaveTextContent("The other 2 flavors are still $13.00.");
    expect(price(MANGO)).toHaveTextContent("$13.00");
    expect(await sent()).toEqual({ [PEACH]: 16, [MANGO]: undefined, [KIWI]: undefined });
  });

  it("a press moves the others, and the order is sent with their price", async () => {
    await open(three);
    await set(PEACH, "16");
    await press("Make the other 2 $16.00");
    expect(price(KIWI)).toHaveTextContent("$16.00");
    expect(await sent()).toEqual({ [PEACH]: 16, [MANGO]: 16, [KIWI]: 16 });
  });

  it("Undo puts back every earlier price; a line's own Undo only that one; quantities stay", async () => {
    await open(three);
    await set(PEACH, "16");
    await press("Make the other 2 $16.00");
    await add(three[2]); // one more Kiwi
    await press(/^Undo Kiwi: back to \$13\.00/);
    expect(price(KIWI)).toHaveTextContent("$13.00");
    expect(price(MANGO)).toHaveTextContent("$16.00");
    await press("Undo: back to $13.00");
    expect(price(MANGO)).toHaveTextContent("$13.00");
    expect(price(PEACH)).toHaveTextContent("$16.00");
    expect(await sent()).toEqual({ [PEACH]: 16, [MANGO]: undefined, [KIWI]: undefined });
    const kiwi = createOrderMutate.mock.calls[0][0].items.find(
      (i: { productId: string }) => i.productId === idOf(KIWI),
    );
    expect(kiwi.boxes).toBe(2);
  });

  it.each(["Escape", "Close"])("%s on the sheet asks too", async (how) => {
    await open(three);
    type(PEACH, "16");
    if (how === "Escape") {
      fireEvent.keyDown(sheet(), { key: "Escape" });
      await settle();
    } else await close("Close");
    expect(question()).toHaveTextContent("Make the other 2 $16.00");
  });

  it("an emptied price box asks nothing", async () => {
    await open(three);
    type(PEACH, "16");
    fireEvent.change(within(sheet()).getByLabelText("Price"), { target: { value: "" } });
    await close();
    expect(price(PEACH)).toHaveTextContent("$13.00");
    expect(question()).toBeNull();
  });

  it("flavors linked to one parent are asked, another product and another size are not", async () => {
    const linked = { parentProductId: "fam", parent: { name: "Cola" } };
    await open([
      flavor("Cherry", linked),
      flavor("Lime", linked),
      flavor("Vanilla", { ...linked, unitsPerBox: 20 }),
      flavor("Acme Lighter"),
    ]);
    await set("Cola - Cherry", "16");
    await press("Make it $16.00 too");
    expect(price("Cola - Lime")).toHaveTextContent("$16.00");
    expect(price("Cola - Vanilla")).toHaveTextContent("$13.00");
    expect(price("Acme Lighter")).toHaveTextContent("$13.00");
  });

  it("a flavor added after the typed ones is asked about", async () => {
    await open(three.slice(0, 2));
    await set(PEACH, "16");
    await press("Make it $16.00 too");
    await add(three[2]);
    expect(rowOf(KIWI)).toHaveTextContent("You set $16.00 for this family.");
    await press("Make it $16.00 too");
    expect(price(KIWI)).toHaveTextContent("$16.00");
  });

  it("a price typed by hand and the customer's own price stay", async () => {
    customerPrices = { data: [{ productId: idOf(KIWI), pricingTier: 2 }] };
    await open([
      ...three.slice(0, 2),
      flavor(KIWI, { priceTier2: "11" }),
      flavor("Acme Pod 5000 Lime"),
    ]);
    await set(MANGO, "15");
    await set(PEACH, "16");
    await press("Make it $16.00 too");
    expect(price("Acme Pod 5000 Lime")).toHaveTextContent("$16.00");
    expect(price(MANGO)).toHaveTextContent("$15.00");
    expect(price(KIWI)).toHaveTextContent("$11.00");
  });

  it("a price agreed with the customer stays", async () => {
    const row = { ref: "pack", label: null, price: 11, listPrice: 13, source: "customer" };
    layerRows = { [idOf(KIWI)]: [{ ...row, aboveList: false }] };
    for (const n of [PEACH, MANGO]) layerRows[idOf(n)] = [];
    await open(three);
    await set(PEACH, "16");
    await press("Make it $16.00 too");
    expect(price(MANGO)).toHaveTextContent("$16.00");
    expect(price(KIWI)).toHaveTextContent("$11.00");
  });

  it("a customer on a special tier is asked like any other", async () => {
    mockAcme.pricingTier = 2;
    try {
      await open(three.map((p) => ({ ...p, priceTier2: "12" })));
      await set(PEACH, "16");
      await press("Make the other 2 $16.00");
      expect(await sent()).toEqual({ [PEACH]: 16, [MANGO]: 16, [KIWI]: 16 });
    } finally {
      mockAcme.pricingTier = 1;
    }
  });

  it("the last price pre-filled for the customer is no typed price: it is asked, and Undo brings it back", async () => {
    history = { [idOf(KIWI)]: { lastPrice: 12 } };
    await open(three);
    expect(price(KIWI)).toHaveTextContent("$12.00");
    await set(PEACH, "16");
    await press("Make the other 2 $16.00");
    await press(/^Undo: back to/);
    expect(await sent()).toEqual({ [PEACH]: 16, [MANGO]: undefined, [KIWI]: 12 });
  });

  it.each([
    ["without the price right", () => (mockPriceRight = false)],
    ["while the customer's prices are unread", () => (customerPrices = { isPending: true })],
    ["while the customer's earlier prices load", () => (history = undefined)],
    ["while the agreed prices are unread", () => (layerPending = true)],
  ])("%s nothing is asked", async (_n, given) => {
    given();
    await open(three);
    await set(PEACH, "16");
    expect(price(PEACH)).toHaveTextContent("$16.00");
    expect(question()).toBeNull();
  });

  it("without a customer it asks; another customer ends the question and the Undo", async () => {
    await open(three, null);
    await set(PEACH, "16");
    expect(question()).toBeInTheDocument();
    await pick();
    await press("Make the other 2 $16.00");
    fireEvent.click(screen.getByRole("button", { name: "Change customer" }));
    await pick("Beta Bakery");
    expect(screen.queryByRole("button", { name: /^(Make|Undo)/ })).toBeNull();
    expect(price(MANGO)).toHaveTextContent("$16.00");
  });

  it("a second order in the same window keeps its question when its customer is picked", async () => {
    const view = await open([]); // the first order was for Acme Foods
    view.rerender(<CreateOrderModal isOpen={false} onClose={jest.fn()} />);
    view.rerender(<CreateOrderModal isOpen onClose={jest.fn()} />);
    await settle();
    for (const p of three) await add(p);
    await set(PEACH, "16");
    expect(question()).toBeInTheDocument();
    await pick("Beta Bakery");
    expect(question()).toHaveTextContent("Make the other 2 $16.00");
  });

  it("a person's Enter presses the button; the form's Enter rule doesn't swallow it", async () => {
    await open(three);
    await set(PEACH, "16");
    clock += 1000;
    act(() => question()!.focus());
    await userEvent.keyboard("{Enter}");
    await settle();
    expect(price(MANGO)).toHaveTextContent("$16.00");
    expect(createOrderMutate).not.toHaveBeenCalled();
  });

  it("a scan that starts on the button goes to the search and presses nothing", async () => {
    await open(three);
    await set(PEACH, "16");
    clock += 1000;
    act(() => question()!.focus());
    await userEvent.keyboard("77{Enter}");
    await settle();
    expect(price(MANGO)).toHaveTextContent("$13.00");
    expect(question()).not.toHaveFocus();
  });
});
