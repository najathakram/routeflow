import * as React from "react";
import { act, cleanup, screen, within, fireEvent, waitFor } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import VendorBillsPage from "./page";

/** W-3053, W-3069: a New supplier bill line fills in what this supplier last charged for that case size. */
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/vendor-bills",
  useSearchParams: () => new URLSearchParams("tab=inventory"),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
const mockUser = { id: "u1", tenantSlug: "acme" };
jest.mock("@/lib/auth", () => ({
  ...jest.requireActual("@/lib/auth"),
  getStoredUser: () => mockUser,
}));
const mockPost = jest.fn();
const mockGet = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (...a: unknown[]) => mockGet(...a),
    post: (...a: unknown[]) => mockPost(...a),
  },
}));
jest.mock("@/components/ScanInvoiceModal", () => ({ ScanInvoiceModal: () => null }));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));
jest.mock("@/lib/api/vendor-bills", () => ({
  ...jest.requireActual("@/lib/api/vendor-bills"),
  useVendorBills: () => ({
    data: { data: [], meta: { total: 0, page: 1, limit: 20, totalPages: 1, needsMappingCount: 0 } },
    isLoading: false,
    isError: false,
  }),
  useBulkDeleteVendorBills: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/inventory", () => ({
  ...jest.requireActual("@/lib/api/inventory"),
  useSuppliers: () => ({
    data: [
      { id: "s1", name: "Acme Supply" },
      { id: "s2", name: "Acme Other" },
    ],
  }),
  usePurchaseOrders: () => ({ data: { data: [{ id: "po1", poNumber: "PO-1", status: "SENT" }] } }),
  usePurchaseOrder: () => ({ data: undefined }),
}));

const YEAR = new Date().getFullYear();
const COLA = {
  id: "p12",
  name: "Acme Cola",
  unit: "piece",
  averageCost: "0.8333",
  unitsPerBox: 12,
  pricePerUnit: "15",
};
type Price = { productId: string; packSize: number | null; unitCost: number; billedOn: string };
const last = (unitCost: number, packSize: number | null = 12): Price => ({
  productId: "p12",
  packSize,
  unitCost,
  billedOn: `${YEAR}-12-03T00:00:00.000Z`,
});

let product: Record<string, unknown>;
let prices: Record<string, () => Promise<{ data: Price[] }>>;
const giving =
  (...p: Price[]) =>
  () =>
    Promise.resolve({ data: p });
const saves = () => mockPost.mock.calls.filter((c) => c[0] === "/vendor-bills");
const keys = () => saves().map((c) => c[2]?.headers?.["Idempotency-Key"]);
const cost = () => saves()[0][1].items[0].unitCost;
/** Lookup, product and price are read one after the other, and each act draws once. */
const settled = async () => {
  for (let n = 0; n < 6; n++) await act(() => new Promise<void>((done) => setTimeout(done, 5)));
};

beforeEach(() => {
  jest.clearAllMocks();
  localStorage.clear();
  product = COLA;
  prices = { s1: giving(last(10)) };
  mockGet.mockImplementation((url: string, o?: { params?: Record<string, string> }) => {
    if (url.startsWith("/products/barcode/")) return Promise.resolve({ data: product });
    if (url === "/products") return Promise.resolve({ data: { data: [product] } });
    if (url === "/vendor-bills/last-prices") return (prices[o!.params!.supplierId] ?? giving())();
    return Promise.resolve({ data: {} });
  });
  mockPost.mockResolvedValue({ data: { id: "b1", status: "DRAFT" } });
});

const field = (dialog: HTMLElement, label: string) => within(dialog).getByLabelText(label);
const set = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });
const pickSupplier = async (dialog: HTMLElement, id: string) => {
  set(within(dialog).getByLabelText("Supplier"), id);
  await settled();
};
async function opened() {
  renderWithProviders(<VendorBillsPage />);
  fireEvent.click((await screen.findAllByRole("button", { name: "New bill" }))[0]);
  return screen.findByRole("dialog", { name: /New supplier bill/ });
}
async function scanned(supplier = "s1") {
  const dialog = await opened();
  if (supplier) await pickSupplier(dialog, supplier);
  const [date, due] = Array.from(dialog.querySelectorAll('input[type="date"]')) as HTMLElement[];
  set(date, "2026-12-27");
  set(due, "2026-12-30");
  const box = within(dialog).getByPlaceholderText(/Scan barcode/);
  set(box, "C-1");
  fireEvent.keyDown(box, { key: "Enter" });
  await settled();
  return dialog;
}
async function create(dialog: HTMLElement) {
  fireEvent.click(within(dialog).getByRole("button", { name: "Create bill" }));
  await settled();
}

describe("the price a scanned line fills in", () => {
  it("13 cases, last bill 10.00: sends 10, says which bill, and the note reads with the field", async () => {
    const dialog = await scanned();
    set(within(dialog).getAllByRole("spinbutton")[0], "13");
    const note = within(dialog).getByText("Last bill, Dec 3");
    expect(field(dialog, "Case Cost ($)")).toHaveAttribute("aria-describedby", note.id);
    expect(within(dialog).getByText("Total: $130.00")).toBeInTheDocument();
    await create(dialog);
    expect(saves()[0][1].items[0]).toEqual({
      description: "Acme Cola",
      productId: "p12",
      qty: 13,
      unitCost: 10,
      packSize: 12,
    });
    expect(saves()[0][1]).not.toHaveProperty("whenSameLines");
  });

  it("last bill in 12s, product now 24: product cost x 24", async () => {
    product = { ...COLA, unitsPerBox: 24, pricePerUnit: "30" };
    const dialog = await scanned();
    expect(within(dialog).getByText("Product cost")).toBeInTheDocument();
    await create(dialog);
    expect(cost()).toBe(19.9992);
  });

  it("order picked after the scan, last bill 10.50: sends 9.9996, also when the pack was typed", async () => {
    prices.s1 = giving(last(10.5));
    const dialog = await scanned();
    expect(field(dialog, "Case Cost ($)")).toHaveValue(10.5);
    set(field(dialog, "Pcs/case"), "24");
    expect(within(dialog).queryByText(/Last bill/)).toBeNull();
    set(within(dialog).getByDisplayValue("No linked PO"), "po1");
    await settled();
    await create(dialog);
    expect(cost()).toBe(9.9996);
  });

  it("pack 6 typed on a scanned line, then another product by hand: its cost for 6", async () => {
    const BAG = { id: "p1", name: "Acme Bag", unit: "piece", averageCost: "2.5", unitsPerBox: 1 };
    const dialog = await scanned();
    set(field(dialog, "Pcs/case"), "6");
    expect(field(dialog, "Case Cost ($)")).toHaveValue(10);
    product = BAG;
    const box = within(dialog).getByPlaceholderText(/Search product/);
    set(box, "Acme Bag");
    fireEvent.mouseDown(await screen.findByRole("option", { name: /Acme Bag/ }));
    await create(dialog);
    expect(saves()[0][1].items[0]).toMatchObject({ productId: "p1", packSize: 6, unitCost: 15 });
  });

  it.each([
    ["sold singly at 2.50", { averageCost: "2.5", unitsPerBox: 1 }, 2.5],
    ["0.50 a piece, cases of 24", { averageCost: "0.5", unitsPerBox: 24 }, 0.5],
  ])("cases of 12 tapped back, then a product %s: its piece cost", async (_name, bag, unitCost) => {
    const dialog = await scanned();
    set(field(dialog, "Pcs/case"), "");
    fireEvent.click(within(dialog).getByRole("button", { name: /Use cases of 12/ }));
    expect(field(dialog, "Pcs/case")).toHaveValue(12);
    product = { id: "p1", name: "Acme Bag", unit: "piece", pricePerUnit: "20", ...bag };
    set(within(dialog).getByPlaceholderText(/Search product/), "Acme Bag");
    fireEvent.mouseDown(await screen.findByRole("option", { name: /Acme Bag/ }));
    set(within(dialog).getAllByRole("spinbutton")[0], "5");
    await create(dialog);
    const line = saves()[0][1].items[0];
    expect([line.productId, line.qty, line.packSize, line.unitCost]).toEqual([
      "p1",
      5,
      undefined,
      unitCost,
    ]);
  });

  it("no product cost and no last price in the answers: the cost stays blank", async () => {
    product = { ...COLA, averageCost: null, standardCost: null };
    prices.s1 = giving();
    const dialog = await scanned();
    expect(field(dialog, "Case Cost ($)")).toHaveValue(null);
    set(field(dialog, "Pcs/case"), "6");
    expect(field(dialog, "Case Cost ($)")).toHaveValue(null);
    expect(within(dialog).queryByText(/Last bill|Product cost/)).toBeNull();
  });

  it("supplier changed: the first supplier's price is gone, the second's comes in", async () => {
    const dialog = await scanned("");
    expect(field(dialog, "Case Cost ($)")).toHaveValue(9.9996);
    await pickSupplier(dialog, "s1");
    expect(field(dialog, "Case Cost ($)")).toHaveValue(10);
    await pickSupplier(dialog, "s2");
    expect(field(dialog, "Case Cost ($)")).toHaveValue(9.9996);
    prices.s1 = giving(last(11));
    await pickSupplier(dialog, "s1");
    expect(field(dialog, "Case Cost ($)")).toHaveValue(11);
  });

  it.each([
    ["fails", () => Promise.reject(new Error("offline"))],
    ["is slow", () => new Promise<never>(() => {})],
  ])("a read that %s: sends 9.9996 and says nothing", async (_name, read) => {
    prices.s1 = read;
    const dialog = await scanned();
    await create(dialog);
    expect(cost()).toBe(9.9996);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("last price above 2x the box price: blank where master is blank", async () => {
    product = { ...COLA, averageCost: "10" };
    prices.s1 = giving(last(40));
    const dialog = await scanned();
    expect(field(dialog, "Case Cost ($)")).toHaveValue(null);
    expect(within(dialog).getByText("Type the cost per case from the bill.")).toBeInTheDocument();
  });

  it("a typed price is never touched, and its note goes", async () => {
    const dialog = await scanned();
    set(field(dialog, "Case Cost ($)"), "12.5");
    await pickSupplier(dialog, "s2");
    expect(within(dialog).queryByText(/Last bill|Product cost/)).toBeNull();
    await create(dialog);
    expect(cost()).toBe(12.5);
  });
});

describe("a last price that arrives after Create was pressed", () => {
  const answer = (status: number) =>
    Object.assign(new Error("x"), { response: { status, data: { message: "m" } } });
  it.each([
    ["was lost", new Error("timeout")],
    ["was a refusal", answer(400)],
    ["was a failure", answer(500)],
  ])("the answer %s: the line stays as it was sent", async (_name, error) => {
    let arrive = () => {};
    prices.s1 = () => new Promise((done) => (arrive = () => done({ data: [last(10)] })));
    const dialog = await scanned();
    mockPost.mockImplementationOnce(() => Promise.reject(error));
    await create(dialog);
    arrive();
    await settled();
    expect(field(dialog, "Case Cost ($)")).toHaveValue(9.9996);
    prices.s2 = giving(last(12));
    await pickSupplier(dialog, "s2");
    expect(field(dialog, "Case Cost ($)")).toHaveValue(12);
    await pickSupplier(dialog, "s1");
    expect(field(dialog, "Case Cost ($)")).toHaveValue(9.9996);
    await create(dialog);
    expect(saves()).toHaveLength(2);
    expect(saves()[1]).toEqual(saves()[0]);
  });

  it("a purchase order refusal on the first press stays on screen", async () => {
    prices.s1 = giving(last(10));
    const dialog = await scanned();
    const data = { code: "BILL_EXCEEDS_PO", poNumber: "PO-1", violations: [] };
    mockPost.mockImplementationOnce(() =>
      Promise.reject(Object.assign(new Error("x"), { response: { status: 400, data } })),
    );
    await create(dialog);
    expect(within(dialog).getByText(/more than PO-1 authorised/)).toBeInTheDocument();
    expect(field(dialog, "Case Cost ($)")).toHaveValue(10);
  });

  it("another product picked on that line takes its own last price", async () => {
    let arrive = () => {};
    prices.s1 = () => new Promise((done) => (arrive = () => done({ data: [last(10)] })));
    const dialog = await scanned();
    mockPost.mockImplementationOnce(() => Promise.reject(answer(400)));
    await create(dialog);
    arrive();
    prices.s1 = giving({ ...last(7), productId: "p13" });
    product = { ...COLA, id: "p13", name: "Acme Lime" };
    set(within(dialog).getByPlaceholderText(/Search product/), "Acme Lime");
    fireEvent.mouseDown(await screen.findByRole("option", { name: /Acme Lime/ }));
    await settled();
    expect(field(dialog, "Case Cost ($)")).toHaveValue(7);
  });
});

/** W-2995 keeps a closed bill; its price is the one it was closed with. */
describe("a kept bill opened again", () => {
  it.each([
    ["the supplier's last price moved", "12", giving(last(11)), 12],
    ["Pcs/case was typed", "24", giving(last(10)), 9.9996],
    ["the read fails", "12", () => Promise.reject(new Error("offline")), 12],
  ])("%s: still 10.00, until the supplier changes", async (_name, pack, read, other) => {
    let dialog = await scanned();
    if (pack !== "12") set(field(dialog, "Pcs/case"), pack);
    expect(field(dialog, "Case Cost ($)")).toHaveValue(10);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await settled();
    cleanup();
    prices = { s1: read, s2: giving(last(12)) };
    dialog = await opened();
    await settled();
    expect(within(dialog).getByLabelText("Supplier")).toHaveValue("s1");
    expect(field(dialog, "Case Cost ($)")).toHaveValue(10);
    await pickSupplier(dialog, "s2");
    expect(field(dialog, "Case Cost ($)")).toHaveValue(other);
  });
});

/** The server's "same lines" answer (section 3 of the decision). */
describe("same lines answer", () => {
  const refuse = (matchedBy: string, billDate = "2026-11-27T00:00:00.000Z") =>
    Promise.reject(
      Object.assign(new Error("x"), {
        response: {
          status: 409,
          data: {
            code: "DUPLICATE_VENDOR_BILL",
            message: "m",
            duplicate: {
              billId: "b9",
              billNumber: "BILL-0012",
              billDate,
              receivedDate: null,
              totalOwed: 10,
              resumable: false,
              matchedBy,
            },
          },
        },
      }),
    );
  const NOTE = new RegExp(
    `BILL-0012 of Nov 27.* has the same lines. If it is the same paper, delete this one.`,
  );
  const asked = (dialog: HTMLElement) => within(dialog).queryByTestId("duplicate-banner");

  it("other date: sent again with allowDuplicate under its own key, and said after", async () => {
    mockPost.mockImplementationOnce(() => refuse("lines"));
    const dialog = await scanned();
    await create(dialog);
    expect(saves()).toHaveLength(2);
    expect(saves()[0][1]).not.toHaveProperty("allowDuplicate");
    expect(saves()[1][1]).toEqual({ ...saves()[0][1], allowDuplicate: true });
    expect(new Set(keys()).size).toBe(2);
    expect(dialog).not.toBeInTheDocument();
    expect(screen.getAllByText(NOTE)[0]).toBeInTheDocument();
  });

  it("same date, no number: asks once, Create anyway saves it", async () => {
    mockPost.mockImplementationOnce(() => refuse("lines", "2026-12-27T00:00:00.000Z"));
    const dialog = await scanned();
    await create(dialog);
    expect(saves()).toHaveLength(1);
    expect(asked(dialog)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Create anyway" }));
    await settled();
    expect(saves()[1][1]).toMatchObject({ allowDuplicate: true });
    expect(dialog).not.toBeInTheDocument();
  });

  it("same date with a number: sent again", async () => {
    const dialog = await scanned();
    set(within(dialog).getByLabelText(/Supplier's invoice no\./), "INV-7");
    mockPost.mockImplementationOnce(() => refuse("lines", "2026-12-27T00:00:00.000Z"));
    await create(dialog);
    expect(saves()).toHaveLength(2);
  });

  it.each([
    ["price typed", (d: HTMLElement) => set(field(d, "Case Cost ($)"), "10"), 10, "lines"],
    ["fill equal to master's", () => {}, 9.9996, "lines"],
    ["a number match", () => {}, 10, "number"],
  ])("%s: asks", async (_name, act1, price, matchedBy) => {
    prices.s1 = giving(last(price));
    mockPost.mockImplementationOnce(() => refuse(matchedBy));
    const dialog = await scanned();
    act1(dialog);
    await create(dialog);
    expect(saves()).toHaveLength(1);
    expect(asked(dialog)).toBeInTheDocument();
  });

  it("a lost answer on the second send keeps its key, also after its own 409: one bill", async () => {
    const lost = () => Promise.reject(new Error("timeout"));
    const taken = () =>
      Promise.reject(
        Object.assign(new Error("x"), {
          response: { status: 409, data: { code: "VENDOR_BILL_KEY_CONFLICT", savedBillId: "b7" } },
        }),
      );
    const answers = [
      () => refuse("lines"),
      lost,
      () => refuse("lines"),
      lost,
      () => refuse("lines"),
      taken,
      () => refuse("lines"),
      taken,
    ];
    mockPost.mockImplementation(
      () => answers.shift()?.() ?? Promise.resolve({ data: { id: "b1" } }),
    );
    const dialog = await scanned();
    for (let n = 0; n < 4; n++) await create(dialog);
    const [first, second, , again, , conflicted, , fresh] = keys();
    expect(second).not.toBe(first);
    expect([again, conflicted]).toEqual([second, second]);
    expect(fresh).toBe(second);
    expect(field(dialog, "Case Cost ($)")).toHaveValue(10);
    expect(dialog).toBeInTheDocument();
  });
});
