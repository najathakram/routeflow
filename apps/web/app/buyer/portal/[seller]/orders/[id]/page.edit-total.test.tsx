import * as React from "react";
import { readFileSync } from "fs";
import { join } from "path";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import BuyerOrderDetailPage from "./page";

/** W-3129: the order edit shows what the server says Save stores. The answers here are mocks; the route proves the money. */
const post = jest.fn();
const patch = jest.fn();
let mockOrder: unknown;
jest.mock("next/navigation", () => ({
  useParams: () => ({ seller: "acme", id: "ord-1" }),
  useRouter: () => ({ push: jest.fn() }),
}));
jest.mock("@/lib/buyer-auth-context", () => ({
  ...jest.requireActual("@/lib/buyer-auth-context"),
  useBuyerAuth: () => ({ isLoading: false }),
}));
jest.mock("@/lib/api/buyer-capabilities", () => ({
  useBuyerSellerCapabilities: () => ({ data: { fleet: true }, isLoading: false }),
}));
jest.mock("@/lib/buyer-api-client", () => ({
  ...jest.requireActual("@/lib/buyer-api-client"),
  buyerApiClient: {
    get: () => new Promise(() => undefined),
    post: (...a: unknown[]) => post(...a),
    patch: (...a: unknown[]) => patch(...a),
  },
}));
jest.mock("@/lib/api/buyer", () => ({
  ...jest.requireActual("@/lib/api/buyer"),
  useBuyerOrder: () => ({ data: mockOrder, isLoading: false, refetch: jest.fn() }),
  useBuyerProducts: () => ({
    data: { data: [{ id: "p-9", name: "Acme Soda", unit: "each", buyerPrice: 70 }] },
  }),
}));

const line = (id: string, productId: string, qty: number, price: number, free = 0, over = {}) => ({
  ...{ id, productId, qty, unitPrice: price, subtotal: (qty - free) * price, status: "PENDING" },
  ...{ priceType: "STANDARD", originalPrice: null, notes: null, deliveredQty: 0 },
  ...{ boxes: null, pieces: null, promoFreeUnits: free, categoryTaxAmount: 0 },
  ...{ product: { id: productId, name: `Acme ${id}`, unit: "each", unitsPerBox: null }, ...over },
});
const order = (lineItems: ReturnType<typeof line>[]) => {
  const subtotal = lineItems.reduce((n, l) => n + l.subtotal, 0);
  return {
    ...{ id: "ord-1", orderNumber: "ORD-1", status: "PENDING", createdAt: "2026-12-01T12:00:00Z" },
    ...{ subtotal, tax: 0, discountAmount: 0, total: subtotal, revisionNumber: 3 },
    ...{ lineItems, invoices: [], changeRequests: [], routeRun: null, fulfillPath: "ROUTE" },
    editWindow: { editable: true, editableUntil: null, closedReason: null },
  };
};
type Answered = [
  productId: string | null,
  qty: number,
  subtotal: number,
  freeUnits?: number,
  unitPrice?: number,
];
/** The route's answer. A customer's save gives every line a new id. */
const answer = (...lines: Answered[]) => {
  const subtotal = lines.reduce((n, l) => n + l[2], 0);
  return {
    ...{ subtotal, tax: 5, categoryTax: 0, shippingFee: 0, discount: 0, total: subtotal + 5 },
    lines: lines.map(([productId, qty, amount, freeUnits = 0, unitPrice], i) => ({
      ...{ id: `new-${i}`, productId, qty, subtotal: amount, freeUnits, unitPrice },
    })),
  };
};

const QUESTION = "/buyer/orders/ord-1/items/total";
/** Each question waits here until the test answers it. */
let waiting: { resolve: (r: unknown) => void; reject: (e: unknown) => void }[] = [];
const reply = (n: number, data: unknown) => act(async () => waiting[n]?.resolve({ data }));
const asked = (n: number) => waitFor(() => expect(waiting).toHaveLength(n));
const quiet = () => act(() => new Promise((r) => setTimeout(r, 450)));

const qty = (n: number, value: string) =>
  fireEvent.change(screen.getAllByRole("spinbutton")[n], { target: { value } });
const press = (name: RegExp | string) => fireEvent.click(screen.getByRole("button", { name }));
const edit = () => press(/edit items/i);
const save = () => screen.getByRole("button", { name: /save changes/i });
const tile = (name: string) =>
  within(screen.getByTestId("order-summary")).getByText(name).nextElementSibling!;
const total = () => tile("Total");
const tiles = () => ["Subtotal", "Tax", "Discount", "Total"].map((t) => tile(t).textContent);
const cells = (n: number) =>
  within(screen.getAllByRole("spinbutton")[n].closest("tr")!).getAllByRole("cell");
/** The total, then each row's amount with its free units. */
const shown = () => [
  total().textContent,
  ...screen.queryAllByRole("spinbutton").map((_, n) => {
    const free = /\d+ free/.exec(cells(n)[0].textContent!)?.[0];
    return cells(n).at(-1)!.textContent + (free ? ` ${free}` : "");
  }),
];
const WHY = "The new total can't be shown right now. You can still save your changes.";

const open = (...lines: ReturnType<typeof line>[]) => {
  mockOrder = order(lines);
  renderWithProviders(<BuyerOrderDetailPage />);
  edit();
};
const addSoda = async () => {
  fireEvent.change(screen.getByPlaceholderText(/search products to add/i), {
    target: { value: "soda" },
  });
  fireEvent.click(await screen.findByRole("button", { name: /Acme Soda/ }));
};

beforeEach(() => {
  jest.clearAllMocks();
  waiting = [];
  post.mockImplementation(
    () => new Promise((resolve, reject) => waiting.push({ resolve, reject })),
  );
  patch.mockResolvedValue({ data: {} });
});

type Case = {
  what: string;
  lines: ReturnType<typeof line>[];
  change: () => unknown;
  answers: ReturnType<typeof answer>;
  want: string[];
};
const TWO = [line("A", "p-1", 3, 60, 2), line("B", "p-1", 3, 60)];
it.each<Case>([
  {
    what: "3 to 6 at 60.00, the deal running: 2 free",
    lines: [line("A", "p-1", 3, 60, 1)],
    change: () => qty(0, "6"),
    answers: answer(["p-1", 6, 240, 2]),
    want: ["$245.00", "$240.00 2 free"],
  },
  {
    what: "R-5516: an added product, remembered price above the list",
    lines: [line("A", "p-1", 1, 10)],
    change: async () => {
      await addSoda();
      qty(1, "3");
    },
    answers: answer(["p-1", 1, 10], ["p-9", 3, 210]),
    want: ["$225.00", "$10.00", "$210.00"],
  },
  {
    what: "R-5516: an agreed price that earned 1 free, the deal ended",
    lines: [line("A", "p-1", 3, 55, 1)],
    change: () => qty(0, "6"),
    answers: answer(["p-1", 6, 275, 1]),
    want: ["$280.00", "$275.00 1 free"],
  },
  {
    what: "R-5515: two lines of one product, 300.00 together",
    lines: TWO,
    change: () => qty(1, "4"),
    answers: answer(["p-1", 3, 60, 2], ["p-1", 4, 240]),
    want: ["$305.00", "$60.00 2 free", "$240.00"],
  },
  {
    what: "the first of two lines taken off: the other shows its own",
    lines: TWO,
    change: () => press("Remove Acme A"),
    answers: answer(["p-1", 3, 120, 1]),
    want: ["$125.00", "$120.00 1 free"],
  },
  {
    what: "the server put two lines together: no row shows another's money",
    lines: TWO,
    change: () => qty(1, "4"),
    answers: answer(["p-1", 7, 300, 2]),
    want: ["$305.00", "—", "—"],
  },
  {
    what: "an unlisted line in the answer moves no row",
    lines: [line("A", "p-1", 1, 10), line("B", "p-2", 1, 20)],
    change: () => qty(1, "2"),
    answers: answer([null, 1, 7], ["p-1", 1, 10], ["p-2", 2, 40]),
    want: ["$62.00", "$10.00", "$40.00"],
  },
  {
    what: "a row whose price isn't shown keeps its dash, whatever the answer",
    lines: [line("A", "p-1", 1, 0)],
    change: () => qty(0, "2"),
    answers: answer(["p-1", 2, 40, 0, 20]),
    want: ["$45.00", "—"],
  },
])("$what", async ({ lines, change, answers, want }) => {
  open(...lines);
  await change();
  await quiet();
  await reply(0, answers);
  expect(shown()).toEqual(want);
  expect(total().firstElementChild).toHaveAttribute("aria-busy", "false");
  expect(screen.queryByText(WHY)).toBeNull();
});

it("nothing changed, or changed back: the stored figures, no question", async () => {
  open(line("A", "p-1", 3, 60, 1));
  qty(0, "4");
  qty(0, "3");
  await quiet();
  expect(shown()).toEqual(["$120.00", "$120.00 1 free"]);
  expect(post).not.toHaveBeenCalled();
});

it("waiting: the old figures, dimmed; an answer for older lines is dropped", async () => {
  open(line("A", "p-1", 3, 60));
  qty(0, "4");
  expect(shown()).toEqual(["$180.00", "$180.00"]);
  expect(total().firstElementChild).toHaveAttribute("aria-busy", "true");
  // the price can change with the answer too
  expect(cells(0)[2]).toHaveTextContent("$60.00");
  expect(cells(0)[2]).toHaveAttribute("aria-busy", "true");
  await asked(1);
  qty(0, "5");
  await reply(0, answer(["p-1", 4, 999]));
  expect(shown()).toEqual(["$180.00", "$180.00"]);
  await asked(2);
  await reply(1, answer(["p-1", 5, 300]));
  expect(shown()).toEqual(["$305.00", "$300.00"]);
});

it.each([400, 403, 409, 429, 503, undefined])(
  "refused or failed (%s): a dash, one line, Save on",
  async (status) => {
    open(line("A", "p-1", 3, 60, 1));
    qty(0, "4");
    await quiet();
    await act(async () =>
      waiting[0]?.reject(status ? { response: { status, data: {} } } : new Error("off")),
    );
    await quiet();
    expect(shown()).toEqual(["—", "—"]);
    expect(cells(0)[2]).toHaveTextContent("—");
    expect(tiles()).toEqual(["—", "—", "—", "—"]);
    expect(screen.getAllByText(WHY)).toHaveLength(1);
    expect(save()).toBeEnabled();
    qty(0, "5"); // the next question is out: the dash keeps its line
    expect(screen.getAllByText(WHY)).toHaveLength(1);
  },
);

it("asks with the save's own body; the answered price is shown and never sent", async () => {
  open(line("A", "p-1", 3, 60));
  await addSoda();
  qty(0, "12");
  await asked(1);
  await reply(0, answer(["p-1", 12, 660, 0, 55], ["p-9", 1, 70, 0, 70]));
  expect(cells(0)[2]).toHaveTextContent("$55.00");
  fireEvent.click(save());
  await waitFor(() => expect(patch).toHaveBeenCalled());
  expect(post.mock.calls).toEqual([[QUESTION, patch.mock.calls[0][1]]]);
  expect(patch.mock.calls[0]).toEqual([
    "/buyer/orders/ord-1/items",
    {
      items: [
        { productId: "p-1", qty: 12, orderItemId: "A" },
        { productId: "p-9", qty: 1 },
      ],
      namesLines: true,
      expectedRevisionNumber: 3,
    },
  ]);
});

it("an answer that comes after Edit was left is not shown", async () => {
  open(line("A", "p-1", 3, 60));
  qty(0, "4");
  await asked(1);
  press(/discard changes/i);
  await reply(0, answer(["p-1", 4, 999]));
  expect(shown()).toEqual(["$180.00"]);
  edit();
  await quiet();
  expect(shown()).toEqual(["$180.00", "$180.00"]);
  expect(post).toHaveBeenCalledTimes(1);
});

it("the tiles show the answer; a discount of 0 reads $0.00", async () => {
  open(line("A", "p-1", 3, 60));
  expect(tiles()).toEqual(["$180.00", "$0.00", "$0.00", "$180.00"]);
  qty(0, "4");
  await asked(1);
  await reply(0, answer(["p-1", 4, 240]));
  expect(tiles()).toEqual(["$240.00", "$5.00", "$0.00", "$245.00"]);
  qty(0, "5");
  await asked(2);
  await reply(1, { ...answer(["p-1", 5, 300]), discount: 10 });
  expect(tiles()).toEqual(["$300.00", "$5.00", "-$10.00", "$305.00"]);
});

const summary = () => screen.getByTestId("order-summary");
/** Every tile before Total, added up. */
const sum = () =>
  [...summary().querySelectorAll("dt")]
    .filter((dt) => dt.textContent !== "Total")
    .reduce((n, dt) => n + Number(dt.nextElementSibling!.textContent!.replace("$", "")), 0);

it("Shipping has a tile; the tiles add up to the total before and during an edit", async () => {
  mockOrder = {
    ...order([line("A", "p-1", 3, 60, 0, { categoryTaxAmount: 2 })]),
    ...{ tax: 4, discountAmount: "10.00", shippingFee: "7.50", total: 183.5 },
  };
  renderWithProviders(<BuyerOrderDetailPage />);
  const labels = () => [...summary().querySelectorAll("dt")].map((dt) => dt.textContent);
  const all = ["Subtotal", "Tax", "Other taxes and fees", "Discount", "Shipping", "Total"];
  expect(labels()).toEqual(all);
  expect(tile("Shipping")).toHaveTextContent("$7.50");
  expect([sum(), total().textContent]).toEqual([183.5, "$183.50"]);
  edit();
  qty(0, "4");
  await asked(1);
  const more = { categoryTax: 3, discount: 10, shippingFee: 7.5, total: 245.5 };
  await reply(0, { ...answer(["p-1", 4, 240]), ...more });
  expect(labels()).toEqual(all);
  expect([sum(), total().textContent]).toEqual([245.5, "$245.50"]);
});

it.each([
  ["0", { shippingFee: "0" }],
  ["missing, from an API older than the page", {}],
])("a fee that is %s: no Shipping tile, before or during an edit", async (_what, fee) => {
  mockOrder = { ...order([line("A", "p-1", 3, 60)]), ...fee };
  renderWithProviders(<BuyerOrderDetailPage />);
  const plain = () => {
    expect(summary()).not.toHaveTextContent(/Shipping|undefined|NaN/);
    return [sum(), total().textContent];
  };
  expect(plain()).toEqual([180, "$180.00"]);
  edit();
  qty(0, "4");
  await asked(1);
  await reply(0, answer(["p-1", 4, 240]));
  expect(plain()).toEqual([245, "$245.00"]);
});

it("an answer after a failure brings the figures back", async () => {
  open(line("A", "p-1", 3, 60));
  qty(0, "4");
  await asked(1);
  await act(async () => waiting[0]!.reject(new Error("off")));
  expect(shown()).toEqual(["—", "—"]);
  qty(0, "5");
  await asked(2);
  await reply(1, answer(["p-1", 5, 300]));
  expect(shown()).toEqual(["$305.00", "$300.00"]);
  expect(cells(0)[2]).toHaveTextContent("$60.00");
  expect(screen.queryByText(WHY)).toBeNull();
});

it.each(["", "0"])("a count typed as '%s' is 1, asked and saved as 1", async (typed) => {
  open(line("A", "p-1", 3, 60));
  qty(0, typed);
  expect(screen.getByRole("spinbutton")).toHaveValue(1);
  await asked(1);
  await reply(0, answer(["p-1", 1, 60]));
  expect(shown()).toEqual(["$65.00", "$60.00"]);
  fireEvent.click(save());
  await waitFor(() => expect(patch).toHaveBeenCalled());
  expect(patch.mock.calls[0][1].items).toEqual([{ productId: "p-1", qty: 1, orderItemId: "A" }]);
  expect(post.mock.calls[0][1]).toEqual(patch.mock.calls[0][1]);
});

it("an added product: a dash until its amount is answered, asked and saved as 1", async () => {
  open(line("A", "p-1", 3, 60));
  await addSoda();
  expect(shown()).toEqual(["$180.00", "$180.00", "—"]);
  await asked(1);
  await reply(0, answer(["p-1", 3, 180], ["p-9", 1, 70]));
  expect(shown()).toEqual(["$255.00", "$180.00", "$70.00"]);
  fireEvent.click(save());
  await waitFor(() => expect(patch).toHaveBeenCalled());
  expect(patch.mock.calls[0][1].items[1]).toEqual({ productId: "p-9", qty: 1 });
  expect(post.mock.calls[0][1]).toEqual(patch.mock.calls[0][1]);
});

// portal-edit-total.db.spec.ts sends these same entries to the real route and then saves them, so page and server can't
// drift apart. Read, never imported: the web image has no apps/api, and its build type checks this file.
type Row = {
  what: string;
  by: string[];
  product: { unitsPerBox: number | null; casePrice: number | null };
  line: { qty: number; unitPrice: number; promoFreeUnits: number };
  qty: number;
  answer: Record<"subtotal" | "tax" | "total", number> & {
    line: { qty: number; freeUnits: number; subtotal: number };
  };
};
const FILE = "../../../../../../../api/src/orders/portal-edit-total.bodies.json";
const rows: Row[] = JSON.parse(readFileSync(join(__dirname, FILE), "utf8"));
it.each(rows.flatMap((r) => r.by.map((by) => ({ ...r, by }))))(
  "$what, by $by: asks what the server is tested with, shows its answer",
  async ({ by, product, line: held, qty: pieces, answer: { line: got, ...head } }) => {
    const { qty: n, unitPrice, promoFreeUnits, ...over } = held;
    open(
      line("A", "p-1", n, unitPrice, promoFreeUnits, {
        ...{ ...over, changedUnitPrice: product.casePrice ?? undefined },
        product: { id: "p-1", name: "Acme A", unit: "each", unitsPerBox: product.unitsPerBox },
      }),
    );
    const [minus, plus] = within(cells(0)[1]).getAllByRole("button");
    if (by === "+") fireEvent.click(plus!);
    else if (by === "-") fireEvent.click(minus!);
    else qty(0, by);
    await asked(1);
    expect(post.mock.calls[0]).toEqual([
      QUESTION,
      {
        items: [{ productId: "p-1", qty: pieces, orderItemId: "A" }],
        namesLines: true,
        expectedRevisionNumber: 3,
      },
    ]);
    const rest = { categoryTax: 0, shippingFee: 0, discount: 0 };
    await reply(0, { ...head, ...rest, lines: [{ id: "new", productId: "p-1", ...got }] });
    const free = got.freeUnits ? ` ${got.freeUnits} free` : "";
    expect(shown()).toEqual([`$${head.total.toFixed(2)}`, `$${got.subtotal.toFixed(2)}${free}`]);
    expect(tile("Tax")).toHaveTextContent(`$${head.tax.toFixed(2)}`);
  },
);
