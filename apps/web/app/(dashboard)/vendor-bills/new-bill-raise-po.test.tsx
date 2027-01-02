import * as React from "react";
import { act, fireEvent, renderWithProviders, screen, within } from "@/test-utils/render";
import { roundMoney } from "@routeflow/pricing";
import VendorBillsPage from "./page";

/** W-2994: New supplier bill can raise the purchase order for the same goods, and never ends in a refusal of it. */

let mockQuery = "tab=inventory";
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/vendor-bills",
  useSearchParams: () => new URLSearchParams(mockQuery),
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
    patch: jest.fn(async () => ({ data: {} })),
  },
}));
jest.mock("@/components/ScanInvoiceModal", () => ({ ScanInvoiceModal: () => null }));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));

const COLA = { id: "p1", name: "Acme Cola", unit: "piece", unitsPerBox: 24, pricePerUnit: "30" };
const PO = {
  id: "po1",
  poNumber: "PO-1",
  status: "SENT",
  supplier: { id: "s1", name: "Acme Supply" },
  items: [],
};
let kind: string | undefined;
let lastPrices: object[];
/** The product's cost a piece; without one no last price is filled. */
let averageCost: string | undefined;
/** What the saved bill answers besides its own fields. */
let extra: object;
let next: "save" | "duplicate" | "lose";
type Line = { productId?: string; qty: number; unitCost: number; packSize?: number };
type Body = {
  items: Line[];
  createPurchaseOrder?: boolean;
  purchaseOrderId?: string;
  notes?: string;
};
let sent: { body: Body & { allowDuplicate?: boolean }; key: string }[];

beforeEach(() => {
  jest.clearAllMocks();
  localStorage.clear();
  mockQuery = "tab=inventory";
  [kind, averageCost, lastPrices, extra, next, sent] = [undefined, undefined, [], {}, "save", []];
  mockGet.mockImplementation(async (url: string, o?: { params?: { ids?: string } }) => {
    if (url === "/inventory/suppliers") return { data: [{ id: "s1", name: "Acme Supply" }] };
    if (url === "/inventory/purchase-orders") return { data: { data: [PO] } };
    if (url === "/inventory/purchase-orders/po1") return { data: PO };
    if (url === "/products")
      return { data: { data: [{ ...COLA, averageCost, kind: o?.params?.ids && kind }] } };
    if (url === "/vendor-bills/last-prices") return { data: lastPrices };
    if (url === "/vendor-bills") return { data: { data: [], meta: { total: 0, totalPages: 1 } } };
    return { data: {} };
  });
  const refuse = (status: number, data: object) =>
    Promise.reject(Object.assign(new Error("x"), { response: { status, data } }));
  mockPost.mockImplementation((url: string, body: Body, cfg: any) => {
    if (url !== "/vendor-bills") return Promise.resolve({ data: { duplicate: null } });
    sent.push({ body, key: cfg.headers["Idempotency-Key"] });
    const now = next;
    next = "save";
    if (now === "lose") return Promise.reject(new Error("timeout"));
    if (now === "duplicate")
      return refuse(409, {
        code: "DUPLICATE_VENDOR_BILL",
        message: "m",
        duplicate: { billId: "b9", billNumber: "BILL-0012", totalOwed: 31.2, matchedBy: "number" },
      });
    // The server's own refusals of a raise.
    const bad = (l: Line) => !l.productId || !(l.qty > 0) || l.unitCost < 0;
    if (body.createPurchaseOrder && (body.purchaseOrderId || kind || body.items.some(bad)))
      return refuse(400, { message: "refused" });
    const raised = body.createPurchaseOrder && {
      purchaseOrderId: "po9",
      purchaseOrder: { id: "po9", poNumber: "PO-9", status: "DRAFT" },
    };
    const bill = { id: "b1", billNumber: "BILL-0031", status: "DRAFT", ...raised, ...extra };
    return Promise.resolve({ data: bill });
  });
});

const set = (el: Element, value: string) => fireEvent.change(el, { target: { value } });
const settled = async () => {
  for (let n = 0; n < 4; n++) await act(() => new Promise<void>((done) => setTimeout(done, 2)));
};
const press = async (d: HTMLElement, name: string | RegExp) => {
  fireEvent.click(within(d).getByRole("button", { name }));
  await settled();
};
const box = (d: HTMLElement, field: string, i: number) => d.querySelector(`#vb-${field}-${i}`)!;
const toggle = (d: HTMLElement) =>
  within(d).queryByRole("checkbox", { name: /Raise a purchase order/ }) as HTMLInputElement | null;
const flip = (d: HTMLElement) => {
  // On live there is no switch: the press then sends the plain bill.
  const t = toggle(d);
  if (t) fireEvent.click(t);
};
async function open() {
  fireEvent.click((await screen.findAllByRole("button", { name: "New bill" }))[0]);
  const d = await screen.findByRole("dialog", { name: /New supplier bill/ });
  await settled();
  return d;
}
/** Fills line `i`; `cost` null leaves what the form filled. */
async function line(d: HTMLElement, i: number, qty: number, pack: number, cost: number | null) {
  const search = within(d).getAllByPlaceholderText(/Search product/)[i];
  fireEvent.focus(search);
  set(search, "Acme");
  await settled();
  fireEvent.mouseDown(await screen.findByRole("option", { name: /Acme Cola/ }));
  fireEvent.mouseUp(document.body); // a message waits while the mouse is down
  set(box(d, "qty", i), String(qty));
  set(box(d, "pack", i), pack > 1 ? String(pack) : "");
  if (cost !== null) set(box(d, "cost", i), String(cost));
  await settled();
}
async function typed(d: HTMLElement, i: number, words: string, cost: number) {
  set(within(d).getAllByPlaceholderText(/Search product/)[i], words);
  set(box(d, "cost", i), String(cost));
  await settled();
}
async function started() {
  renderWithProviders(<VendorBillsPage />);
  const d = await open();
  set(within(d).getByLabelText("Supplier"), "s1");
  d.querySelectorAll('input[type="date"]').forEach((el) => set(el, "2026-12-27"));
  await settled();
  return d;
}
const order = (d: HTMLElement, from: string, to: string) =>
  set(within(d).getByDisplayValue(from), to);
const remove = (d: HTMLElement, i: number) =>
  fireEvent.click(box(d, "cost", i).closest(".grid")!.querySelector("button:last-of-type")!);
const total = (d: HTMLElement) => /Total: \$([\d.]+)/.exec(d.textContent!)?.[1];
/** The order the server raises from the body: pieces and worth. */
const raisedBy = ({ items, createPurchaseOrder }: Body) =>
  createPurchaseOrder
    ? `${items.reduce((n, l) => n + l.qty * (l.packSize ?? 1), 0)} pcs ${items
        .reduce((n, l) => roundMoney(n + roundMoney(l.qty * l.unitCost)), 0)
        .toFixed(2)}`
    : "none";

const NEGATIVE = "A purchase order can't hold a line with a negative price, such as a discount.";
const UNMATCHED = "Match the 1 unmatched line to a product first.";
const two = (d: HTMLElement) => line(d, 0, 2, 24, 15.6);
const more = (d: HTMLElement) => press(d, /Add Item/);

/** name, what is done, the form's total, the order raised, the switch: on, off, a reason, or gone. */
const ROWS: [string, (d: HTMLElement) => unknown, string, string, string][] = [
  ["2 cases of 24 at 15.60", async (d) => (await two(d), flip(d)), "31.20", "48 pcs 31.20", "on"],
  ["never touched", two, "31.20", "none", "off"],
  ["on, then off", async (d) => (await two(d), flip(d), flip(d)), "31.20", "none", "off"],
  [
    "a typed discount of -5.00",
    async (d) => (await two(d), flip(d), await more(d), await typed(d, 1, "Discount", -5)),
    "26.20",
    "none",
    NEGATIVE,
  ],
  [
    "a product line of -5.00",
    async (d) => (await two(d), flip(d), await more(d), await line(d, 1, 1, 1, -5)),
    "26.20",
    "none",
    NEGATIVE,
  ],
  [
    "freight without a product",
    async (d) => (await two(d), flip(d), await more(d), await typed(d, 1, "Freight", 4)),
    "35.20",
    "none",
    UNMATCHED,
  ],
  [
    "freight added and removed",
    async (d) => {
      await two(d);
      flip(d);
      await more(d);
      await typed(d, 1, "Freight", 4);
      remove(d, 1);
    },
    "31.20",
    "48 pcs 31.20",
    "on",
  ],
  [
    "10 loose pieces at 1.25",
    async (d) => (await line(d, 0, 10, 1, 1.25), flip(d)),
    "12.50",
    "10 pcs 12.50",
    "on",
  ],
  [
    "the pack changed to 12",
    async (d) => (await two(d), flip(d), set(box(d, "pack", 0), "12")),
    "31.20",
    "24 pcs 31.20",
    "on",
  ],
  [
    "two lines of one product",
    async (d) => (await two(d), flip(d), await more(d), await line(d, 1, 5, 1, 0.7)),
    "34.70",
    "53 pcs 34.70",
    "on",
  ],
  [
    "a cost with 4 decimals",
    async (d) => (await line(d, 0, 3, 24, 10.1234), flip(d)),
    "30.37",
    "72 pcs 30.37",
    "on",
  ],
  [
    "a free case",
    async (d) => (await two(d), flip(d), await more(d), await line(d, 1, 1, 24, 0)),
    "31.20",
    "72 pcs 31.20",
    "on",
  ],
  [
    "the last price, untyped",
    async (d) => (await line(d, 0, 10, 24, null), flip(d)),
    "155.00",
    "240 pcs 155.00",
    "on",
  ],
  [
    "an existing order picked",
    async (d) => (await two(d), flip(d), order(d, "No linked PO", "po1")),
    "31.20",
    "none",
    "gone",
  ],
  [
    "an order picked and taken off",
    async (d) => (await two(d), flip(d), order(d, "No linked PO", "po1"), order(d, "PO-1", "")),
    "31.20",
    "none",
    "off",
  ],
];

describe("New supplier bill raises the purchase order (W-2994)", () => {
  it.each(ROWS)("%s", async (name, steps, bill, raised, shows) => {
    if (name.startsWith("the last price")) {
      averageCost = "0.6458"; // 15.50 / 24, rounded: by itself it fills 15.4992 a case, 154.99 in all
      lastPrices = [{ productId: "p1", packSize: 24, unitCost: 15.5, billedOn: "2026-12-03" }];
    }
    const d = await started();
    await steps(d);
    await settled();
    const t = toggle(d);
    const reason = t?.disabled && within(d).queryByText(shows) ? shows : "blocked";
    const state = !t ? "gone" : t.disabled ? reason : t.checked ? "on" : "off";
    const shown = total(d);
    await press(d, "Create bill");
    expect({ sends: sent.length, shown, raised: raisedBy(sent[0].body), state }).toEqual({
      sends: 1,
      shown: bill,
      raised,
      state: shows,
    });
    if (shows !== "on") expect(sent[0].body).not.toHaveProperty("createPurchaseOrder");
    expect(sent[0].body.purchaseOrderId).toBe(shows === "gone" ? "po1" : undefined);
    expect(screen.queryByRole("dialog", { name: /New supplier bill/ })).toBeNull();
  });

  it("a picked product that is a family now: says so, and the bill saves without an order", async () => {
    kind = "FAMILY";
    const d = await started();
    await two(d);
    expect(toggle(d)).toBeDisabled();
    expect(
      within(d).getByText("Acme Cola is a product family. Pick one of its variants first."),
    ).toBeInTheDocument();
    await press(d, "Create bill");
    expect(raisedBy(sent[0].body)).toBe("none");
  });

  it("before a supplier is picked it says what is missing", async () => {
    renderWithProviders(<VendorBillsPage />);
    const d = await open();
    expect(toggle(d)).toBeDisabled();
    expect(within(d).getByText("Select a supplier first.")).toBeInTheDocument();
  });

  it("an empty form with a supplier asks for a line, not for a match", async () => {
    const d = await started();
    expect(toggle(d)).toBeDisabled();
    expect(within(d).getByText("Add at least one line first.")).toBeInTheDocument();
  });

  it("a note typed before the switch goes on is sent as the bill's own note", async () => {
    const d = await started();
    await two(d);
    set(d.querySelector("textarea")!, "Dock 3");
    flip(d);
    await press(d, "Create bill");
    expect(sent[0].body).toMatchObject({ notes: "Dock 3", createPurchaseOrder: true });
  });

  it("a quantity of 0 is asked for, as before; nothing is sent", async () => {
    const d = await started();
    await two(d);
    flip(d);
    set(box(d, "qty", 0), "0");
    await press(d, "Create bill");
    expect(within(d).getByText("Quantity must be greater than 0.")).toBeInTheDocument();
    expect(sent).toHaveLength(0);
  });

  it("comes back as it was left; Start empty turns it off", async () => {
    let d = await started();
    await two(d);
    flip(d);
    await press(d, "Cancel");
    d = await open();
    expect(toggle(d)).toBeChecked();
    await press(d, "Start empty");
    set(within(d).getByLabelText("Supplier"), "s1");
    await two(d);
    expect(toggle(d)).toBeEnabled();
    expect(toggle(d)).not.toBeChecked();
  });

  it("a copy kept before the switch existed opens with it off", async () => {
    let d = await started();
    await two(d);
    flip(d);
    await press(d, "Cancel");
    const key = Object.keys(localStorage).find((k) => k.includes("supplier-bill-draft"))!;
    const copy = JSON.parse(localStorage.getItem(key)!);
    expect(copy.data.raisePo).toBe(true);
    delete copy.data.raisePo;
    localStorage.setItem(key, JSON.stringify(copy));
    d = await open();
    expect(total(d)).toBe("31.20");
    expect(toggle(d)).toBeEnabled();
    expect(toggle(d)).not.toBeChecked();
  });

  it("Create anyway raises the order too", async () => {
    next = "duplicate";
    const d = await started();
    await two(d);
    flip(d);
    await press(d, "Create bill");
    await press(d, /Create anyway/);
    expect(sent.map((s) => raisedBy(s.body))).toEqual(["48 pcs 31.20", "48 pcs 31.20"]);
    expect(sent[1].body.allowDuplicate).toBe(true);
  });

  it("a lost answer, pressed again: the same key and the same body", async () => {
    next = "lose";
    const d = await started();
    await two(d);
    flip(d);
    await press(d, "Create bill");
    await press(d, "Create bill");
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    expect(raisedBy(sent[1].body)).toBe("48 pcs 31.20");
  });

  it("opened from an order: no switch", async () => {
    mockQuery = "tab=inventory&fromPo=po1";
    renderWithProviders(<VendorBillsPage />);
    const d = await screen.findByRole("dialog", { name: /New supplier bill/ });
    await settled();
    expect(within(d).getByText("From PO PO-1")).toBeInTheDocument();
    expect(toggle(d)).toBeNull();
  });

  const RAISED = /^Bill saved\. Draft purchase order raised/;
  const looksLike = { id: "b0", billNumber: "BILL-0012", totalOwed: 31.2 };
  it.each([
    ["the order is said", {}, RAISED, ["View bill"]],
    [
      "an earlier bill is named on the same save",
      { looksLike },
      RAISED,
      ["View bill", "View BILL-0012"],
    ],
    [
      "saved by a first try, its order sent since",
      { replayed: true, purchaseOrder: { id: "po9", poNumber: "PO-9", status: "SENT" } },
      "Bill saved. Its purchase order moves the stock, not this bill.",
      ["View bill"],
    ],
  ])("after a raise: %s", async (_, answer, said, buttons) => {
    extra = answer;
    const d = await started();
    await two(d);
    flip(d);
    await press(d, "Create bill");
    expect(screen.getByText(said)).toBeInTheDocument();
    for (const name of buttons) expect(screen.getByRole("button", { name })).toBeInTheDocument();
    expect(screen.queryAllByText(/BILL-0012/).length > 0).toBe("looksLike" in answer);
  });

  const freight = async (d: HTMLElement) => (await more(d), await typed(d, 1, "Freight", 4));
  const NONE = ` No purchase order raised (${UNMATCHED})`;
  it.each<[string, (d: HTMLElement) => unknown, string]>([
    ["on, then a freight line", async (d) => (flip(d), await freight(d)), NONE],
    ["a freight line, the switch never on", freight, ""],
    ["on, off, then a freight line", async (d) => (flip(d), flip(d), await freight(d)), ""],
  ])("the message after saving: %s", async (_, steps, more) => {
    const d = await started();
    await two(d);
    await steps(d);
    await press(d, "Create bill");
    const title = `Bill saved. Stock goes up when you mark it received.${more}`;
    expect(screen.getByText(title)).toBeInTheDocument();
  });

  it("an order a first try had raised is never denied", async () => {
    extra = {
      replayed: true,
      purchaseOrderId: "po9",
      purchaseOrder: { id: "po9", poNumber: "PO-9", status: "DRAFT" },
    };
    const d = await started();
    await two(d);
    flip(d);
    await freight(d);
    await press(d, "Create bill");
    expect(screen.getByText(RAISED)).toBeInTheDocument();
    expect(screen.queryByText(/No purchase order raised/)).toBeNull();
  });

  it.each([
    ["the same numbers, with a raised order", true, false],
    ["the same quantities only, with a raised order", true, true],
    ["the same numbers, without an order", false, false],
  ])("an earlier bill has %s", async (_, raise, costsDiffer) => {
    extra = { totalOwed: "31.20", looksLike: { ...looksLike, costsDiffer } };
    const d = await started();
    await two(d);
    if (raise) flip(d);
    await press(d, "Create bill");
    const same = costsDiffer ? "quantities" : "quantities, prices and total";
    // Voiding alone leaves the draft order, and receiving that would count the goods twice.
    const order = raise ? " and cancel its purchase order PO-9" : "";
    expect(
      screen.getByText(
        `BILL-0031 has the same ${same} as the paper scanned for BILL-0012 ($31.20). If it is the same paper, void BILL-0031${order}. If it is a new delivery, leave it.`,
      ),
    ).toBeInTheDocument();
  });

  it.each([
    ["a raise reads the orders again", true],
    ["a plain save does not", false],
  ])("%s", async (_, raise) => {
    const d = await started();
    await two(d);
    if (raise) flip(d);
    const reads = () =>
      mockGet.mock.calls.filter(([url]) => url === "/inventory/purchase-orders").length;
    const before = reads();
    await press(d, "Create bill");
    expect(reads() > before).toBe(raise);
  });
});
