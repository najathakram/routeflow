import { act, fireEvent, waitFor } from "@testing-library/react";
import { renderWithProviders, screen } from "@/test-utils/render";
import VendorBillDetailPage from "./page";

/** W-3265: a code scanned into a line of a saved bill lands on that line with its own case size and cost. */
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "bill-1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
}));

const bill = {
  id: "bill-1",
  billNumber: "BILL-000001",
  supplierId: "sup-1",
  supplier: { id: "sup-1", name: "Acme Supply" },
  status: "DRAFT",
  billDate: "2026-12-01",
  dueDate: "2026-12-31",
  totalOwed: 40,
  totalPaid: 0,
  items: [{ id: "i1", description: "Acme Cola", qty: 1, unitCost: 40, productId: "p1" }],
  payments: [],
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
};
const OTHER = { id: "p-other", name: "Acme Apple", isActive: true };
const SCANNED = {
  id: "p-scan",
  name: "Acme Crate",
  isActive: true,
  unitsPerBox: 24,
  averageCost: "0.50",
  pricePerUnit: "20",
};

const MINTS = { ...SCANNED, id: "p-mints", name: "Acme Mints 100s", unitsPerBox: 6 };
const TAPE = { ...SCANNED, id: "p-tape", name: "Acme Tape", sku: "100" };

const mockPatch = jest.fn();
let listRows: unknown[];
let delay = 0;
const later = (data: unknown) =>
  new Promise<{ data: unknown }>((r) => setTimeout(() => r({ data }), delay));
const notFound = () =>
  new Promise<never>((_r, no) => setTimeout(() => no({ response: { status: 404 } }), delay));
const mockGet = jest.fn((url: string, opts?: { params?: Record<string, string> }) => {
  if (url === "/vendor-bills/bill-1") return Promise.resolve({ data: bill });
  if (url === "/products/barcode/012345678905") return later(SCANNED);
  if (url === "/products/barcode/100") return later(TAPE);
  if (url.startsWith("/products/barcode/")) return notFound();
  if (url === "/products" && opts?.params?.scanCode) return later({ data: [] });
  if (url === "/products") return later({ data: listRows });
  return Promise.resolve({ data: [] });
});
beforeEach(() => {
  mockPatch.mockReset().mockResolvedValue({ data: bill });
  listRows = [OTHER];
  delay = 0;
});
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string, o?: { params?: Record<string, string> }) => mockGet(url, o),
    post: jest.fn(),
    patch: (...a: unknown[]) => mockPatch(...a),
    put: (...a: unknown[]) => mockPatch(...a),
    delete: jest.fn(),
  },
}));

it("scan + Enter on an added line saves the scanned product with its case size and cost", async () => {
  renderWithProviders(<VendorBillDetailPage />);
  fireEvent.click(await screen.findByRole("button", { name: /^edit$/i }));
  fireEvent.click(screen.getByRole("button", { name: /add item/i }));
  const input = screen.getAllByPlaceholderText(/Search products/)[0] as HTMLInputElement;
  fireEvent.focus(input);
  await screen.findByRole("option", { name: /Acme Apple/ });
  fireEvent.change(input, { target: { value: "012345678905" } });
  await act(async () => {
    fireEvent.keyDown(input, { key: "Enter" });
  });
  await waitFor(() => expect(input.value).toBe("Acme Crate"));
  fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
  await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1));
  expect(mockPatch.mock.calls[0][1].items[1]).toMatchObject({
    productId: "p-scan",
    packSize: 24,
    unitCost: 12,
  });
});

const wait = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
async function editing() {
  renderWithProviders(<VendorBillDetailPage />);
  fireEvent.click(await screen.findByRole("button", { name: /^edit$/i }));
}
async function newLine() {
  await editing();
  fireEvent.click(screen.getByRole("button", { name: /add item/i }));
  return screen.getAllByPlaceholderText(/Search products/)[0] as HTMLInputElement;
}
const enter = (input: HTMLInputElement, value: string) => {
  fireEvent.change(input, { target: { value } });
  fireEvent.keyDown(input, { key: "Enter" });
};
/** Qty 5 on the added line (the second one), and cost 15 when asked. */
function type(cost?: string) {
  const boxes = screen.getAllByRole("spinbutton"); // qty, pack, cost per line
  fireEvent.change(boxes[3], { target: { value: "5" } });
  if (cost) fireEvent.change(boxes[5], { target: { value: cost } });
}
async function save() {
  fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
  await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1));
  return mockPatch.mock.calls[0][1].items;
}

it("Save 100 ms after Enter keeps the product picked by name, not the old line's", async () => {
  delay = 150;
  listRows = [{ ...SCANNED, id: "p-crate" }];
  await editing();
  const input = screen.getByDisplayValue("Acme Cola") as HTMLInputElement;
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: "crat" } });
  await screen.findByRole("option", { name: /Acme Crate/ }, { timeout: 2000 });
  enter(input, "crate");
  await wait(100);
  expect((await save())[0]).toMatchObject({ productId: "p-crate" });
});

it("a cost typed during the lookup keeps the case size of the name pick", async () => {
  delay = 300;
  listRows = [{ ...SCANNED, id: "p-crate" }];
  const input = await newLine();
  fireEvent.focus(input);
  await screen.findByRole("option", { name: /Acme Crate/ }, { timeout: 2000 });
  enter(input, "crate");
  type("15");
  await wait(800);
  expect((await save())[1]).toMatchObject({
    productId: "p-crate",
    qty: 5,
    unitCost: 15,
    packSize: 24,
  });
});

it.each([
  ["the cost untouched", undefined, 12],
  ["a typed cost", "15", 15],
])(
  "100 takes the mints by name, then the product with code 100 takes the line: %s",
  async (_label, cost, saved) => {
    delay = 150;
    listRows = [MINTS];
    const input = await newLine();
    fireEvent.focus(input);
    await screen.findByRole("option", { name: /Mints/ }, { timeout: 2000 });
    enter(input, "100");
    expect(input.value).toBe("Acme Mints 100s");
    type(cost);
    await waitFor(() => expect(input.value).toBe("Acme Tape"));
    expect((await save())[1]).toMatchObject({
      productId: "p-tape",
      qty: 5,
      unitCost: saved,
      packSize: 24,
    });
  },
);

it("a swap on a saved line with no case size changes only the product", async () => {
  delay = 150;
  listRows = [{ ...MINTS, unitsPerBox: null }];
  await editing();
  const input = screen.getByDisplayValue("Acme Cola") as HTMLInputElement;
  fireEvent.focus(input);
  await screen.findByRole("option", { name: /Mints/ }, { timeout: 2000 });
  enter(input, "100");
  await waitFor(() => expect(input.value).toBe("Acme Tape"));
  const line = (await save())[0];
  expect(line).toMatchObject({ productId: "p-tape", qty: 1, unitCost: 40 });
  expect(line.packSize).toBeUndefined();
});

it("a saved line whose cost happens to equal the first product's cost keeps its blank case size", async () => {
  delay = 150;
  listRows = [{ ...MINTS, unitsPerBox: null, averageCost: "40" }];
  await editing();
  const input = screen.getByDisplayValue("Acme Cola") as HTMLInputElement;
  fireEvent.focus(input);
  await screen.findByRole("option", { name: /Mints/ }, { timeout: 2000 });
  enter(input, "100");
  await waitFor(() => expect(input.value).toBe("Acme Tape"));
  const line = (await save())[0];
  expect(line).toMatchObject({ productId: "p-tape", unitCost: 40 });
  expect(line.packSize).toBeUndefined();
});

/** W-3180 with W-3265: "n pieces" tapped or a cost typed around the moment the exact code takes the line. */
describe("the pieces tap and an exact-code swap", () => {
  // Mints: 6 to a case at 0.80 = 4.80. Tape: 24 to a case at 0.50 = 12.00.
  const mints = { ...MINTS, averageCost: "0.80" };
  const MINTS_12 = { ...mints, unitsPerBox: 12 };
  const boxes = () =>
    (screen.getAllByRole("spinbutton") as HTMLInputElement[]).slice(4, 6).map((b) => b.value);
  const tap = async (name: string) => {
    const button = await screen.findByRole("button", { name: new RegExp(`^${name}, `) });
    fireEvent.click(button);
  };
  /** Mints picked by name at qty 5; `answer` lets the lookup for code 100 return `tape`. */
  async function named(first: object = mints, tape: object = TAPE) {
    let release!: () => void;
    const held = new Promise<{ data: unknown }>((r) => (release = () => r({ data: tape })));
    const base = mockGet.getMockImplementation()!;
    mockGet.mockImplementation((url, opts) => {
      if (url === "/products/barcode/100") return held;
      if (url === "/products" && opts?.params?.ids)
        return Promise.resolve({ data: { data: [first, tape] } });
      return base(url, opts);
    });
    restore = () => mockGet.mockImplementation(base);
    listRows = [first];
    const input = await newLine();
    fireEvent.focus(input);
    await screen.findByRole("option", { name: /Mints/ }, { timeout: 2000 });
    enter(input, "100");
    expect(input.value).toBe("Acme Mints 100s");
    type();
    return async () => {
      await act(async () => release());
      await waitFor(() => expect(input.value).toBe("Acme Tape"));
    };
  }
  let restore = () => {};
  afterEach(() => restore());
  const typeIn = (box: number, value: string) =>
    fireEvent.change(screen.getAllByRole("spinbutton")[box], { target: { value } });
  const sent = async () => {
    const { productId, qty, packSize, unitCost } = (await save())[1];
    expect(productId).toBe("p-tape");
    return { qty, packSize, unitCost };
  };

  it("pieces, then the swap: still 5 pieces, at the new product's piece cost", async () => {
    const answer = await named();
    await tap("5 pieces");
    expect(boxes()).toEqual(["1", "0.8000"]);
    await answer();
    expect(boxes()).toEqual(["1", "0.5000"]);
    expect(screen.getByText("Booking by the piece.")).toBeInTheDocument();
    expect(await sent()).toEqual({ qty: 5, packSize: 1, unitCost: 0.5 });
  });

  it("pieces, the swap, then back to cases: the new product's case and case cost", async () => {
    const answer = await named();
    await tap("5 pieces");
    await answer();
    await tap("5 cases");
    expect(boxes()).toEqual(["24", "12.0000"]);
    expect(await sent()).toEqual({ qty: 5, packSize: 24, unitCost: 12 });
  });

  it("the swap, then pieces: the new product's piece cost", async () => {
    const answer = await named();
    await answer();
    await tap("5 pieces");
    expect(boxes()).toEqual(["1", "0.5000"]);
    expect(await sent()).toEqual({ qty: 5, packSize: 1, unitCost: 0.5 });
  });

  it("a typed cost stays through pieces, the swap and back to cases", async () => {
    const answer = await named();
    typeIn(5, "15");
    await tap("5 pieces");
    await answer();
    expect(boxes()).toEqual(["1", "15"]);
    await tap("5 cases");
    expect(boxes()).toEqual(["24", "15"]);
    expect(await sent()).toEqual({ qty: 5, packSize: 24, unitCost: 15 });
  });

  it("a typed cost stays through the swap, then pieces", async () => {
    const answer = await named();
    typeIn(5, "15");
    await answer();
    await tap("5 pieces");
    expect(boxes()).toEqual(["1", "15"]);
    expect(await sent()).toEqual({ qty: 5, packSize: 1, unitCost: 15 });
  });

  it("pieces, 12 typed in Pcs/case, then the swap: 12 at the new product's cost for 12", async () => {
    const answer = await named();
    await tap("5 pieces");
    typeIn(4, "12");
    expect(boxes()).toEqual(["12", "9.6000"]);
    await answer();
    expect(boxes()).toEqual(["12", "6.0000"]);
    expect(await sent()).toEqual({ qty: 5, packSize: 12, unitCost: 6 });
  });

  it.each([
    ["1", ["1", "0.5000"]],
    ["", ["", "0.5000"]],
    ["6", ["24", "12.0000"]],
  ])(
    "pieces, '%s' in Pcs/case as the code lands, then 12: the cost follows to 6.00",
    async (typed, landed) => {
      const answer = await named();
      await tap("5 pieces");
      typeIn(4, "");
      if (typed) typeIn(4, typed);
      await answer();
      expect(boxes()).toEqual(landed);
      typeIn(4, "12");
      expect(boxes()).toEqual(["12", "6.0000"]);
      expect(await sent()).toEqual({ qty: 5, packSize: 12, unitCost: 6 });
    },
  );

  it("a swap to a product whose average is really a case cost stays blank for any Pcs/case", async () => {
    const answer = await named(mints, { ...TAPE, averageCost: "40" });
    await tap("5 pieces");
    typeIn(4, "2");
    await answer();
    typeIn(4, "12");
    expect(boxes()).toEqual(["12", ""]);
  });

  it("pieces of a product with no cost, then the swap: a piece cost, never the case cost", async () => {
    const answer = await named({ ...mints, averageCost: null });
    await tap("5 pieces");
    expect(boxes()).toEqual(["1", ""]);
    await answer();
    expect(boxes()).toEqual(["1", "0.5000"]);
    expect(await sent()).toEqual({ qty: 5, packSize: 1, unitCost: 0.5 });
  });

  it("pieces, then a swap to a product with no case size: 5 at its own cost", async () => {
    const answer = await named(mints, { ...TAPE, unitsPerBox: null });
    await tap("5 pieces");
    await answer();
    expect(boxes()).toEqual(["", "0.5000"]);
    expect(await sent()).toEqual({ qty: 5, packSize: undefined, unitCost: 0.5 });
  });

  /** W-3287: the pack was typed, the cost was not. */
  it.each([
    ["12", { qty: 5, packSize: 12, unitCost: 6 }],
    ["", { qty: 5, packSize: undefined, unitCost: 0.5 }],
  ])("pack '%s' typed, then the swap: the new product's cost for it", async (pack, line) => {
    const answer = await named();
    typeIn(4, pack);
    await answer();
    expect(await sent()).toEqual(line);
  });

  it("pack 6 typed, then a product sold in single pieces: 6 of them", async () => {
    const answer = await named(MINTS_12, { ...TAPE, unitsPerBox: null, averageCost: "2.5" });
    typeIn(4, "6");
    await answer();
    expect(await sent()).toEqual({ qty: 5, packSize: 6, unitCost: 15 });
  });

  it.each([
    ["sold singly at 2.50", { averageCost: "2.5", unitsPerBox: 1 }, 2.5],
    ["0.50 a piece, cases of 24", { averageCost: "0.5", unitsPerBox: 24 }, 0.5],
  ])("a tapped case size, then a product %s by hand: its piece cost", async (_n, bag, unitCost) => {
    const answer = await named();
    await answer();
    typeIn(4, "");
    fireEvent.click(await screen.findByRole("button", { name: /Use cases of 24/ }));
    expect(boxes()).toEqual(["24", "12.0000"]);
    listRows = [{ ...OTHER, id: "p-bag", name: "Acme Bag", pricePerUnit: "20", ...bag }];
    const input = screen.getByDisplayValue("Acme Tape");
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "Acme Bag" } });
    fireEvent.mouseDown(await screen.findByRole("option", { name: /Bag/ }, { timeout: 2000 }));
    const line = (await save())[1];
    expect([line.productId, line.packSize, line.unitCost]).toEqual(["p-bag", undefined, unitCost]);
  });

  /** W-3053: the bill has no order, so an added line takes what the supplier last charged. */
  const lastBilled = (prices: Record<string, object[]>) => {
    const base = mockGet.getMockImplementation()!;
    mockGet.mockImplementation((url, opts) =>
      url === "/vendor-bills/last-prices"
        ? Promise.resolve({ data: prices[opts!.params!.productIds] ?? [] })
        : base(url, opts),
    );
    return () => mockGet.mockImplementation(base);
  };

  it("a last price of 41.30, then the swap: the new product's price, never 41.30", async () => {
    const undo = lastBilled({
      "p-mints": [
        { productId: "p-mints", packSize: 6, unitCost: 39.3, billedOn: "2026-12-03T00:00:00.000Z" },
      ],
    });
    const answer = await named();
    await waitFor(() => expect(boxes()).toEqual(["6", "39.3000"]));
    expect(screen.getByText(/^Last bill, Dec 3/)).toBeInTheDocument();
    await answer();
    expect(screen.getByText("Product cost")).toBeInTheDocument();
    expect(await sent()).toEqual({ qty: 5, packSize: 24, unitCost: 12 });
    undo();
  });
});
