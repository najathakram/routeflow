import * as React from "react";
import { readFileSync } from "fs";
import { join } from "path";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import BuyerOrderDetailPage from "./page";

/**
 * W-3129: the order edit shows what the server says Save stores. The money is proven by the rows of the shared table at
 * the end, whose bodies and answers portal-edit-total.db.spec.ts runs on the real routes. The other answers are made up.
 */
const post = jest.fn();
const patch = jest.fn();
let mockOrder: unknown;
/** Today's pack of the product that can be added. */
let mockPack: number | null = null;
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
    data: {
      data: [{ id: "p-9", name: "Acme Soda", unit: "each", buyerPrice: 70, unitsPerBox: mockPack }],
    },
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
    lines: lines.map(
      ([productId, qty, amount, freeUnits = 0, unitPrice = amount / (qty - freeUnits)], i) => ({
        ...{ id: `new-${i}`, productId, qty, subtotal: amount, freeUnits, unitPrice },
      }),
    ),
  };
};

const QUESTION = "/buyer/orders/ord-1/items/total";
const LIMIT = { timeout: 10_000 };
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
/** What a customer can see of it: text that only keeps its place is left out. */
const seen = (el: Element | null) => {
  const copy = el?.cloneNode(true) as Element | undefined;
  copy?.querySelectorAll(".invisible").forEach((e) => e.remove());
  return copy?.textContent;
};
/** The total, then each row's amount with its free units. */
const shown = () => [
  total().textContent,
  ...screen.queryAllByRole("spinbutton").map((_, n) => {
    const free = /\d+ free/.exec(seen(cells(n)[0])!)?.[0];
    return seen(cells(n).at(-1)!) + (free ? ` ${free}` : "");
  }),
];
const WHY = "The new total can't be shown right now. You can still try to save your changes.";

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
  mockPack = null;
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
    what: "the server put two lines together: no row shows another's money",
    lines: TWO,
    change: () => qty(1, "4"),
    answers: answer(["p-1", 7, 300, 2]),
    want: ["$305.00", "—", "—"],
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
    // the server's own answer when a question waited 4 s for a place
    const data = status === 503 ? { code: "LOCK_UNAVAILABLE" } : {};
    const fail = (n: number) =>
      act(async () =>
        waiting[n]?.reject(status ? { response: { status, data } } : new Error("off")),
      );
    await fail(0);
    if (status === 429 || status === 503) {
      // a busy server is asked once more after 2 s; until then the old figures stay, dimmed
      expect(shown()).toEqual(["$120.00", "$120.00 1 free"]);
      expect(total().firstElementChild).toHaveAttribute("aria-busy", "true");
      expect(save()).toBeEnabled();
      await waitFor(() => expect(waiting).toHaveLength(2), { timeout: 3_000 });
      expect(post.mock.calls[1]).toEqual(post.mock.calls[0]);
      await fail(1);
    }
    const questions = waiting.length;
    await act(() => new Promise((r) => setTimeout(r, 2_200)));
    expect(waiting).toHaveLength(questions); // and never again for the same lines
    expect(shown()).toEqual(["—", "—"]);
    expect(cells(0)[2]).toHaveTextContent("—");
    expect(tiles()).toEqual(["—", "—", "—", "—"]);
    expect(screen.getAllByText(WHY)).toHaveLength(1);
    expect(save()).toBeEnabled();
    qty(0, "5"); // the next question is out: the dash keeps its line
    expect(screen.getAllByText(WHY)).toHaveLength(1);
  },
);

it("a failure moves no row: a price's line keeps its place with a dash, the message is last", async () => {
  open(line("A", "p-1", 3, 60, 1), line("B", "p-2", 2, 5), line("C", "p-3", 1, 0));
  const prices = () => [0, 1, 2].map((n) => seen(cells(n)[0].querySelector("p")));
  expect(prices()).toEqual(["$60.00 each", "$5.00 each", undefined]);
  qty(0, "4");
  await asked(1);
  await act(async () => waiting[0].reject(new Error("off")));
  // the third row's price is hidden from this customer: no line, before or after
  expect(prices()).toEqual(["— each", "— each", undefined]);
  // unseen, the old words still take their place, so a row is as high as before
  expect(within(cells(0)[0]).getByText("$60.00")).toHaveClass("invisible");
  expect(within(cells(0)[0]).getByText("1 free")).toHaveClass("invisible");
  expect(within(cells(0).at(-1)!).getByText("$120.00")).toHaveClass("invisible");
  expect(cells(2).at(-1)!.querySelector(".invisible")).toBeNull();
  const search = screen.getByPlaceholderText(/search products to add/i);
  for (const above of [...screen.getAllByRole("row"), search])
    expect(
      above.compareDocumentPosition(screen.getByText(WHY)) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
});

it("a failure after an answer: the dash keeps the room of the last figures shown, until Discard", async () => {
  open(line("A", "p-1", 3, 60, 1));
  const kept = () =>
    [...cells(0)[0].querySelectorAll(".invisible"), cells(0).at(-1)!.querySelector(".invisible")]
      .map((e) => e?.textContent)
      .join(", ");
  const fail = (n: number) => act(async () => waiting[n].reject(new Error("off")));
  qty(0, "20");
  await asked(1);
  await reply(0, answer(["p-1", 20, 21600, 2, 1200]));
  expect(shown()).toEqual(["$21,605.00", "$21,600.00 2 free"]);
  qty(0, "21");
  await asked(2);
  await fail(1);
  expect(shown()).toEqual(["—", "—"]);
  expect(kept()).toBe("2 free, $1,200.00, $21,600.00");
  qty(0, "22"); // and a second failure in a row
  await asked(3);
  await fail(2);
  expect(kept()).toBe("2 free, $1,200.00, $21,600.00");
  press(/discard changes/i);
  edit();
  qty(0, "4");
  await asked(4);
  await fail(3);
  expect(kept()).toBe("1 free, $60.00, $120.00");
});

it("no answer in 10 s: a dash and the line, not a dimmed old total", async () => {
  // as axios does: a request with a time limit fails when it is over; one without never ends
  post.mockImplementation(
    (_url: string, _body: unknown, config?: { timeout?: number }) =>
      new Promise((_resolve, reject) => {
        if (config?.timeout) setTimeout(() => reject(new Error("timeout")), config.timeout);
      }),
  );
  open(line("A", "p-1", 3, 60));
  jest.useFakeTimers();
  try {
    qty(0, "4");
    await act(() => jest.advanceTimersByTimeAsync(10_400));
    expect(shown()).toEqual(["—", "—"]);
    expect(screen.getByText(WHY)).toBeInTheDocument();
    expect(save()).toBeEnabled();
  } finally {
    jest.useRealTimers();
  }
});

it("asks with the save's own body; the answered price is shown and never sent", async () => {
  open(line("A", "p-1", 3, 60));
  await addSoda();
  qty(0, "12");
  await asked(1);
  await reply(0, answer(["p-1", 12, 660, 0, 55], ["p-9", 1, 70, 0, 70]));
  expect(cells(0)[2]).toHaveTextContent("$55.00");
  fireEvent.click(save());
  await waitFor(() => expect(patch).toHaveBeenCalled());
  expect(post.mock.calls).toEqual([[QUESTION, patch.mock.calls[0][1], LIMIT]]);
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

it.each([
  ["answered: the answer stays", "yes", ["$240.00", "$5.00", "$0.00", "$245.00"]],
  ["not answered yet: the old one stays dimmed", "", ["$180.00", "$0.00", "$0.00", "$180.00"]],
  ["it could not be told: a dash", "failed", ["—", "—", "—", "—"]],
])("after Save, until the order is read again, %s", async (_what, answered, want) => {
  mockOrder = order([line("A", "p-1", 3, 60)]);
  const { rerender } = renderWithProviders(<BuyerOrderDetailPage />);
  edit();
  qty(0, "4");
  await asked(1);
  if (answered === "yes") await reply(0, answer(["p-1", 4, 240]));
  if (answered === "failed") await act(async () => waiting[0].reject(new Error("off")));
  fireEvent.click(save());
  expect(await screen.findByText("Changes saved")).toBeInTheDocument();
  expect(screen.queryByRole("spinbutton")).toBeNull();
  expect(screen.queryByText(WHY)).toBeNull();
  expect(tiles()).toEqual(want);
  expect(total().firstElementChild).toHaveAttribute("aria-busy", String(!answered));
  // the read lands, a little different from the answer
  mockOrder = { ...order([line("new-0", "p-1", 4, 60)]), tax: 6, total: 246, revisionNumber: 4 };
  rerender(<BuyerOrderDetailPage />);
  expect(tiles()).toEqual(["$240.00", "$6.00", "$0.00", "$246.00"]);
  expect(total().firstElementChild).toHaveAttribute("aria-busy", "false");
  // and the next edit starts from it; leaving it brings it back
  edit();
  qty(0, "5");
  expect(total()).toHaveTextContent("$246.00");
  press(/discard changes/i);
  expect(total()).toHaveTextContent("$246.00");
  expect(total().firstElementChild).toHaveAttribute("aria-busy", "false");
});

it("the order is read again while Edit is open: the edit, its answer and its revision stay", async () => {
  mockOrder = order([line("A", "p-1", 3, 60)]);
  const { rerender } = renderWithProviders(<BuyerOrderDetailPage />);
  edit();
  qty(0, "4");
  await asked(1);
  await reply(0, answer(["p-1", 4, 240]));
  mockOrder = { ...order([line("B", "p-1", 9, 60)]), revisionNumber: 4 };
  rerender(<BuyerOrderDetailPage />);
  await quiet();
  expect(shown()).toEqual(["$245.00", "$240.00"]);
  expect(post).toHaveBeenCalledTimes(1);
  fireEvent.click(save());
  await waitFor(() => expect(patch).toHaveBeenCalled());
  // the server refuses it as stale: nobody else's change is written over
  expect(patch.mock.calls[0][1]).toEqual(post.mock.calls[0][1]);
  expect(patch.mock.calls[0][1].expectedRevisionNumber).toBe(3);
});

it("the order is read again while an edit is untouched: a row's amount stays that of its count", async () => {
  mockOrder = order([line("A", "p-1", 3, 60)]);
  const { rerender } = renderWithProviders(<BuyerOrderDetailPage />);
  edit();
  mockOrder = { ...order([line("A", "p-1", 5, 70, 1)]), revisionNumber: 4 };
  rerender(<BuyerOrderDetailPage />);
  // the tiles follow the order; the row is still the one Edit was opened with
  expect(shown()).toEqual(["$280.00", "$180.00"]);
  expect(cells(0)[2]).toHaveTextContent("$60.00");
  qty(0, "4");
  await asked(1);
  await reply(0, answer(["p-1", 4, 240]));
  expect(shown()).toEqual(["$245.00", "$240.00"]);
  qty(0, "3");
  expect(shown()).toEqual(["$280.00", "$180.00"]);
  press(/discard changes/i);
  edit();
  expect(screen.getByRole("spinbutton")).toHaveValue(5);
  expect(shown()).toEqual(["$280.00", "$280.00 1 free"]);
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

it("W-3453: a discount above the goods shows what counts of it, so the tiles add up", () => {
  const less = { ...order([line("A", "p-1", 8, 10)]), discountAmount: "100.00", total: 0 };
  mockOrder = less;
  renderWithProviders(<BuyerOrderDetailPage />);
  expect(tiles()).toEqual(["$80.00", "$0.00", "-$80.00", "$0.00"]);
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

it("a tile only the last answer had stays after a failure, with a dash", async () => {
  open(line("A", "p-1", 3, 60));
  await addSoda();
  await asked(1);
  const more = { categoryTax: 3, shippingFee: 7.5, total: 265.5 };
  await reply(0, { ...answer(["p-1", 3, 180], ["p-9", 1, 70]), ...more });
  const labels = () => [...summary().querySelectorAll("dt")].map((dt) => dt.textContent);
  const all = ["Subtotal", "Tax", "Other taxes and fees", "Discount", "Shipping", "Total"];
  expect(labels()).toEqual(all);
  qty(0, "4");
  await asked(2);
  await act(async () => waiting[1].reject(new Error("off")));
  expect(labels()).toEqual(all);
  expect(all.map((t) => tile(t).textContent)).toEqual(all.map(() => "—"));
  press(/discard changes/i);
  expect(labels()).toEqual(["Subtotal", "Tax", "Discount", "Total"]);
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

// One table for page and server. Here the real question and the real Save must both be the row's `sends`, whole;
// portal-edit-total.db.spec.ts sends that very body to the routes and stores the answer shown here.
// Read, never imported: the web image has no apps/api, and its build type checks this file.
type Heads = Record<
  "subtotal" | "tax" | "categoryTax" | "shippingFee" | "discount" | "total",
  number
>;
type Row = {
  what: string;
  /** Ways to make the change. A step is `row:count`, `row:+`, `row:-`, `row:remove` or `add`. */
  by: string[][];
  products: Record<string, { unitsPerBox: number | null }>;
  order: Heads;
  lines: { id: string; productId: string | null }[];
  sends: object;
  untouched?: object;
  answer: Heads & {
    lines: ({ productId: string | null } & Record<
      "qty" | "freeUnits" | "unitPrice" | "subtotal",
      number
    >)[];
  };
};
const FILE = "../../../../../../../api/src/orders/portal-edit-total.bodies.json";
const ROWS: Row[] = JSON.parse(readFileSync(join(__dirname, FILE), "utf8"));

const openRow = ({ order: { discount, categoryTax: _levy, ...head }, lines, products }: Row) => {
  mockPack = products["p-9"]?.unitsPerBox ?? null;
  mockOrder = {
    ...{ ...order([]), ...head, discountAmount: discount, revisionNumber: 0 },
    lineItems: lines.map((l) => ({
      ...line(l.id, "", 0, 0),
      ...l,
      product: l.productId && {
        ...{ id: l.productId, name: `Acme ${l.id} cola`, unit: "each" },
        unitsPerBox: products[l.productId]!.unitsPerBox,
      },
    })),
  };
  renderWithProviders(<BuyerOrderDetailPage />);
  expect(sum()).toBeCloseTo(head.total, 2);
  edit();
};
const take = async (step: string) => {
  if (step === "add") return addSoda();
  const [row, how] = [Number(step.split(":")[0]) - 1, step.split(":")[1]!];
  const [minus, plus] = within(cells(row)[1]).getAllByRole("button");
  if (how === "+") fireEvent.click(plus!);
  else if (how === "-") fireEvent.click(minus!);
  else if (how === "remove") press(`Remove Acme line-${row + 1} cola`);
  else qty(row, how);
};
const saved = async () => {
  fireEvent.click(save());
  await waitFor(() => expect(patch).toHaveBeenCalled());
  return patch.mock.calls;
};

it.each(ROWS.flatMap((row) => row.by.map((steps) => ({ what: row.what, steps, row }))))(
  "$what, by $steps: the question and Save send the row's body; its answer is shown",
  async ({ steps, row }) => {
    openRow(row);
    for (const step of steps) await take(step);
    await quiet();
    expect(post.mock.calls).toEqual([[QUESTION, row.sends, LIMIT]]);
    const { lines, ...head } = row.answer;
    await reply(0, { ...head, lines: lines.map((l, i) => ({ ...l, id: `new-${i}` })) });
    const mine = lines.filter((l) => l.productId); // an unlisted line has no row to edit
    expect(shown()).toEqual([
      `$${head.total.toFixed(2)}`,
      ...mine.map((l) => `$${l.subtotal.toFixed(2)}${l.freeUnits ? ` ${l.freeUnits} free` : ""}`),
    ]);
    mine.forEach((l, n) => expect(cells(n)[2]).toHaveTextContent(`$${l.unitPrice.toFixed(2)}`));
    expect(sum()).toBeCloseTo(head.total, 2);
    expect(await saved()).toEqual([["/buyer/orders/ord-1/items", row.sends]]);
  },
);

it.each(ROWS.filter((r) => r.untouched))(
  "$what: with nothing changed the page asks nothing, and Save sends every line's own count",
  async (row) => {
    openRow(row);
    expect(await saved()).toEqual([["/buyer/orders/ord-1/items", row.untouched]]);
    expect(post).not.toHaveBeenCalled();
  },
);
