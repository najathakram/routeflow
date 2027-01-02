import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { roundMoney } from "@routeflow/pricing";
import { renderWithProviders, screen } from "@/test-utils/render";
import VendorBillDetailPage from "./page";

/**
 * W-3053 on Edit bill: a line added now starts at this supplier's last case price, as on New bill. A line already on
 * the bill keeps its stored cost to the last decimal. The stub stores each save, so a second save starts from it.
 */
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "bill-1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
}));
const mockGet = jest.fn();
const mockPatch = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (...a: unknown[]) => mockGet(...a),
    post: jest.fn(),
    patch: (...a: unknown[]) => mockPatch(...a),
    delete: jest.fn(),
  },
}));

const YEAR = new Date().getFullYear();
const COLA = {
  id: "p12",
  name: "Acme Cola",
  unit: "piece",
  isActive: true,
  averageCost: "0.8333",
  unitsPerBox: 12,
  pricePerUnit: "15",
};
const LEMON = { ...COLA, id: "pL", name: "Acme Lemon" };
const last = (unitCost: number, packSize: number | null = 12) => ({
  productId: "p12",
  packSize,
  unitCost,
  billedOn: `${YEAR}-12-03`,
});
const OLD = {
  id: "i1",
  productId: "p12",
  description: "Acme Cola",
  qty: "13",
  unitCost: "9.9996",
  packSize: 12,
};
const PO = { purchaseOrder: { id: "po1", poNumber: "PO-1" } };

let bill: any;
let cola: object;
let prices: () => Promise<unknown>;
let lose = 0;
/** Lines are stored as the API does: new ids, costs to 4 places. */
const stored = (items: any[]) =>
  items.map(({ id: _old, ...l }, n) => ({
    ...l,
    id: `s${mockPatch.mock.calls.length}-${n}`,
    qty: String(l.qty),
    unitCost: String(Number(l.unitCost.toFixed(4))),
  }));
beforeEach(() => {
  lose = 0;
  cola = COLA;
  prices = () => Promise.resolve({ data: [last(10)] });
  bill = {
    id: "bill-1",
    billNumber: "BILL-0031",
    supplierId: "s1",
    supplier: { id: "s1", name: "Acme Supply" },
    status: "DRAFT",
    billDate: `${YEAR}-12-20`,
    dueDate: `${YEAR}-12-31`,
    totalOwed: 0,
    totalPaid: 0,
    items: [],
    payments: [],
    createdAt: `${YEAR}-12-20T10:00:00.000Z`,
    updatedAt: `${YEAR}-12-20T10:00:00.000Z`,
  };
  mockGet.mockReset().mockImplementation((url: string, o?: { params?: Record<string, string> }) => {
    if (url === "/vendor-bills/bill-1") return Promise.resolve({ data: bill });
    if (url === "/vendor-bills/last-prices")
      return o!.params!.supplierId === "s1" ? prices() : Promise.resolve({ data: [] });
    if (url === "/products/barcode/C-1") return Promise.resolve({ data: cola });
    if (url === "/products") return Promise.resolve({ data: { data: [cola, LEMON] } });
    if (url.includes("suppliers"))
      return Promise.resolve({
        data: [
          { id: "s1", name: "Acme Supply" },
          { id: "s2", name: "Acme Other" },
        ],
      });
    return Promise.resolve({ data: [] });
  });
  mockPatch.mockReset().mockImplementation((_url: string, body: any) => {
    bill = { ...bill, supplierId: body.supplierId, items: stored(body.items ?? []) };
    return lose-- > 0 ? Promise.reject(new Error("timeout")) : Promise.resolve({ data: bill });
  });
});

const settled = async () => {
  for (let n = 0; n < 4; n++) await act(() => new Promise<void>((r) => setTimeout(r, 2)));
};
const open = () => renderWithProviders(<VendorBillDetailPage />);
const press = async (name: string | RegExp) => {
  fireEvent.click(await screen.findByRole("button", { name }));
  await settled();
};
const edit = () => press(/^edit$/i);
const line = (i: number) => document.querySelector(`[data-line="${i}"]`) as HTMLElement;
/** The line's number boxes: 0 Qty, 1 Pcs/case, 2 Cost. */
const box = (i: number, n: number) =>
  within(line(i)).getAllByRole("spinbutton")[n] as HTMLInputElement;
const cost = (i: number) => box(i, 2).value;
const set = (el: Element, value: string) => fireEvent.change(el, { target: { value } });
const note = (i: number) => within(line(i)).queryByText(/^Last bill(ed|,) Dec 3$/);
const total = () => screen.getByText("Total:", { exact: false, selector: "span.font-bold" });
async function pick(i: number, name: string) {
  const input = line(i).querySelector("input") as HTMLInputElement;
  fireEvent.focus(input);
  set(input, name);
  fireEvent.mouseDown(await screen.findByRole("option", { name: new RegExp(name) }));
  await settled();
}
/** Thirteen of the Cola on a new line `i`. */
async function add(i = 0) {
  await press(/add item/i);
  await pick(i, "Acme Cola");
  set(box(i, 0), "13");
  await settled();
}
/** What Save sends, line by line: qty, cost, pieces per case. */
async function save() {
  const before = mockPatch.mock.calls.length;
  await press(/save changes/i);
  await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(before + 1));
  await settled();
  const { items } = mockPatch.mock.calls[before][1];
  expect(JSON.stringify(items)).not.toContain("fillCost");
  return items.map((l: any) => [l.qty, l.unitCost, l.packSize]);
}

describe("a line added on Edit bill", () => {
  it("13 cases at the last price: 130.00, and two plain saves after it change nothing", async () => {
    open();
    await edit();
    await add();
    expect(cost(0)).toBe("10.00");
    expect(box(0, 2)).toHaveAccessibleDescription(/^Last bill(ed|,) Dec 3$/);
    expect(total()).toHaveTextContent("$130.00");
    expect(await save()).toEqual([[13, 10, 12]]);
    for (const _again of [1, 2]) {
      await edit();
      expect(note(0)).toBeNull();
      expect(await save()).toEqual([[13, 10, 12]]);
    }
  });

  it("beside an old line of the same product: that one keeps 9.9996", async () => {
    bill.items = [OLD];
    open();
    await edit();
    await add(1);
    expect([cost(0), cost(1)]).toEqual(["9.9996", "10.00"]);
    expect([note(0), note(1)]).toEqual([null, expect.anything()]);
    expect(total()).toHaveTextContent("$259.99");
    for (const _again of [1, 2, 3]) {
      expect(await save()).toEqual([
        [13, 9.9996, 12],
        [13, 10, 12],
      ]);
      await edit();
    }
  });

  it("scanned in the scan box: the same price", async () => {
    open();
    await edit();
    const scan = screen.getByPlaceholderText(/Scan barcode/);
    set(scan, "C-1");
    fireEvent.keyDown(scan, { key: "Enter" });
    await settled();
    expect(cost(0)).toBe("10.00");
    expect(await save()).toEqual([[1, 10, 12]]);
  });

  it("cleared: blank, Save asks; typed: the typed cost, and another supplier leaves it", async () => {
    open();
    await edit();
    await add();
    set(box(0, 2), "");
    await settled();
    expect([cost(0), note(0)]).toEqual(["", null]);
    await press(/save changes/i);
    expect(screen.getByText("Cost is required.")).toBeInTheDocument();
    expect(mockPatch).not.toHaveBeenCalled();
    set(box(0, 2), "11");
    set(screen.getByDisplayValue("Acme Supply"), "s2");
    await settled();
    expect(await save()).toEqual([[13, 11, 12]]);
  });

  it("another supplier without bills, then back", async () => {
    open();
    await edit();
    await add();
    set(screen.getByDisplayValue("Acme Supply"), "s2");
    await settled();
    expect([cost(0), note(0)]).toEqual(["9.9996", null]);
    set(screen.getByDisplayValue("Acme Other"), "s1");
    await settled();
    expect(await save()).toEqual([[13, 10, 12]]);
  });

  it("on an order's bill no fill; the order taken off, the next line fills", async () => {
    bill = { ...bill, ...PO };
    open();
    await edit();
    await add();
    expect([cost(0), note(0)]).toEqual(["9.9996", null]);
    expect(await save()).toEqual([[13, 9.9996, 12]]);
    bill = { ...bill, purchaseOrder: null };
    await edit();
    await save();
    await edit();
    await add(1);
    expect([cost(0), cost(1)]).toEqual(["9.9996", "10.00"]);
  });

  it("answer lost, pressed again: the same body", async () => {
    lose = 1;
    open();
    await edit();
    await add();
    expect(await save()).toEqual([[13, 10, 12]]);
    prices = () => Promise.resolve({ data: [last(12)] });
    expect(await save()).toEqual([[13, 10, 12]]);
    expect(mockPatch.mock.calls[1]).toEqual(mockPatch.mock.calls[0]);
  });

  it("left with Cancel: nothing of it is there on the next Edit", async () => {
    open();
    await edit();
    await add();
    await press(/^cancel$/i);
    await edit();
    expect(line(0)).toBeNull();
    await add();
    expect(cost(0)).toBe("10.00");
  });

  it("tapped to pieces and back: a piece has no last price, a case has", async () => {
    open();
    await edit();
    await add();
    await press(/^13 pieces/);
    expect([cost(0), note(0)]).toEqual(["0.8333", null]);
    await press(/^13 cases/);
    expect(cost(0)).toBe("10.00");
  });

  // Only the rounding of the piece cost is taken out: a last price that really differs stays as on live.
  it.each([
    ["24 typed, a 24 billed at 10.00", "24", last(10, 24), 10, "$130.00", true],
    ["24 typed, a 24 billed at 19.00", "24", last(19, 24), 9.9996, "$129.99", false],
    ["24 typed, only a 12 billed", "24", last(10), 9.9996, "$129.99", false],
    ["a 12 billed at 12.00", "12", last(12), 9.9996, "$129.99", false],
  ])("case sizes: %s", async (_label, pack, price, unitCost, sum, noted) => {
    prices = () => Promise.resolve({ data: [price] });
    open();
    await edit();
    await add();
    set(box(0, 1), pack);
    await settled();
    expect(!!note(0)).toBe(noted);
    expect(total()).toHaveTextContent(sum);
    expect(await save()).toEqual([[13, unitCost, Number(pack)]]);
  });

  it.each([
    ["0.85: a real difference", 0.85, false],
    ["0.8333: the same figure", 0.8333, true],
  ])("by the piece, last billed at %s", async (_label, price, noted) => {
    prices = () => Promise.resolve({ data: [last(10), last(price, 1)] });
    open();
    await edit();
    await add();
    await press(/^13 pieces/);
    expect([cost(0), !!note(0)]).toEqual(["0.8333", noted]);
    expect(total()).toHaveTextContent("$10.83");
    expect(await save()).toEqual([[13, 0.8333, 1]]);
  });

  it("a product without a cost stays blank, as on live: Save asks for the cost", async () => {
    cola = { ...COLA, averageCost: null };
    open();
    await edit();
    await add();
    expect([cost(0), note(0)]).toEqual(["", null]);
    await press(/save changes/i);
    expect(screen.getByText("Cost is required.")).toBeInTheDocument();
    expect(mockPatch).not.toHaveBeenCalled();
  });

  it.each([
    ["no right to see costs", () => Promise.resolve({ data: [] })],
    ["an old server (404)", () => Promise.reject({ response: { status: 404 } })],
    ["a read that never answers", () => new Promise(() => {})],
    ["40.00 on a 15.00 box", () => Promise.resolve({ data: [last(40)] })],
  ])("as on live, without a note: %s", async (_label, read) => {
    prices = read;
    open();
    await edit();
    await add();
    expect(note(0)).toBeNull();
    expect(await save()).toEqual([[13, 9.9996, 12]]);
  });
});

describe("a line already on the bill", () => {
  it("two plain saves keep 9.9996 and the total", async () => {
    bill.items = [OLD];
    open();
    for (const _again of [1, 2]) {
      await edit();
      expect([cost(0), note(0)]).toEqual(["9.9996", null]);
      expect(total()).toHaveTextContent("$129.99");
      expect(await save()).toEqual([[13, 9.9996, 12]]);
      expect(roundMoney(Number(bill.items[0].qty) * Number(bill.items[0].unitCost))).toBe(129.99);
    }
  });

  it("picked again, or given another product: its cost stays", async () => {
    prices = () => Promise.resolve({ data: [last(10), { ...last(10), productId: "pL" }] });
    bill.items = [OLD];
    open();
    await edit();
    await pick(0, "Acme Cola");
    expect(cost(0)).toBe("9.9996");
    await pick(0, "Acme Lemon");
    expect([cost(0), note(0)]).toEqual(["9.9996", null]);
    expect(await save()).toEqual([[13, 9.9996, 12]]);
  });
});

it("a received bill: Edit has no lines, and no price is read", async () => {
  bill = {
    ...bill,
    status: "RECEIVED",
    receivedDate: bill.createdAt,
    items: [{ ...OLD, qtyReceived: 13 }],
  };
  open();
  await edit();
  expect(line(0)).toBeNull();
  expect(screen.queryByRole("button", { name: /add item/i })).toBeNull();
  expect(mockGet.mock.calls.map(([url]) => url)).not.toContain("/vendor-bills/last-prices");
});
