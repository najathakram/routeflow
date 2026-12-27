import { act, fireEvent, waitFor } from "@testing-library/react";
import { renderWithProviders, screen, within } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import VendorBillDetailPage from "./page";

/** W-3265: a code scanned into a line of a saved bill lands on that line with its own case size and cost. */
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "bill-1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
}));

const COLA_LINE = { id: "i1", description: "Acme Cola", qty: 1, unitCost: 40, productId: "p1" };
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
  items: [COLA_LINE],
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
const LIME = { ...SCANNED, id: "p-lime", name: "Acme Lime 555001", sku: "555001" };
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
  if (url === "/products/barcode/101") return later({ ...TAPE, scanMatch: { levels: ["UNIT"] } });
  if (url === "/products/barcode/CRATE-CODE") return later(SCANNED);
  if (url === "/products/barcode/555001") return later(LIME);
  if (url.startsWith("/products/barcode/")) return notFound();
  if (url === "/products" && opts?.params?.scanCode)
    return later({ data: opts.params.scanCode === "5550" ? [LIME] : [] }); // a near match
  if (url === "/products") return later({ data: listRows });
  return Promise.resolve({ data: [] });
});
beforeEach(() => {
  mockPatch.mockReset().mockResolvedValue({ data: bill });
  listRows = [OTHER];
  delay = 0;
});
let mockLimit = 6000;
jest.mock("@/lib/barcode-resolve", () => ({
  ...jest.requireActual("@/lib/barcode-resolve"),
  get SCAN_LOOKUP_TIMEOUT_MS() {
    return mockLimit;
  },
}));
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
});

/** W-3266: scans on top of each other in an added line's own field, as before the scan box. */
describe("scans faster than the lookup, from a line's own field", () => {
  const scans = async (...codes: string[]) => {
    delay = 300;
    const input = await newLine();
    input.focus();
    for (const code of codes) {
      enter(document.activeElement as HTMLInputElement, code);
      await wait(60);
    }
    for (let n = 0; n < 45; n++) await wait(20); // short waits: each answer is rendered, as in a browser
  };

  it("PIN: the same code three times is one line of 1, and the cursor stays there", async () => {
    await scans("012345678905", "012345678905", "012345678905");
    expect(screen.getByDisplayValue("Acme Crate")).toHaveFocus();
    const items = await save();
    expect(items).toHaveLength(2);
    expect(items[1]).toMatchObject({ productId: "p-scan", qty: 1, packSize: 24, unitCost: 12 });
  });

  it("PIN: two codes: the last one has the line", async () => {
    await scans("012345678905", "100");
    const items = await save();
    expect(items).toHaveLength(2);
    expect(items).toMatchObject([{ productId: "p1" }, { productId: "p-tape", qty: 1 }]);
  });

  it("PIN: Escape drops a running lookup", async () => {
    delay = 100;
    const input = await newLine();
    input.focus();
    enter(input, "012345678905");
    fireEvent.keyDown(input, { key: "Escape" });
    await wait(400);
    expect(await save()).toHaveLength(1);
  });
});

/** W-3266: a line's own field picks as before the scan box, and the cursor stays there. */
describe("a code in a line's own field", () => {
  const box = () => screen.getByPlaceholderText(/Scan barcode/);
  /** The code typed by hand: its list is on screen before Enter. */
  async function typeSettled(input: HTMLInputElement, code: string) {
    act(() => input.focus());
    fireEvent.change(input, { target: { value: code } });
    for (let n = 0; n < 5; n++) await wait(100);
  }
  /** Lookups by code never answer; the list still does. */
  function hang() {
    const base = mockGet.getMockImplementation()!;
    mockGet.mockImplementation((url, opts) =>
      url.startsWith("/products/barcode/") ? new Promise<never>(() => {}) : base(url, opts),
    );
    restore = () => mockGet.mockImplementation(base);
  }
  let restore = () => {};
  afterEach(() => {
    restore();
    restore = () => {};
    bill.items = [COLA_LINE];
    mockLimit = 6000;
  });
  /** A is Tape, saved as 2 at 80.00. B is the crate, 012345678905. */
  async function editingA() {
    const saved = { ...COLA_LINE, productId: "p-tape", description: "Acme Tape", qty: 2 };
    bill.items = [{ ...saved, packSize: 24, lineTotal: 80 } as never];
    await editing();
  }
  const inA = (code: string) => {
    act(() => screen.getByDisplayValue("Acme Tape").focus());
    enter(document.activeElement as HTMLInputElement, code);
  };
  const inBox = async (code: string) => {
    delay = 0;
    act(() => box().focus());
    enter(box() as HTMLInputElement, code);
    await wait(40);
  };
  const near = () => within(screen.getByRole("group", { name: "Did you mean" }));
  const B2_A1 = [
    { id: "i1", productId: "p-scan", qty: 2, lineTotal: 80 },
    { productId: "p-tape", qty: 1, unitCost: 40 },
  ];

  it.each([
    ["a saved line", 0],
    ["an added line", 1],
  ])("%s: a SKU + Enter on its list, Save while the code lookup hangs", async (_name, line) => {
    listRows = [TAPE];
    hang();
    const added = line ? await newLine() : (await editing(), undefined);
    const input = added ?? (screen.getByDisplayValue("Acme Cola") as HTMLInputElement);
    await typeSettled(input, "100");
    fireEvent.keyDown(input, { key: "Enter" });
    expect((await save())[line]).toMatchObject({ productId: "p-tape" });
  });

  it("a product with its code in its name 4 times, then another: quantity and total as saved", async () => {
    bill.items = [
      {
        ...COLA_LINE,
        productId: "p-lime",
        description: LIME.name,
        qty: 2,
        packSize: 24,
        lineTotal: 80,
      } as never,
    ];
    listRows = [LIME];
    await editing();
    const input = screen.getByDisplayValue(LIME.name) as HTMLInputElement;
    for (let n = 0; n < 4; n++) {
      act(() => input.blur());
      await typeSettled(input, "555001");
      fireEvent.keyDown(input, { key: "Enter" });
      await wait(20);
    }
    act(() => input.focus());
    enter(input, "012345678905");
    await wait(100);
    const items = await save();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ productId: "p-scan", qty: 2, lineTotal: 80 });
  }, 15_000);

  it("Enter twice on one code counts it once", async () => {
    delay = 200;
    const input = await newLine();
    act(() => input.focus());
    enter(input, "012345678905");
    await wait(100);
    fireEvent.keyDown(document.activeElement!, { key: "Enter" });
    await wait(600);
    const items = await save();
    expect(items).toHaveLength(2);
    expect(items[1]).toMatchObject({ productId: "p-scan", qty: 1 });
  });

  it("PIN: click the field, scan 4 times, each looked up for a second: 1, the cursor there", async () => {
    delay = 1000;
    const input = await newLine();
    act(() => input.focus());
    for (let n = 0; n < 4; n++) {
      enter(document.activeElement as HTMLInputElement, "012345678905");
      await wait(300);
    }
    await wait(1200);
    expect(input).toHaveFocus();
    const items = await save();
    expect(items).toHaveLength(2);
    expect(items[1]).toMatchObject({ productId: "p-scan", qty: 1, packSize: 24, unitCost: 12 });
  }, 15_000);

  it.each([
    ["a saved line", 0],
    ["an added line", 1],
  ])("PIN: %s: Save while its field looks up a code sends it as it stood", async (_name, line) => {
    delay = 200;
    const added = line ? await newLine() : (await editing(), undefined);
    const input = added ?? (screen.getByDisplayValue("Acme Cola") as HTMLInputElement);
    act(() => input.focus());
    enter(input, "012345678905");
    const items = await save();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ productId: "p1", qty: 1, unitCost: 40 });
  });

  it("a scan whose lookup never answers does not hold Save for good", async () => {
    await editing();
    hang();
    jest.useFakeTimers();
    try {
      enter(box() as HTMLInputElement, "012345678905");
      fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
      await act(() => jest.advanceTimersByTimeAsync(12_000));
    } finally {
      jest.useRealTimers();
    }
    expect(mockPatch).toHaveBeenCalledTimes(1);
    expect(mockPatch.mock.calls[0][1].items).toMatchObject([{ productId: "p1", qty: 1 }]);
  });

  it.each([1, 3])(
    "a slow scan of B in A's field, then A %i times in the box, faster: B as saved and those of A",
    async (times) => {
      const saved = { ...COLA_LINE, productId: "p-tape", description: "Acme Tape", qty: 2 };
      bill.items = [{ ...saved, packSize: 24, lineTotal: 80 } as never];
      await editing();
      act(() => screen.getByDisplayValue("Acme Tape").focus());
      delay = 400;
      enter(document.activeElement as HTMLInputElement, "012345678905");
      delay = 0;
      await userEvent.click(box());
      for (let n = 0; n < times; n++) {
        enter(document.activeElement as HTMLInputElement, "100");
        await wait(40);
      }
      await wait(600);
      expect(await save()).toMatchObject([
        { id: "i1", productId: "p-scan", qty: 2, lineTotal: 80 },
        { productId: "p-tape", qty: times, unitCost: 40 },
      ]);
    },
  );

  /** The totals a scan sends when it counts the saved line up. */
  describe.each([
    ["a code that is unknown", "777000777000"],
    ["A again", ""],
  ])("%s, slow in A's field, then A in the box", (_field, slow) => {
    it.each([
      ["the saved cost, 40", "100", {}, 1, 120],
      ["the saved cost, 40", "100", {}, 3, 200],
      ["a cost typed per box", "100", { cost: "7" }, 1, 21],
      ["a cost typed per box", "100", { cost: "7" }, 3, 35],
      ["a cost typed per piece", "101", { pack: "1", cost: "1.5" }, 1, 4.5],
      ["a cost typed per piece", "101", { pack: "1", cost: "1.5" }, 3, 7.5],
      ["boxes of 10 and their cost", "100", { pack: "10", cost: "30" }, 1, 72],
      ["boxes of 10 and their cost", "100", { pack: "10", cost: "30" }, 3, 96],
    ])("%s (%s, %j) %i times: %d", async (_name, code, line, times, total) => {
      const typed: { pack?: string; cost?: string } = line;
      await editingA();
      const boxes = screen.getAllByRole("spinbutton"); // qty, pack, cost
      if (typed.pack) fireEvent.change(boxes[1], { target: { value: typed.pack } });
      if (typed.cost) fireEvent.change(boxes[2], { target: { value: typed.cost } });
      delay = 400;
      inA(slow || code);
      delay = 0;
      await userEvent.click(box());
      for (let n = 0; n < times; n++) {
        enter(document.activeElement as HTMLInputElement, code);
        await wait(40);
      }
      await wait(900);
      const items: Array<{ qty: number; unitCost: number }> = await save();
      const owed = items.reduce((sum, i) => sum + i.qty * i.unitCost, 0);
      expect(owed).toBe(total);
      expect(items.reduce((sum, i) => sum + i.qty, 0)).toBe(2 + times);
    });
  });

  describe("every state a line can be in when the box places a scan", () => {
    const [A, B, D, MISS] = ["100", "012345678905", "555001", "777000777000"];
    const letters: Record<string, string> = { "p-tape": "A", "p-scan": "B", "p-lime": "D" };
    const field = (line: number) => screen.getAllByTitle("Remove line")[line].parentElement!;
    const add = () => fireEvent.click(screen.getByRole("button", { name: /add item/i }));
    const remove = (line: number) => fireEvent.click(screen.getAllByTitle("Remove line")[line]);
    const cost = (line: number, value: string) =>
      fireEvent.change(within(field(line)).getAllByRole("spinbutton")[2], { target: { value } });
    const slow = async (line: number, code: string) => {
      const input = field(line).querySelector("input")!;
      delay = 400;
      act(() => input.focus());
      enter(input, code);
      await wait(20);
      delay = 0;
    };
    const boxScan = async (...codes: string[]) => {
      for (const code of codes) await inBox(code);
    };
    const nearAdd = () => userEvent.click(near().getByRole("button", { name: "Add" }));
    /** A second line of A, with its own cost. */
    const secondA = async () => {
      add();
      await slow(1, A);
      await wait(600);
      cost(1, "9");
    };
    const count = (line: number, value: string) =>
      fireEvent.change(within(field(line)).getAllByRole("spinbutton")[0], { target: { value } });
    /** Saved 2 of A, an unknown code slow in its field, A in the box. */
    const counted = (steps: () => unknown) => async () => {
      await slow(0, MISS);
      await boxScan(A);
      await steps();
    };
    it.each<[string, () => Promise<void>, string]>([
      ["counted up, then 5 typed", counted(() => count(0, "5")), "A5 = 200"],
      [
        "counted up, 5 typed after the unknown code's answer",
        counted(async () => (await wait(600), count(0, "5"))),
        "A5 = 200",
      ],
      [
        "counted up, the 1 of 12 typed at the unknown code's answer",
        counted(async () => (count(0, "1"), await wait(600), count(0, "12"))),
        "A12 = 480",
      ],
      ["counted up, then 7 as its cost", counted(() => cost(0, "7")), "A3 = 21"],
      [
        "its cost cleared, counted up, then 7 typed",
        async () => (cost(0, ""), await counted(() => cost(0, "7"))()),
        "A3 = 21",
      ],
      ["filled with it", () => boxScan(A), "A3 = 120"],
      ["filled with another", () => boxScan(D), "A2 D1 = 92"],
      ["its cost typed", async () => (cost(0, "7"), boxScan(A)), "A3 = 21"],
      ["empty", async () => (add(), boxScan(D)), "A2 D1 = 92"],
      ["empty, looks up B", async () => (add(), await slow(1, B), boxScan(D)), "A2 B1 D1 = 104"],
      ["the same, D twice", async () => (add(), await slow(1, B), boxScan(D, D)), "A2 B1 D2 = 116"],
      [
        "the same, D in the box first",
        async () => {
          add();
          delay = 150;
          enter(box() as HTMLInputElement, D);
          await slow(1, B);
        },
        "A2 B1 D1 = 104",
      ],
      [
        "empty, looks up an unknown code",
        async () => (add(), await slow(1, MISS), boxScan(D)),
        "A2 D1 = 92",
      ],
      [
        "empty, its code failed before",
        async () => (add(), await slow(1, MISS), await wait(900), boxScan(D)),
        "A2 D1 = 92",
      ],
      ["A, looks up B, D in the box", async () => (await slow(0, B), boxScan(D)), "B2 D1 = 92"],
      [
        "A, its code failed before",
        async () => (await slow(0, MISS), await wait(900), boxScan(A)),
        "A3 = 120",
      ],
      [
        "A, a near match open",
        async () => (await boxScan("5550"), await wait(100), boxScan(A)),
        "A3 = 120",
      ],
      [
        "empty and looking up B, a near match added",
        async () => {
          await boxScan("5550");
          await wait(100);
          add();
          await slow(1, B);
          await nearAdd();
        },
        "A2 B1 D1 = 104",
      ],
      [
        "removed while it looks up B",
        async () => {
          await boxScan(D);
          await slow(0, B);
          remove(0);
          await boxScan(A);
        },
        "D1 A1 = 24",
      ],
      [
        "removed while the box looks its product up",
        async () => {
          await boxScan(D);
          delay = 200;
          enter(box() as HTMLInputElement, A);
          await wait(20);
          remove(0);
        },
        "D1 A1 = 24",
      ],
      [
        "two of A at 40 and 9, the first looks up",
        async () => (await secondA(), await slow(0, MISS), boxScan(A, A)),
        "A4 A1 = 169",
      ],
      [
        "two of A at 40 and 9, the second looks up",
        async () => (await secondA(), await slow(1, MISS), boxScan(A)),
        "A3 A1 = 129",
      ],
    ])("%s", async (_name, steps, expected) => {
      await editingA();
      await steps();
      await wait(900);
      const items: Array<{ productId: string; qty: number; unitCost: number }> = await save();
      const lines = items.map((i) => letters[i.productId] + i.qty).join(" ");
      const total = items.reduce((sum, i) => sum + i.qty * i.unitCost, 0);
      expect(`${lines} = ${total}`).toBe(expected);
    });
  });

  it("B takes the saved line, A's own line then gets another cost: it is saved at that one", async () => {
    await editingA();
    delay = 400;
    inA("012345678905");
    await inBox("100");
    await wait(600);
    fireEvent.change(screen.getAllByRole("spinbutton")[5], { target: { value: "7" } });
    const [b, a] = await save();
    expect(b).toMatchObject({ id: "i1", productId: "p-scan", qty: 2, lineTotal: 80 });
    expect(a).toMatchObject({ productId: "p-tape", qty: 1, unitCost: 7 });
    expect(a).not.toHaveProperty("id");
    expect(a).not.toHaveProperty("lineTotal");
  });

  it.each([
    ["two scans in A's field, the first answered", ["777000777000", "012345678905"]],
    ["a code of letters only in A's field", ["CRATE-CODE"]],
  ])("%s, then A in the box: A gets a line of its own", async (_name, codes) => {
    const saved = { ...COLA_LINE, productId: "p-tape", description: "Acme Tape", qty: 2 };
    bill.items = [{ ...saved, packSize: 24, lineTotal: 80 } as never];
    await editing();
    const input = screen.getByDisplayValue("Acme Tape") as HTMLInputElement;
    for (const code of codes) {
      delay = codes.length > 1 && code === codes[0] ? 50 : 600;
      act(() => input.focus());
      enter(input, code);
      await wait(20);
    }
    await wait(200);
    delay = 0;
    act(() => box().focus());
    enter(box() as HTMLInputElement, "100");
    await wait(700);
    expect(await save()).toMatchObject([
      { id: "i1", productId: "p-scan", qty: 2, lineTotal: 80 },
      { productId: "p-tape", qty: 1 },
    ]);
  });

  it("an answer after the time limit: the line is left alone until then", async () => {
    await editingA();
    mockLimit = 50; // the wait of a Save ends at twice this
    delay = 400;
    inA("012345678905");
    await wait(200);
    await inBox("100");
    await wait(500);
    expect(await save()).toMatchObject(B2_A1);
  });

  it.each([
    ["A in the box is 3 of A", false, [{ id: "i1", productId: "p-tape", qty: 3, lineTotal: 120 }]],
    ["B in the field again, A in the box before its answer", true, B2_A1],
  ])(
    "Edit, Cancel, Edit: an old lookup does not touch the new rows: %s",
    async (_name, again, items) => {
      await editingA();
      delay = 300;
      inA("012345678905");
      await wait(20);
      fireEvent.click(screen.getByRole("button", { name: /^cancel$/i }));
      fireEvent.click(await screen.findByRole("button", { name: /^edit$/i }));
      if (again) {
        delay = 800;
        inA("012345678905");
      }
      await wait(400); // the old answer is in
      await inBox("100");
      await wait(600);
      expect(await save()).toMatchObject(items);
    },
  );

  const A2 = { id: "i1", productId: "p-tape", qty: 2, lineTotal: 80 };
  const B1 = { productId: "p-scan", qty: 1 };
  const LIME1 = { productId: "p-lime", qty: 1 };
  it.each([
    [
      "A in the box",
      async () => {
        await userEvent.click(box());
        enter(box() as HTMLInputElement, "100");
      },
      [{ ...A2, qty: 3, lineTotal: 120 }, B1],
    ],
    ["a click in the box", () => userEvent.click(box()), [A2, B1]],
    [
      "a near match added",
      () => userEvent.click(near().getByRole("button", { name: "Add" })),
      [A2, LIME1, B1],
    ],
    [
      "a near match cancelled",
      () => userEvent.click(near().getByRole("button", { name: "Cancel" })),
      [A2, B1],
    ],
    ["a click on the box's words", () => userEvent.click(screen.getByText("Scan item:")), [A2, B1]],
    [
      "Clear",
      () => userEvent.click(screen.getByRole("button", { name: "Clear codes not added" })),
      [A2, B1],
    ],
    ["PIN: nothing, B replaces the line", async () => {}, [{ ...A2, productId: "p-scan" }]],
  ])("a code that fails late in line 1, then B at the cursor: %s", async (_name, person, items) => {
    listRows = [LIME];
    await editingA();
    await inBox("5550"); // not found: a near match and "Not added" beside the box
    await wait(100);
    delay = 200;
    inA("777000777000");
    await wait(20);
    await person();
    await wait(700);
    delay = 0;
    enter(document.activeElement as HTMLInputElement, "012345678905");
    await wait(200);
    const saved = await save();
    expect(saved).toMatchObject(items);
    expect(saved).toHaveLength(items.length);
  });

  it("Save waiting for a scan says why beside the button", async () => {
    await editing();
    delay = 200;
    enter(box() as HTMLInputElement, "100");
    const button = screen.getByRole("button", { name: /save changes/i });
    fireEvent.click(button);
    expect(button.parentElement).toHaveTextContent("Looking up 1 code…");
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1));
  });

  /** An unknown code, or a lookup that fails. */
  function fail() {
    const base = mockGet.getMockImplementation()!;
    mockGet.mockImplementation((url, opts) =>
      url.startsWith("/products/barcode/")
        ? later(null).then(() => Promise.reject(new Error("down")))
        : base(url, opts),
    );
    restore = () => mockGet.mockImplementation(base);
  }
  it.each([
    ["an unknown code, a saved line", 0, () => {}],
    ["an unknown code, an added line", 1, () => {}],
    ["a failed lookup, a saved line", 0, fail],
    ["a failed lookup, an added line", 1, fail],
  ])("%s: the code stays in the field, marked for the next one", async (_name, line, how) => {
    const added = line ? await newLine() : (await editing(), undefined);
    const input = added ?? (screen.getByDisplayValue("Acme Cola") as HTMLInputElement);
    how();
    delay = 100;
    act(() => input.focus());
    enter(input, "777000777000");
    await wait(500);
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(input).toHaveFocus();
    expect(input).toHaveValue("777000777000");
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 12]);
  });

  it("a faster scan in the box leaves the line whose own scan is still looked up", async () => {
    const input = await newLine();
    act(() => input.focus());
    delay = 300;
    enter(input, "012345678905");
    delay = 0;
    enter(box() as HTMLInputElement, "100");
    await wait(500);
    const items = await save();
    expect(items).toHaveLength(3);
    expect(items).toMatchObject([{}, { productId: "p-scan" }, { productId: "p-tape" }]);
  });
});
