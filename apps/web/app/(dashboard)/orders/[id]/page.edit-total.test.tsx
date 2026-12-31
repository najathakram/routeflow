import { act, cleanup, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { Providers } from "@/app/providers";
import { figuresLine } from "@/lib/api/order-edit-total";
import { seedSession } from "@/test-utils/session";
import OrderDetailPage from "./page";
import priceAlone from "./price-alone.table.json";

/** W-3683: the box under the lines, the credits, the bar beside Save and the rows show what the server says Save stores. */
const get = jest.fn();
const post = jest.fn();
const patch = jest.fn();
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "o1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/orders/o1",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/components/ReAuthProvider", () => ({
  ReAuthProvider: ({ children }: any) => children,
}));
jest.mock("@/components/PlanGateNotice", () => ({ PlanGateNotice: () => null }));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: (...a: unknown[]) => get(...a),
    patch: (...a: unknown[]) => patch(...a),
    post: (...a: unknown[]) => post(...a),
  },
}));
let units: unknown[] = [];
jest.mock("@/lib/api/product-units", () => ({
  ...jest.requireActual("@/lib/api/product-units"),
  useUnitsEnabled: () => units.length > 0,
  useProductUnits: () => ({ data: units }),
}));

const credit = {
  ...{ id: "cn1", creditNoteNumber: "CN-1", customerId: "c1", status: "ISSUED" },
  ...{ amount: 5, total: 5, amountUsed: 0, remaining: 5, reason: "Acme", createdAt: "2026-12-01" },
};
/** 10 at 10.00 and 8.25 %. From 11 a deal makes each 9.09, which only the server knows: 100.00 again. */
const order = {
  ...{ id: "o1", orderNumber: "ORD-1", customerId: "c1", status: "PENDING", fulfillPath: "ROUTE" },
  customer: { id: "c1", businessName: "Acme Retail" },
  ...{ subtotal: 100, tax: 8.25, total: 108.25, revisionNumber: 4 },
  orderCreditNotes: [{ creditNoteId: "cn1" }],
  lineItems: [
    {
      ...{ id: "li-1", productId: "p1", qty: 10, unitPrice: 10, subtotal: 100, status: "PENDING" },
      product: { id: "p1", name: "Widget", unit: "each", unitsPerBox: null },
    },
  ],
};
const answer = (qty: number, subtotal: number, tax: number, freeUnits = 0) => ({
  ...{ subtotal, tax, categoryTax: 0, shippingFee: 0, discount: 0, total: subtotal + tax },
  lines: [{ id: "li-1", productId: "p1", qty, freeUnits, subtotal }],
});
const ELEVEN = answer(11, 100, 8.25, 1);
const TWELVE = answer(12, 110, 9.08);

const QUESTION = "/orders/o1/items/total";
const questions = () => post.mock.calls.filter(([url]) => url === QUESTION);
/** Each question waits here until the test answers it. */
let waiting: { resolve: (r: unknown) => void; reject: (e: unknown) => void }[] = [];
let failSave: () => void;
const reply = (n: number, data: unknown) => act(async () => waiting[n]?.resolve({ data }));
const asked = (n: number) => waitFor(() => expect(waiting).toHaveLength(n));
const quiet = () => act(() => new Promise((r) => setTimeout(r, 450)));

const box = () => screen.getByTestId("edit-tax-label").closest("div.rounded-lg")! as HTMLElement;
const total = () => within(box()).getByText("New total").nextElementSibling!;
const shown = () => ({
  box: total().textContent,
  picker: screen.queryByText("Estimated balance due")?.nextElementSibling?.textContent,
  bar: /New total(.*)$/.exec(screen.getByTestId("edit-bar-total").textContent!)?.[1],
  row: document.querySelector("span.money.w-20")!.textContent,
});
const all = (figure: string, picker: string | undefined, row: string) => ({
  ...{ box: figure, picker, bar: figure, row },
});
const STORED = all("$108.25", "$103.25", "$100.00");
const qty = (value: string) =>
  fireEvent.change(screen.getByRole("spinbutton", { name: /^Qty/ }), { target: { value } });
const save = () => screen.getByRole("button", { name: /^save changes$/i });
const edit = async () =>
  fireEvent.click(await screen.findByRole("button", { name: /^edit items$/i }));

beforeEach(async () => {
  jest.clearAllMocks();
  units = [];
  waiting = [];
  seedSession("OPERATOR");
  get.mockImplementation((url: string) => {
    if (url === "/orders/o1") return Promise.resolve({ data: order });
    if (url === "/tenants/me/addons")
      return Promise.resolve({ data: { addons: ["orders_inline_returns"] } });
    if (url === "/credit-notes") return Promise.resolve({ data: { data: [credit] } });
    return Promise.resolve({ data: [] });
  });
  post.mockImplementation((url: string) =>
    url === QUESTION
      ? new Promise((resolve, reject) => waiting.push({ resolve, reject }))
      : Promise.resolve({ data: { ...ELEVEN, chunks: [], taxAmount: 0, productBreakdown: {} } }),
  );
  patch.mockImplementation(
    () => new Promise((_, reject) => (failSave = () => reject(new Error("off")))),
  );
  render(
    <Providers>
      <OrderDetailPage />
    </Providers>,
  );
  await edit();
  await screen.findByText("Estimated balance due");
});

/** The page again, open for editing, on another order. */
const reopen = async (data: object) => {
  const before = get.getMockImplementation()!;
  get.mockImplementation((url: string) =>
    url === "/orders/o1" ? Promise.resolve({ data }) : before(url),
  );
  cleanup();
  render(
    <Providers>
      <OrderDetailPage />
    </Providers>,
  );
  await edit();
};

const WHY = "The new total can't be shown right now. Save works as usual.";
const refuse =
  (status?: number, n = 0) =>
  () =>
    act(async () =>
      waiting[n].reject(status ? { response: { status, data: {} } } : new Error("off")),
    );

type Case = [
  what: string,
  act: () => Promise<unknown>,
  want: ReturnType<typeof all>,
  questions: number,
];
it.each<Case>([
  ["nothing changed: the stored total, no question", quiet, STORED, 0],
  [
    "11: what the save stores (master 119.08)",
    async () => {
      qty("11");
      await quiet();
      await reply(0, ELEVEN);
    },
    STORED,
    1,
  ],
  [
    "11 then 12: the answer for 11 is dropped, one question at a time",
    async () => {
      qty("11");
      await quiet();
      qty("12");
      await quiet();
      expect(questions()).toHaveLength(1);
      await reply(0, answer(11, 999, 1));
      expect(shown()).toEqual(STORED);
      expect(total().firstElementChild).toHaveAttribute("aria-busy", "true");
      await quiet();
      await reply(1, TWELVE);
    },
    all("$119.08", "$114.08", "$110.00"),
    2,
  ],
  ...[400, 403, 500, undefined].map((status): Case => [
    `refused or failed (${status ?? "no answer"}): a dash`,
    async () => {
      qty("11");
      await quiet();
      await refuse(status)();
    },
    all("—", undefined, "—"),
    1,
  ]),
  [
    "an answer without lines: a dash, and the page stands",
    async () => {
      qty("11");
      await quiet();
      await reply(0, { total: 1 });
    },
    all("—", undefined, "—"),
    1,
  ],
])("%s", async (_what, run, want, count) => {
  await run();
  await quiet();
  expect(shown()).toEqual(want);
  expect(questions()).toHaveLength(count);
  expect(total().firstElementChild).toHaveAttribute("aria-busy", "false");
  expect(screen.queryAllByText(WHY)).toHaveLength(want.box === "—" ? 1 : 0);
  expect(save()).toBeEnabled();
});

it("asks with the save's own body, and the row names the free unit", async () => {
  qty("11");
  expect(total().firstElementChild).toHaveAttribute("aria-busy", "true"); // dimmed at once
  await asked(1);
  await reply(0, ELEVEN);
  expect(screen.getByText("1 free")).toBeInTheDocument();
  fireEvent.click(save());
  await waitFor(() => expect(patch).toHaveBeenCalled());
  const { expectedRevisionNumber, ...sent } = patch.mock.calls[0][1];
  expect(expectedRevisionNumber).toBe(4);
  expect(questions()[0][1]).toEqual({ ...sent, ackSentRevert: true });
});

it("the price box shows the answered price, which is never sent; a typed one stays and is sent", async () => {
  const price = () => screen.getByRole("textbox", { name: /^price/i });
  const at909 = { ...ELEVEN, lines: [{ ...ELEVEN.lines[0], unitPrice: 9.09 }] };
  const plain = [{ id: "li-1", action: "UPDATE", qty: 11 }];
  expect(price()).toHaveValue("10.00");
  qty("11");
  await asked(1);
  await reply(0, at909);
  expect(price()).toHaveValue("9.09");
  fireEvent.focus(price());
  fireEvent.blur(price());
  await quiet();
  expect(questions().map(([, body]) => body.items)).toEqual([plain]);
  fireEvent.click(save());
  await waitFor(() => expect(patch).toHaveBeenCalled());
  expect(patch.mock.calls[0][1].items).toEqual(plain);
  await act(async () => failSave());
  fireEvent.focus(price());
  fireEvent.change(price(), { target: { value: "9.5" } });
  expect(price()).toHaveValue("9.5"); // the answer on screen still says 9.09
  fireEvent.blur(price());
  expect(price()).toHaveValue("9.50");
  await asked(2);
  expect(questions()[1][1].items).toEqual([{ ...plain[0], unitPrice: 9.5 }]);
});

it("a stored amount its count doesn't give: kept on opening, then the answer's, never the page's own sum", async () => {
  // 3 Cases at 24.00 give 72.00 and 5 at 5.00 give 25.00; the order stores 80.00 and 20.00
  const kept = {
    ...{ id: "li-1", productId: "p1", qty: 40, unitPrice: 24, subtotal: 80, status: "PENDING" },
    ...{ boxes: 3, pieces: 8, unitsPerBox: 12, unitLabel: "Case" },
    product: { id: "p1", name: "Widget", unit: "each", unitsPerBox: null },
  };
  const other = {
    ...{ id: "li-2", productId: "p2", qty: 5, unitPrice: 5, subtotal: 20, status: "PENDING" },
    product: { id: "p2", name: "Gadget", unit: "each", unitsPerBox: null },
  };
  const two = { ...order, subtotal: 100, tax: 0, total: 100, lineItems: [kept, other] };
  await reopen(two);
  const amounts = () =>
    [...document.querySelectorAll("span.money.w-20")].map((el) => el.textContent);
  const says = (a: number, b: number) => ({
    ...ELEVEN,
    lines: [
      { id: "li-1", productId: "p1", qty: 40, freeUnits: 0, subtotal: a },
      { id: "li-2", productId: "p2", qty: 5, freeUnits: 0, subtotal: b },
    ],
  });
  expect(amounts()).toEqual(["$80.00", "$20.00"]);
  const [note] = screen.getAllByPlaceholderText(/^note for this line/i);
  fireEvent.change(note, { target: { value: "top shelf" } });
  expect(amounts()).toEqual(["$80.00", "$20.00"]);
  await asked(1);
  await reply(0, says(80.01, 20.01)); // figures only the answer can give
  expect(amounts()).toEqual(["$80.01", "$20.01"]);
  fireEvent.change(note, { target: { value: "" } });
  await waitFor(() => expect(amounts()).toEqual(["$80.00", "$20.00"]));
  fireEvent.change(screen.getAllByRole("spinbutton", { name: /^Qty/ }).at(-1)!, {
    target: { value: "6" },
  });
  await asked(2);
  await reply(1, says(80.02, 30));
  expect(amounts()).toEqual(["$80.02", "$30.00"]);
});

it("a delivered Case, a Pack picked and a note: asked with the save's own entry, 13.20 and not 12.60", async () => {
  // 1 Case of 12 at 12.00 and 0.10 a piece: 13.20 stored. A Pack of 6 is 12.00 too, and 12.60 is the page's own sum for it
  const level = (label: string, factorToBase: number) => ({
    ...{ id: `u-${label}`, label, factorToBase, price: "12.00", sortOrder: 0 },
    ...{ priceTier2: null, priceTier3: null, priceTier4: null, priceTier5: null },
  });
  units = [level("Case", 12), level("Pack", 6)];
  const line = {
    ...{ id: "li-1", productId: "p1", qty: 12, boxes: 1, pieces: 0, unitsPerBox: 12 },
    ...{ unitLabel: "Case", unitPrice: 12, subtotal: 12, status: "DELIVERED", deliveredQty: 12 },
    ...{ lineEditMode: "LOCKED", trackedCategoryId: "t1", categoryTaxAmount: 1.2 },
    ...{
      categoryTaxType: "EXCISE_PER_UNIT",
      categoryTaxRate: 0.1,
      categoryPriceIncludesTax: false,
    },
    product: { id: "p1", name: "Widget", unit: "each", unitsPerBox: null },
  };
  const sums = {
    subtotal: 12,
    tax: 0,
    total: 13.2,
    status: "DELIVERED",
    editWindow: { editable: true },
  };
  await reopen({ ...order, ...sums, lineItems: [line] });
  const sell = screen.getByRole("combobox", { name: /Sell Widget by/ });
  await waitFor(() => expect(sell).toBeEnabled());
  fireEvent.change(sell, { target: { value: "Pack" } });
  expect(sell).toHaveValue("Pack");
  const [note] = screen.getAllByPlaceholderText(/^note for this line/i);
  fireEvent.change(note, { target: { value: "top shelf" } });
  expect(total()).toHaveTextContent("$13.20");
  await asked(1);
  await reply(0, { ...answer(12, 12, 0), categoryTax: 1.2, total: 13.2 });
  expect(total()).toHaveTextContent("$13.20");
  fireEvent.click(save());
  await waitFor(() => expect(patch).toHaveBeenCalled());
  // the same call builds both, so this holds whatever the save sends for such a line
  expect(questions()[0][1].items).toEqual(patch.mock.calls[0][1].items);
  expect(questions()[0][1].items).toEqual([expect.objectContaining({ notes: "top shelf" })]);
});

/** The server half, on a real database: "only a price typed" in apps/api/src/orders/order-edit-total.db.spec.ts. */
it.each(priceAlone.rows.map((r) => [r.name, r] as const))(
  "only a price typed, %s: the question and the save carry the same entry",
  async (_name, r) => {
    const own = priceAlone.lines[r.line as keyof typeof priceAlone.lines];
    const item = "productId" in own ? {} : { productId: "p1", product: order.lineItems[0].product };
    const done = { status: "DELIVERED", deliveredQty: own.qty, lineEditMode: r.mode };
    const line = { id: "li-1", status: "PENDING", ...item, ...own, ...(r.mode ? done : {}) };
    const sums = { subtotal: own.subtotal, tax: 0, total: own.subtotal };
    await reopen({ ...order, ...sums, status: r.on[0], lineItems: [line] });
    const price = screen.getByRole("textbox", { name: /^price/i });
    fireEvent.focus(price);
    fireEvent.change(price, { target: { value: String(r.price) } });
    fireEvent.blur(price);
    await asked(1);
    fireEvent.click(save());
    await waitFor(() => expect(patch).toHaveBeenCalled());
    const label = "unitLabel" in own ? { productId: "p1" } : {};
    const action = "productId" in own ? {} : { action: "UPDATE" };
    const entry = { id: "li-1", ...action, ...label, ...r.sends, unitPrice: r.price };
    expect(questions()[0][1].items).toEqual([entry]);
    expect(patch.mock.calls[0][1].items).toEqual([entry]);
  },
);

it("an amount off above the price, which Save refuses: a dash, and no word that Save works", async () => {
  await reopen({ ...order, lineItems: [{ ...order.lineItems[0], qty: 1, unitPrice: 40 }] });
  const off = screen.getByRole("textbox", { name: /off \/ unit/ });
  fireEvent.change(off, { target: { value: "45" } });
  await quiet();
  expect(total()).toHaveTextContent("—");
  expect(screen.getByText("The new total can't be shown right now.")).toBeInTheDocument();
  expect(screen.queryByText(/Save works as usual/)).toBeNull();
  expect(questions()).toHaveLength(0);
});

describe("time limit and one quiet retry", () => {
  const pass = (ms: number) => act(() => jest.advanceTimersByTimeAsync(ms));
  const sentQty = () => questions().map(([, body]) => body.items[0].qty);
  const dimmed = () => total().firstElementChild!.getAttribute("aria-busy") === "true";
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  /** As axios does: a request with a time limit fails when it is over; one without never ends. */
  const silent = () =>
    post.mockImplementation(
      (_url: string, _body: unknown, config?: { timeout?: number }) =>
        new Promise((resolve, reject) => {
          waiting.push({ resolve, reject });
          if (config?.timeout)
            setTimeout(() => reject(new Error("timeout exceeded")), config.timeout);
        }),
    );

  it("no answer in 10 s: a dash and the line, not a dimmed old total", async () => {
    silent();
    qty("11");
    await pass(350 + 9_900);
    expect(dimmed()).toBe(true);
    await pass(200);
    expect(shown()).toEqual(all("—", undefined, "—"));
    expect(screen.getByText(WHY)).toBeInTheDocument();
    await pass(20_000);
    expect(sentQty()).toEqual([11]);
  });

  it("no answer in 10 s: the newest lines are asked for next", async () => {
    silent();
    qty("11");
    await pass(350);
    qty("12");
    await pass(9_900);
    expect(sentQty()).toEqual([11]);
    await pass(200);
    await pass(400);
    expect(sentQty()).toEqual([11, 12]);
    await reply(1, TWELVE);
    expect(shown()).toEqual(all("$119.08", "$114.08", "$110.00"));
  });

  it.each([429, 503])("%s: asked once more after 2 s, without a word", async (status) => {
    qty("11");
    await pass(350);
    await refuse(status)();
    await pass(1_900);
    expect(shown()).toEqual(STORED);
    expect(dimmed()).toBe(true);
    expect(screen.queryByText(WHY)).toBeNull();
    expect(sentQty()).toEqual([11]);
    await pass(200);
    expect(sentQty()).toEqual([11, 11]);
    await reply(1, ELEVEN);
    expect(dimmed()).toBe(false);
    expect(screen.getByText("1 free")).toBeInTheDocument();
  });

  it("a second miss is a dash and the line; there is no third question", async () => {
    qty("11");
    await pass(350);
    await refuse(503)();
    await pass(2_100);
    await refuse(503, 1)();
    expect(shown()).toEqual(all("—", undefined, "—"));
    expect(screen.getByText(WHY)).toBeInTheDocument();
    await pass(20_000);
    expect(sentQty()).toEqual([11, 11]);
  });

  it("a newer edit takes the retry's place, and has a retry of its own", async () => {
    qty("11");
    await pass(350);
    await refuse(503)();
    await pass(1_000);
    qty("12");
    await pass(400);
    expect(sentQty()).toEqual([11, 12]);
    await pass(5_000);
    expect(sentQty()).toEqual([11, 12]);
    await refuse(503, 1)();
    await pass(2_100);
    expect(sentQty()).toEqual([11, 12, 12]);
  });
});

it("Save goes at once while a question is out, and its late answer is not written", async () => {
  qty("11");
  await asked(1);
  expect(save()).toBeEnabled();
  fireEvent.click(save());
  await waitFor(() => expect(patch).toHaveBeenCalled());
  await reply(0, answer(11, 999, 1));
  await quiet();
  expect(shown()).toEqual(STORED);
  expect(questions()).toHaveLength(1);
});

it("a Save inside the quiet time asks no question beside it", async () => {
  qty("11");
  fireEvent.click(save());
  await quiet();
  expect(patch).toHaveBeenCalledTimes(1);
  expect(questions()).toHaveLength(0);
});

it("an answer that comes after Edit was left is not shown when it opens again", async () => {
  qty("11");
  await asked(1);
  fireEvent.click(screen.getByRole("button", { name: /^cancel$/i }));
  await reply(0, answer(11, 999, 1));
  await edit();
  expect(shown()).toEqual(STORED);
  await quiet();
  expect(shown()).toEqual(STORED);
  expect(questions()).toHaveLength(1);
});

it("a return typed alone asks too, for no lines; thrown away, the stored total is back", async () => {
  const returns = await screen.findByRole("button", { name: /^returns$/i });
  fireEvent.click(returns);
  const pieces = await screen.findByLabelText(/^pieces$/i);
  await quiet();
  expect(questions()).toHaveLength(0);
  fireEvent.change(pieces, { target: { value: "3" } });
  await asked(1);
  expect(questions()[0][1]).toMatchObject({ items: [], replaceAll: false, ackSentRevert: true });
  await reply(0, answer(10, 100, 9));
  expect(shown()).toEqual(all("$109.00", "$104.00", "$100.00"));
  fireEvent.click(returns);
  fireEvent.click(await screen.findByRole("button", { name: /discard return/i }));
  await waitFor(() => expect(shown()).toEqual(STORED));
});

describe("figuresLine: which of the answer's lines a row shows", () => {
  const line = (id: string, productId: string | null, subtotal: number) => ({
    ...{ id, productId, subtotal, qty: 1, freeUnits: 0, unitPrice: subtotal },
  });
  const rows = [
    { id: "li-1", productId: "p1" },
    { id: "new-a", productId: "p1" },
    { id: "new-b", productId: "p1" },
    { id: "new-c", productId: "" },
  ];
  const lines = [line("li-1", "p1", 1), line("x", "p1", 2), line("y", "p1", 3), line("z", null, 4)];
  const amounts = (of: typeof lines) =>
    rows.map((r) => figuresLine({ ...ELEVEN, lines: of }, rows, r)?.subtotal);

  it("by id, then added lines by product and place", () => {
    expect(amounts(lines)).toEqual([1, 2, 3, 4]);
  });
  it("a row the save leaves out (taken off, or added with 0) takes no place", () => {
    const [off, zero, kept] = [
      { id: "li-1", productId: "p1", qty: 10, cancelled: true },
      { id: "new-0", productId: "p1", qty: 0, isNew: true, cancelled: false },
      { id: "new-a", productId: "p1", qty: 2, isNew: true, cancelled: false },
    ];
    const got = { ...ELEVEN, lines: [line("x", "p1", 7)] };
    expect([off, zero, kept].map((r) => figuresLine(got, [off, zero, kept], r)?.subtotal)).toEqual([
      undefined,
      undefined,
      7,
    ]);
  });
  it("a portal save names every line anew: all by product and place", () => {
    const anew = lines.map((l, i) => ({ ...l, id: `gone-${i}` }));
    expect(amounts(anew)).toEqual([1, 2, 3, 4]);
  });
  it("none when their number differs, so no row shows another's money", () => {
    expect(amounts(lines.filter((l) => l.id !== "x"))).toEqual([1, undefined, undefined, 4]);
  });
});
