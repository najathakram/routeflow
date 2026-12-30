import * as React from "react";
import { act, cleanup } from "@testing-library/react";
import { screen, within, fireEvent, waitFor, renderWithProviders } from "@/test-utils/render";
import ExpensesPage from "./page";

/**
 * W-2135 PR-A: a boxed product picked on the New supplier bill sends its case size and case cost, so 8 boxes
 * at 41.25 are 40 pieces at 8.25 and never 8 pieces at 41.25 (the 19.73 average).
 */

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/vendor-bills",
  useSearchParams: () => new URLSearchParams("tab=inventory"),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
const mockGet = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: (...a: unknown[]) => mockGet(...a), post: jest.fn() },
}));
const mockInlineCreated = {
  id: "p12",
  name: "Acme Juice",
  unit: "piece",
  pricePerUnit: "0",
  unitsPerBox: 12,
};
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: ({ onCreated }: { onCreated: (p: unknown) => void }) => (
    <button onClick={() => onCreated(mockInlineCreated)}>finish inline create</button>
  ),
}));
jest.mock("@/components/ScanInvoiceModal", () => ({ ScanInvoiceModal: () => null }));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));

const PRODUCTS = [
  { id: "p5", name: "Acme Cola", unit: "piece", averageCost: "8.25", unitsPerBox: 5 },
  { id: "p6", name: "Acme Crate", unit: "piece", unitsPerBox: 5 },
  { id: "p1", name: "Acme Bag", unit: "piece", averageCost: "2.5", unitsPerBox: 1 },
];
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: PRODUCTS } }),
}));

const mockCreateBill = jest.fn();
jest.mock("@/lib/api/vendor-bills", () => ({
  ...jest.requireActual("@/lib/api/vendor-bills"),
  useVendorBills: () => ({
    data: { data: [], meta: { total: 0, page: 1, limit: 20, totalPages: 1, needsMappingCount: 0 } },
    isLoading: false,
    isError: false,
  }),
  useCreateVendorBill: () => ({ mutate: mockCreateBill, isPending: false }),
  useBulkDeleteVendorBills: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/inventory", () => ({
  ...jest.requireActual("@/lib/api/inventory"),
  useSuppliers: () => ({ data: [{ id: "s1", name: "Acme Supply" }] }),
  usePurchaseOrders: () => ({ data: { data: [] } }),
  usePurchaseOrder: () => ({ data: undefined }),
}));

async function openDialog() {
  renderWithProviders(<ExpensesPage />);
  fireEvent.click((await screen.findAllByRole("button", { name: "New bill" }))[0]);
  const dialog = await screen.findByRole("dialog", { name: /New supplier bill/ });
  const [supplier] = within(dialog).getAllByRole("combobox");
  fireEvent.change(supplier, { target: { value: "s1" } });
  const [, due] = Array.from(dialog.querySelectorAll('input[type="date"]'));
  fireEvent.change(due, { target: { value: "2026-12-30" } });
  return dialog;
}

async function pick(dialog: HTMLElement, name: string) {
  const product = within(dialog).getByPlaceholderText(/Search product/);
  fireEvent.focus(product);
  fireEvent.mouseDown(await screen.findByRole("option", { name: new RegExp(name) }));
}

async function openAndPick(name: string) {
  const dialog = await openDialog();
  await pick(dialog, name);
  return dialog;
}

/** The lookups that can answer have answered, and the lines are drawn. */
const answered = () => act(() => new Promise<void>((done) => setTimeout(done, 0)));

async function scan(dialog: HTMLElement, code: string, levels?: string[], p = PRODUCTS[0]) {
  mockGet.mockResolvedValue({ data: { ...p, ...(levels ? { scanMatch: { code, levels } } : {}) } });
  const input = within(dialog).getByPlaceholderText(/Scan barcode/);
  fireEvent.change(input, { target: { value: code } });
  fireEvent.keyDown(input, { key: "Enter" });
  await answered();
}

const submit = (dialog: HTMLElement) =>
  fireEvent.click(within(dialog).getByRole("button", { name: "Create bill" }));

beforeEach(() => {
  jest.clearAllMocks();
  mockGet.mockResolvedValue({ data: {} });
});

describe("New supplier bill: case size (W-2135 PR-A)", () => {
  it("a boxed product sends packSize 5 and the case cost 41.25", async () => {
    const dialog = await openAndPick("Acme Cola");
    expect(within(dialog).getByLabelText("Pcs/case")).toHaveValue(5);
    expect(within(dialog).getByLabelText("Case Cost ($)")).toHaveValue(41.25);
    fireEvent.change(within(dialog).getAllByRole("spinbutton")[0], { target: { value: "8" } });
    submit(dialog);
    expect(mockCreateBill.mock.calls[0][0].items[0]).toMatchObject({
      qty: 8,
      unitCost: 41.25,
      packSize: 5,
    });
  });

  it("a one-per-box product sends no packSize and the piece cost", async () => {
    const dialog = await openAndPick("Acme Bag");
    expect(within(dialog).getByLabelText("Pcs/case")).toHaveValue(null);
    submit(dialog);
    const item = mockCreateBill.mock.calls[0][0].items[0];
    expect(item.unitCost).toBe(2.5);
    expect(item.packSize).toBeUndefined();
  });

  it("typing Pcs/case by hand sends it and keeps the typed cost", async () => {
    const dialog = await openAndPick("Acme Bag");
    fireEvent.change(within(dialog).getByLabelText("Pcs/case"), { target: { value: "6" } });
    fireEvent.change(within(dialog).getByLabelText("Case Cost ($)"), { target: { value: "15" } });
    submit(dialog);
    expect(mockCreateBill.mock.calls[0][0].items[0]).toMatchObject({ unitCost: 15, packSize: 6 });
  });

  it("the Qty label says Box on a case line, also when Pcs/case is typed, and back to the unit when cleared", async () => {
    const dialog = await openAndPick("Acme Cola");
    expect(within(dialog).getByText("Qty (Box)")).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText("Pcs/case"), { target: { value: "" } });
    expect(within(dialog).getByText("Qty (piece)")).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText("Pcs/case"), { target: { value: "6" } });
    expect(within(dialog).getByText("Qty (Box)")).toBeInTheDocument();
  });

  it("Pcs/case below 1 is not sent", async () => {
    const dialog = await openAndPick("Acme Bag");
    const pack = within(dialog).getByLabelText("Pcs/case");
    expect(pack).toHaveAttribute("min", "1");
    fireEvent.change(pack, { target: { value: "-3" } });
    submit(dialog);
    expect(mockCreateBill.mock.calls[0][0].items[0].packSize).toBeUndefined();
  });

  it("an untouched line takes each pick in full: Cola then Bag, Bag then Cola, costless 5-pack then Bag", async () => {
    const dialog = await openAndPick("Acme Cola");
    await pick(dialog, "Acme Bag");
    expect(within(dialog).getByLabelText("Pcs/case")).toHaveValue(null);
    expect(within(dialog).getByLabelText("Unit Cost ($)")).toHaveValue(2.5);
    await pick(dialog, "Acme Cola");
    expect(within(dialog).getByLabelText("Pcs/case")).toHaveValue(5);
    expect(within(dialog).getByLabelText("Case Cost ($)")).toHaveValue(41.25);
    await pick(dialog, "Acme Crate");
    expect(within(dialog).getByLabelText("Pcs/case")).toHaveValue(5);
    await pick(dialog, "Acme Bag");
    expect(within(dialog).getByLabelText("Pcs/case")).toHaveValue(null);
  });

  it("Cola, a typed 37.50, then Bag keeps 37.50 and pack 5", async () => {
    const dialog = await openAndPick("Acme Cola");
    fireEvent.change(within(dialog).getByLabelText("Case Cost ($)"), {
      target: { value: "37.50" },
    });
    await pick(dialog, "Acme Bag");
    expect(within(dialog).getByLabelText("Case Cost ($)")).toHaveValue(37.5);
    expect(within(dialog).getByLabelText("Pcs/case")).toHaveValue(5);
  });

  it("re-picking a product keeps a typed cost and the row's own Pcs/case", async () => {
    const dialog = await openAndPick("Acme Bag");
    fireEvent.change(within(dialog).getByLabelText("Unit Cost ($)"), { target: { value: "9" } });
    await pick(dialog, "Acme Cola");
    expect(within(dialog).getByLabelText("Unit Cost ($)")).toHaveValue(9);
    expect(within(dialog).getByLabelText("Pcs/case")).toHaveValue(null);
  });

  it("scan: a case code adds a case line, a piece code a piece line, and a scan counts up only its own unit", async () => {
    const dialog = await openDialog();
    await scan(dialog, "CASE-1", ["BOX"]);
    expect(within(dialog).getByLabelText("Pcs/case")).toHaveValue(5);
    expect(within(dialog).getByLabelText("Case Cost ($)")).toHaveValue(41.25);
    await scan(dialog, "CASE-1", ["BOX"]); // same unit: counts up
    expect(within(dialog).getAllByLabelText("Pcs/case")).toHaveLength(1);
    await scan(dialog, "PC-1", ["UNIT"]); // other unit: a new line
    const packs = within(dialog).getAllByLabelText("Pcs/case");
    expect(packs).toHaveLength(2);
    expect(packs[1]).toHaveValue(null);
    submit(dialog);
    expect(mockCreateBill.mock.calls[0][0].items).toMatchObject([
      { qty: 2, unitCost: 41.25, packSize: 5 },
      { qty: 1, unitCost: 8.25 },
    ]);
  });

  it("inline create carries the new product's case size into the line", async () => {
    const dialog = await openDialog();
    fireEvent.focus(within(dialog).getByPlaceholderText(/Search product/));
    fireEvent.mouseDown(await screen.findByText(/Create "/)); // opens the create modal for this line
    fireEvent.click(await screen.findByText("finish inline create"));
    expect(within(dialog).getByLabelText("Pcs/case")).toHaveValue(12);
    expect(within(dialog).getByText("Qty (Box)")).toBeInTheDocument();
  });
});

describe("New supplier bill: only an exact scan adds a line (W-2561)", () => {
  const [COLA, , BAG] = PRODUCTS;
  const FAMILY = { id: "f1", name: "Acme Pop", unit: "piece", kind: "FAMILY", sku: "POP" };
  /** Scan a code the barcode lookup misses (unless `get` says otherwise); the search answers with `rows`. */
  async function scanFor(code: string, rows: unknown[], get?: () => Promise<unknown>) {
    mockGet.mockImplementation(
      get ??
        ((url: string) =>
          url.startsWith("/products/barcode/")
            ? Promise.reject({ response: { status: 404 } })
            : Promise.resolve({ data: { data: rows } })),
    );
    const dialog = await openDialog();
    const input = within(dialog).getByPlaceholderText(/Scan barcode/);
    fireEvent.change(input, { target: { value: code } });
    fireEvent.keyDown(input, { key: "Enter" });
    await answered();
    return dialog;
  }
  /** The products the bill would send; none when its only line is still empty. */
  const billed = (dialog: HTMLElement) => {
    submit(dialog);
    return (mockCreateBill.mock.calls[0]?.[0].items ?? []).map((i: any) => i.productId);
  };

  it("an unknown code with one similar product adds nothing until staff confirm it", async () => {
    const dialog = await scanFor("BAG", [{ ...BAG, sku: "BAG-1" }]);
    expect(billed(dialog)).toEqual([]);
    expect(screen.getByText("Item not found: BAG")).toBeInTheDocument();
    expect(within(dialog).getByText("Did you mean Acme Bag?")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Add" }));
    expect(within(dialog).getByPlaceholderText(/Search product/)).toHaveValue("Acme Bag");
    expect(within(dialog).queryByRole("group", { name: "Did you mean" })).toBeNull();
    expect(billed(dialog)).toEqual(["p1"]);
  });

  it("names two families' same-named variants apart, in the choice and on the line", async () => {
    const grape = (id: string, family: string) => ({
      ...BAG,
      id,
      name: "Grape",
      kind: "VARIANT",
      parentProductId: `f-${id}`,
      parent: { name: family },
    });
    const dialog = await scanFor("GRP", [grape("v1", "Acme Pop"), grape("v2", "Acme Soda")]);
    expect(within(dialog).getByRole("button", { name: "Add Acme Pop - Grape" })).toBeVisible();
    fireEvent.click(within(dialog).getByRole("button", { name: "Add Acme Soda - Grape" }));
    expect(within(dialog).getByPlaceholderText(/Search product/)).toHaveValue("Acme Soda - Grape");
    expect(billed(dialog)).toEqual(["v2"]);
  });

  it("Cancel puts the cursor back in the scan box for the next scan", async () => {
    const dialog = await scanFor("BAG", [BAG]);
    const cancel = within(within(dialog).getByRole("group", { name: "Did you mean" })).getByRole(
      "button",
      { name: "Cancel" },
    );
    cancel.focus();
    fireEvent.click(cancel);
    await waitFor(() => expect(within(dialog).getByPlaceholderText(/Scan barcode/)).toHaveFocus());
  });

  it.each([
    ["several similar products", "ACME", PRODUCTS, []],
    [
      "a multipack barcode on the second row",
      "M-6",
      [BAG, { ...COLA, barcodes: [{ code: "M-6" }] }],
      ["p5"],
    ],
    [
      "a variant SKU in another letter case",
      "pop-l",
      [FAMILY, { ...BAG, id: "v1", sku: "POP-L" }],
      ["v1"],
    ],
    ["a family's own code", "POP", [FAMILY], []],
  ])("%s", async (_name, code, rows, expected) => {
    expect(billed(await scanFor(code, rows))).toEqual(expected);
  });

  it.each([
    [
      "an archived product is named",
      () => Promise.resolve({ data: { ...BAG, isActive: false } }),
      /Acme Bag is archived/,
    ],
    [
      "a failed lookup asks for a retry",
      () => Promise.reject(new Error("offline")),
      /Scan lookup failed/,
    ],
  ])("%s, and adds nothing", async (_name, get, message) => {
    const dialog = await scanFor("B-1", [], get);
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(billed(dialog)).toEqual([]);
  });
});

/** W-3266: a scanner types the next code before the last one is answered. */
describe("New supplier bill: scanning fast (W-3266)", () => {
  const [COLA, , BAG] = PRODUCTS;
  const A = { ...COLA, scanMatch: { code: "CASE-1", levels: ["BOX"] } };
  const found: Record<string, unknown> = { "CASE-1": A, "BAG-1": BAG };
  let answers: Array<() => void> = [];
  const scanBox = (dialog: HTMLElement) =>
    within(dialog).getByPlaceholderText<HTMLInputElement>(/Scan barcode/);
  const enter = (box: HTMLInputElement, value: string) => {
    fireEvent.change(box, { target: { value } });
    fireEvent.keyDown(box, { key: "Enter" });
  };
  /** As a scanner does it: behind whatever the box still holds. */
  const fire = (dialog: HTMLElement, code: string) =>
    enter(scanBox(dialog), scanBox(dialog).value + code);
  /** Every lookup on its way answers, at the same moment. */
  const answerAll = async () => {
    answers.splice(0).forEach((answer) => answer());
    await answered();
  };
  const sent = (dialog: HTMLElement) => {
    submit(dialog);
    return mockCreateBill.mock.calls[0]?.[0].items.map(
      (i: { qty: number; productId: string }) => `${i.qty} ${i.productId}`,
    );
  };

  beforeEach(() => {
    answers = [];
    mockGet.mockImplementation((url: string) => {
      const code = /^\/products\/barcode\/(.+)$/.exec(url)?.[1];
      if (!code) return Promise.resolve({ data: { data: [] } });
      return new Promise((resolve, reject) =>
        answers.push(() =>
          found[code]
            ? resolve({ data: found[code] })
            : reject({ response: { status: code === "DOWN" ? 500 : 404 } }),
        ),
      );
    });
  });

  it("five scans of one item in a burst count five", async () => {
    const dialog = await openDialog();
    for (let n = 0; n < 5; n++) fire(dialog, "CASE-1");
    await answerAll();
    expect(sent(dialog)).toEqual(["5 p5"]);
    expect(mockCreateBill.mock.calls[0][0].items[0]).toMatchObject({
      unitCost: 41.25,
      packSize: 5,
    });
  });

  it("two items scanned one right after the other are two scans, not one glued code", async () => {
    const dialog = await openDialog();
    fire(dialog, "CASE-1");
    fire(dialog, "BAG-1");
    await answerAll();
    expect(sent(dialog)).toEqual(["1 p5", "1 p1"]);
  });

  it("two scans of a new item answered at the same moment are one line of two", async () => {
    const dialog = await openDialog();
    enter(scanBox(dialog), "CASE-1");
    enter(scanBox(dialog), "CASE-1");
    await answerAll();
    expect(sent(dialog)).toEqual(["2 p5"]);
  });

  it.each([
    ["is on the bill", "CASE-1"],
    ["is not known", "NO-SUCH"],
    ["could not be looked up", "DOWN"],
  ])("says Looking up… until the code %s", async (_name, code) => {
    const dialog = await openDialog();
    expect(within(dialog).queryByText("Looking up…")).toBeNull();
    fire(dialog, code);
    expect(within(dialog).getByText("Looking up…").closest("[aria-live=polite]")).toBeVisible();
    await answerAll();
    expect(within(dialog).queryByText("Looking up…")).toBeNull();
  });

  describe("as before", () => {
    it("an item answered behind the New product window of an empty line is not replaced", async () => {
      const dialog = await openDialog();
      fire(dialog, "CASE-1");
      await answerAll();
      fireEvent.click(within(dialog).getByRole("button", { name: "Add Item" }));
      fire(dialog, "BAG-1");
      fireEvent.focus(within(dialog).getAllByPlaceholderText(/Search product/)[1]);
      fireEvent.mouseDown(await screen.findByText(/Create "/));
      await screen.findByText("finish inline create");
      await answerAll();
      fireEvent.click(screen.getByText("finish inline create"));
      const [, cost] = within(dialog).getAllByLabelText("Case Cost ($)");
      fireEvent.change(cost, { target: { value: "15" } });
      expect(sent(dialog)).toEqual(["1 p5", "1 p12", "1 p1"]);
    });

    it.each([
      ["emptied", "", "1 p5"],
      ["typed as 0", "0", "1 p5"],
    ])("a count %s, then a scan", async (_name, count, bill) => {
      const dialog = await openDialog();
      fire(dialog, "CASE-1");
      await answerAll();
      fireEvent.change(within(dialog).getAllByRole("spinbutton")[0], { target: { value: count } });
      fire(dialog, "CASE-1");
      await answerAll();
      expect(sent(dialog)).toEqual([bill]);
    });

    it("a lookup that never answers adds nothing and holds Create for 6 seconds only", async () => {
      const dialog = await openDialog();
      fire(dialog, "CASE-1");
      await answerAll();
      fire(dialog, "BAG-1");
      await answered();
      jest.useFakeTimers();
      try {
        expect(sent(dialog)).toBeUndefined();
        await act(() => jest.advanceTimersByTimeAsync(6_000));
      } finally {
        jest.useRealTimers();
      }
      expect(mockCreateBill).toHaveBeenCalledTimes(1);
      expect(sent(dialog)).toEqual(["1 p5"]);
    });
  });
});

/** W-2347: cost typed first, then a case-sold product picked: no Pcs/case is filled, so 15 would book as pieces. */
describe("New supplier bill: case hint (W-2347)", () => {
  // Skewed average (already booked wrong once): it must not quiet the hint. 30 a case sells at 36, a piece at 1.20.
  const CASE30 = { id: "p5", unitsPerBox: 30, pricePerUnit: "36", averageCost: "30" };
  const hint = /This product comes 30 to a case/;

  /** Every line's product is read in one call: GET /products?ids=. */
  const serve = (...products: object[]) =>
    mockGet.mockImplementation((url: string) =>
      Promise.resolve({ data: url === "/products" ? { data: products } : {} }),
    );

  async function costThenPick(cost: string) {
    serve(CASE30);
    const dialog = await openDialog();
    fireEvent.change(within(dialog).getByLabelText("Unit Cost ($)"), { target: { value: cost } });
    await pick(dialog, "Acme Cola");
    fireEvent.change(within(dialog).getAllByRole("spinbutton")[0], { target: { value: "15" } });
    return dialog;
  }

  it("asks, one tap fills 30 and nothing else, clearing the box brings it back", async () => {
    const dialog = await costThenPick("30");
    const said = await within(dialog).findByRole("status");
    expect(said).toHaveTextContent(/^This product comes 30 to a case\.$/);
    expect(said.parentElement).toHaveTextContent("Did you mean 15 cases (450 pieces)?");
    const use = within(dialog).getByRole("button", { name: "Use cases of 30" });
    expect(use).toHaveAttribute("type", "button");
    fireEvent.click(use);
    const pack = within(dialog).getByLabelText("Pcs/case");
    expect(pack).toHaveValue(30);
    expect(pack).toHaveFocus();
    expect(within(dialog).getByText("Qty (Box)")).toBeInTheDocument();
    expect(within(dialog).getByLabelText("Case Cost ($)")).toHaveValue(30);
    expect(within(dialog).queryByText(hint)).not.toBeInTheDocument();
    expect(mockCreateBill).not.toHaveBeenCalled();

    fireEvent.change(pack, { target: { value: "" } });
    expect(within(dialog).getByText(hint)).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("button", { name: "Use cases of 30" }));
    submit(dialog);
    expect(mockCreateBill.mock.calls[0][0].items[0]).toMatchObject({
      qty: 15,
      unitCost: 30,
      packSize: 30,
    });
  });

  it("ignoring it saves the line as typed", async () => {
    const dialog = await costThenPick("30");
    await within(dialog).findByText(hint);
    submit(dialog);
    const item = mockCreateBill.mock.calls[0][0].items[0];
    expect(item).toMatchObject({ qty: 15, unitCost: 30 });
    expect(item.packSize).toBeUndefined();
  });

  it("stays quiet for a piece price (at or below what one piece sells for)", async () => {
    const dialog = await costThenPick("1.20");
    await waitFor(() => expect(mockGet).toHaveBeenCalledWith("/products", expect.anything()));
    await new Promise((r) => setTimeout(r, 20));
    expect(within(dialog).queryByText(hint)).not.toBeInTheDocument();
  });

  const tap = async (dialog: HTMLElement) => {
    fireEvent.click(await within(dialog).findByRole("button", { name: "Use cases of 30" }));
  };
  const sent = () => mockCreateBill.mock.calls[0][0].items[0];

  it("a tapped pack leaves with its product: a single-piece one is sent with no pack", async () => {
    const dialog = await costThenPick("30");
    await tap(dialog);
    await pick(dialog, "Acme Bag");
    submit(dialog);
    expect(sent()).toMatchObject({ productId: "p1", qty: 15, unitCost: 30 });
    expect(sent().packSize).toBeUndefined();
  });

  it("a 12-a-case product after the tap is judged fresh, as without the tap", async () => {
    const dialog = await costThenPick("30");
    await tap(dialog);
    serve(CASE30, { id: "p6", unitsPerBox: 12, pricePerUnit: "36" });
    await pick(dialog, "Acme Crate");
    expect(await within(dialog).findByText(/comes 12 to a case/)).toBeInTheDocument();
    submit(dialog);
    expect(sent()).toMatchObject({ productId: "p6", qty: 15, unitCost: 30 });
    expect(sent().packSize).toBeUndefined();
  });

  it("a typed pack stays when the product changes, as on master; a typed 1 is not asked", async () => {
    const dialog = await costThenPick("30");
    const pack = within(dialog).getByLabelText("Pcs/case");
    fireEvent.change(pack, { target: { value: "30" } });
    await pick(dialog, "Acme Bag");
    expect(pack).toHaveValue(30);
    await pick(dialog, "Acme Cola");
    await within(dialog).findByRole("button", { name: /^Create bill$/ });
    fireEvent.change(pack, { target: { value: "" } });
    await within(dialog).findByText(hint);
    fireEvent.change(pack, { target: { value: "1" } });
    expect(within(dialog).queryByText(hint)).not.toBeInTheDocument();
  });

  it("a piece price under one cent is not rounded away: 100 a box at 1.49, cost 0.012", async () => {
    mockCreateBill.mockClear();
    serve({ id: "p5", unitsPerBox: 100, pricePerUnit: "1.49" });
    const dialog = await openDialog();
    fireEvent.change(within(dialog).getByLabelText("Unit Cost ($)"), {
      target: { value: "0.012" },
    });
    await pick(dialog, "Acme Cola");
    await waitFor(() => expect(mockGet).toHaveBeenCalledWith("/products", expect.anything()));
    await new Promise((r) => setTimeout(r, 20));
    expect(within(dialog).queryByRole("button", { name: /Use cases of/ })).not.toBeInTheDocument();
  });

  it("after the tap the number is selected, so typing replaces it", async () => {
    const select = jest.spyOn(HTMLInputElement.prototype, "select");
    const dialog = await costThenPick("30");
    await tap(dialog);
    const pack = within(dialog).getByLabelText("Pcs/case") as HTMLInputElement;
    expect(select.mock.contexts).toContain(pack);
    expect(pack).toHaveValue(30);
    select.mockRestore();
  });

  it.each([
    ["31", "$465.00"],
    ["7.99", "$119.85"],
  ])("15 at %s: the tap sends and totals what typing 30 does, %s", async (cost, total) => {
    // 7.99 is above one piece's 0.20, so both are asked.
    const run = async (fill: (d: HTMLElement) => Promise<void> | void) => {
      mockCreateBill.mockClear();
      serve({ ...CASE30, pricePerUnit: "6" });
      const dialog = await openDialog();
      fireEvent.change(within(dialog).getByLabelText("Unit Cost ($)"), { target: { value: cost } });
      await pick(dialog, "Acme Cola");
      fireEvent.change(within(dialog).getAllByRole("spinbutton")[0], { target: { value: "15" } });
      await fill(dialog);
      expect(within(dialog).getByText(`Total: ${total}`)).toBeInTheDocument();
      submit(dialog);
      const { keys: _keys, ...payload } = mockCreateBill.mock.calls[0][0];
      cleanup();
      return payload;
    };
    const tapped = await run(tap);
    const typed = await run((d) => {
      fireEvent.change(within(d).getByLabelText("Pcs/case"), { target: { value: "30" } });
    });
    expect(tapped).toEqual(typed);
    expect(tapped.items[0]).toMatchObject({ qty: 15, unitCost: Number(cost), packSize: 30 });
  });
});
