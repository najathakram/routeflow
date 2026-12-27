import * as React from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Providers } from "@/app/providers";
import { seedSession } from "@/test-utils/session";
import OrderDetailPage from "./page";

/** W-3138: type a price on the order page; one question for the other flavors; Save sends only what was tapped. */
const get = jest.fn();
const patch = jest.fn();
const mockToast = jest.fn((_t?: any) => "toast-1");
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
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast, dismiss: jest.fn() }),
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: (...a: unknown[]) => get(...a),
    patch: (...a: unknown[]) => patch(...a),
    post: jest.fn(),
    delete: jest.fn(),
  },
}));

const product = (name: string, over: Record<string, unknown> = {}) => ({
  id: `p-${name}`,
  name,
  unit: "Box",
  unitsPerBox: 10,
  pricePerUnit: 13,
  parentProductId: "fam",
  parent: { name: "Cola" },
  ...over,
});
/** A stored box line of 10, two boxes, unless `over` says otherwise. */
const line = (name: string, unitPrice = 13, over: Record<string, unknown> = {}) => ({
  id: `li-${name}`,
  productId: `p-${name}`,
  product: product(name),
  qty: 20,
  boxes: 2,
  pieces: 0,
  unitsPerBox: 10,
  unitPrice,
  originalPrice: 13,
  priceType: "STANDARD",
  overrideReason: null as string | null,
  status: "PENDING",
  subtotal: unitPrice * 2,
  ...over,
});
const cases = (name: string, factor: number) =>
  line(name, 13, { unitLabel: "Case", qty: factor * 2, boxes: 2, unitsPerBox: factor });
/** Stored as a plain count of boxes, its size only on the product (or, once that changed, in `ownPack`). */
const counted = (name: string, pack: number, over: Record<string, unknown> = {}) =>
  line(name, 13, {
    qty: 2,
    boxes: null,
    pieces: null,
    unitsPerBox: null,
    product: product(name, { unitsPerBox: pack }),
    ...over,
  });

const level = (over: Record<string, unknown>) => ({
  id: "u-case",
  label: "Case",
  factorToBase: 40,
  price: "50.00",
  priceTier2: null,
  priceTier3: null,
  priceTier4: null,
  priceTier5: null,
  sortOrder: 0,
  ...over,
});

let order: Record<string, any>;
let prices: unknown;
let flags: string[];
let units: unknown[];
let catalog: unknown[];
let priceEditAllowed: boolean;
let history: unknown[];

let clock = 1_000_000;
beforeEach(() => {
  jest.clearAllMocks();
  Element.prototype.scrollIntoView = jest.fn();
  seedSession("TENANT_ADMIN");
  prices = [];
  flags = [];
  units = [];
  catalog = [];
  history = [];
  priceEditAllowed = true;
  get.mockImplementation(async (url: string) => {
    if (url === "/orders/o1") return { data: order };
    if (url === "/tenants/me/addons") return { data: { addons: [] } };
    if (url === "/billing/subscription") return { data: { flags } };
    if (url === "/customers/c1") return { data: { id: "c1", pricingTier: 1 } };
    if (url.startsWith("/customers/c1/prices")) {
      if (prices === "fails") throw Object.assign(new Error("down"), { response: { status: 500 } });
      return { data: prices };
    }
    if (url.endsWith("/price-history") && url.includes("/products/"))
      return { data: { customerId: "c1", costVisible: false, rows: history, summaries: [] } };
    if (/^\/products\/[^/]+\/units$/.test(url)) return { data: units };
    if (url === "/products") return { data: { data: catalog } };
    if (url.includes("/permissions")) return { data: { priceEditAllowed } };
    return { data: [] };
  });
  patch.mockImplementation(async () => ({ data: order }));
  jest.spyOn(Date, "now").mockImplementation(() => clock);
});
afterEach(() => {
  jest.restoreAllMocks();
  seedSession(null);
});

let page: ReturnType<typeof render>;
async function open(lineItems: unknown[], over: Record<string, unknown> = {}) {
  order = {
    id: "o1",
    orderNumber: "ORD-1",
    customerId: "c1",
    customer: { id: "c1", businessName: "Acme Retail" },
    status: "PENDING",
    fulfillPath: "ROUTE",
    urgent: false,
    editWindow: { editable: true },
    cancelBlockedReason: null,
    revisionNumber: 1,
    subtotal: 0,
    tax: 0,
    total: 0,
    lineItems,
    ...over,
  };
  const user = userEvent.setup();
  page = render(
    <Providers>
      <OrderDetailPage />
    </Providers>,
  );
  if (order.status !== "DRAFT")
    await user.click(await screen.findByRole("button", { name: /^edit items$/i }));
  await screen.findByTestId("edit-bar-total");
  if (prices !== "fails") await waitFor(() => expect(scanBox()).toBeEnabled());
  return user;
}
type User = ReturnType<typeof userEvent.setup>;
const scanBox = () => screen.getByPlaceholderText(/scan barcode or type name/i);
const row = (name: string) => document.querySelector<HTMLElement>(`[data-line-id="li-${name}"]`)!;
const rate = (at: HTMLElement) =>
  within(at).getByRole<HTMLInputElement>("textbox", { name: /^Price/ });
const values = () =>
  screen.getAllByRole<HTMLInputElement>("textbox", { name: /^Price/ }).map((r) => r.value);
const settle = () => act(() => new Promise((r) => setTimeout(r, 0)));
async function type(user: User, at: HTMLElement, price: string, name: RegExp = /^Price/) {
  await user.click(within(at).getByRole("textbox", { name }));
  await user.keyboard(price);
  await user.tab();
  await settle();
}
const offer = () => screen.queryByRole("button", { name: /^Make / });
const undo = () => screen.queryByRole("button", { name: /^Undo:/ });
/** Press, then wait for the cursor to reach the scan box, so no key can run ahead of it. */
const tap = async (user: User, name: string | RegExp) => {
  clock += 700;
  await user.click(screen.getByRole("button", { name }));
  await waitFor(() => expect(scanBox()).toHaveFocus());
};
const UNDO = /^Undo:/;
const press = (user: User, name: RegExp = /^Save (changes|draft)$/i) =>
  user.click(screen.getByRole("button", { name }));
const sentItems = () => patch.mock.calls.at(-1)![1].items;
const save = async (user: User) => {
  const n = patch.mock.calls.length;
  await press(user);
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(n + 1));
  return sentItems();
};
/** What typing this price by hand sends for a stored box line. */
const byHand = (name: string, unitPrice: number) => ({
  id: `li-${name}`,
  action: "UPDATE",
  qty: 20,
  boxes: 2,
  pieces: 0,
  unitPrice,
  overrideReason: undefined,
});
const pricesSent = async (user: User) =>
  (await save(user)).map((i: any) => [i.id ?? i.productId, i.unitPrice]);

it("one question, one tap: four flavors go out at 12.00 in one save, each as if typed by hand", async () => {
  const user = await open([line("Lime"), line("Mango"), line("Peach"), line("Grape")]);
  await type(user, row("Lime"), "12");
  expect(values()).toEqual(["12.00", "13.00", "13.00", "13.00"]); // nothing moves by itself
  expect(screen.getByText("The other 3 flavors are still $13.00.")).toBeInTheDocument();
  await tap(user, "Make the other 3 $12.00");
  expect(values()).toEqual(Array(4).fill("12.00"));
  expect(await save(user)).toEqual(["Lime", "Mango", "Peach", "Grape"].map((n) => byHand(n, 12)));
  expect(patch).toHaveBeenCalledTimes(1);
});

it("without the tap only the typed line is sent", async () => {
  const user = await open([line("Lime"), line("Mango")]);
  await type(user, row("Lime"), "12");
  expect(offer()).toBeInTheDocument();
  expect(await save(user)).toEqual([byHand("Lime", 12)]);
});

it("a line at another price stays and is named, a customer's own price too", async () => {
  prices = [{ productId: "p-Peach", pricingTier: 2 }];
  const user = await open([
    line("Lime"),
    line("Mango"),
    line("Peach", 9),
    line("Grape", 11, { priceType: "MANUAL" }),
  ]);
  await type(user, row("Lime"), "12");
  expect(screen.getByText(/2 flavors keep their own prices\./)).toBeInTheDocument();
  await tap(user, "Make it $12.00 too");
  expect(values()).toEqual(["12.00", "12.00", "9.00", "11.00"]);
  expect(await save(user)).toEqual([byHand("Lime", 12), byHand("Mango", 12)]);
});

describe("a price never crosses to another size", () => {
  it("a box of 10 and a box of 20", async () => {
    const user = await open([counted("Lime", 10), counted("Mango", 10), counted("Peach", 20)]);
    await type(user, row("Lime"), "12");
    expect(screen.getByText(/The boxes of 20 stay as they are\./)).toBeInTheDocument();
    await tap(user, "Make it $12.00 too");
    expect(values()).toEqual(["12.00", "12.00", "13.00"]);
  });

  it("sold in boxes of 10 before the product went to 20: it goes with the boxes of 10", async () => {
    const user = await open([
      counted("Lime", 20, { ownPack: 10 }),
      counted("Mango", 10),
      counted("Peach", 20),
    ]);
    await type(user, row("Lime"), "12");
    await tap(user, "Make it $12.00 too");
    expect(values()).toEqual(["12.00", "12.00", "13.00"]);
  });

  it("loose pieces typed on it are priced by today's box of 20: it leaves the boxes of 10", async () => {
    const user = await open([
      counted("Lime", 20, { ownPack: 10 }),
      counted("Mango", 10),
      counted("Peach", 20),
    ]);
    await user.click(within(row("Lime")).getByRole("button", { name: /add extra pieces/ }));
    const boxes = within(row("Lime")).getAllByRole("spinbutton");
    fireEvent.change(boxes[1], { target: { value: "5" } });
    await type(user, row("Mango"), "12");
    expect(offer()).not.toBeInTheDocument();
    await type(user, row("Peach"), "24");
    await tap(user, "Make it $24.00 too");
    expect(values()).toEqual(["24.00", "12.00", "24.00"]);
  });

  it("a box sold by the Piece still holds the box price, so it goes with the boxes", async () => {
    flags = ["flag.units_v1"];
    units = [{ ...level({}), factorToBase: 40 }];
    const user = await open([line("Lime"), line("Mango")]);
    const picker = await within(row("Mango")).findByRole("combobox", { name: /Sell .* by/ });
    const piece = [...picker.querySelectorAll("option")].find((o) =>
      /^(piece|each)/i.test(o.text),
    )!;
    await user.selectOptions(picker, piece);
    await type(user, row("Lime"), "12");
    await tap(user, "Make it $12.00 too");
    expect(values()).toEqual(["12.00", "12.00"]);
  });

  it("a Case of 2, a Case of 4 and a box", async () => {
    const user = await open([cases("Lime", 2), cases("Mango", 2), cases("Peach", 4), line("Kiwi")]);
    await type(user, row("Lime"), "12");
    await tap(user, "Make it $12.00 too");
    expect(values()).toEqual(["12.00", "12.00", "13.00", "13.00"]);
  });
});

it("tap and Undo send nothing for the moved line, and its reason is back", async () => {
  const deal = { priceType: "MANUAL", overrideReason: "opening deal" };
  const user = await open([line("Lime"), line("Mango", 13, deal)]);
  await type(user, row("Lime"), "12");
  await tap(user, "Make it $12.00 too");
  expect(within(row("Mango")).queryByDisplayValue("opening deal")).not.toBeInTheDocument();
  await tap(user, UNDO);
  expect(values()).toEqual(["12.00", "13.00"]);
  expect(await save(user)).toEqual([byHand("Lime", 12)]);
});

it("Make, Undo, Make again: only the Undo sentence, not that the earlier prices are back", async () => {
  const user = await open([line("Lime"), line("Mango")]);
  await type(user, row("Lime"), "12");
  await tap(user, "Make it $12.00 too");
  await tap(user, UNDO);
  await tap(user, "Make it $12.00 too");
  expect(values()).toEqual(["12.00", "12.00"]);
  expect(screen.getByText("You set 1 Cola flavor to $12.00.")).toBeInTheDocument();
  expect(screen.queryByText("The earlier prices are back.")).not.toBeInTheDocument();
  await tap(user, UNDO);
  expect(values()).toEqual(["12.00", "13.00"]);
});

it("Undo leaves a price typed after the tap", async () => {
  const user = await open([line("Lime"), line("Mango"), line("Peach")]);
  await type(user, row("Lime"), "12");
  await tap(user, "Make the other 2 $12.00");
  await type(user, row("Mango"), "12.5");
  await tap(user, UNDO);
  expect(values()).toEqual(["12.00", "12.50", "13.00"]);
});

it("after Reload over a colleague's 12.50 there is no Undo and no old question", async () => {
  const user = await open([line("Lime"), line("Mango"), line("Peach")]);
  await type(user, row("Lime"), "12");
  await tap(user, "Make the other 2 $12.00");
  patch.mockRejectedValueOnce({
    response: { status: 409, data: { code: "ORDER_REVISION_STALE", message: "stale" } },
  });
  order = {
    ...order,
    revisionNumber: 2,
    lineItems: [line("Lime"), line("Mango", 12.5), line("Peach")],
  };
  await press(user);
  await user.click(await screen.findByRole("button", { name: "Reload" }));
  await waitFor(() => expect(values()).toEqual(["12.00", "12.50", "12.00"]));
  expect(undo()).not.toBeInTheDocument();
  expect(offer()).not.toBeInTheDocument();
  expect(await pricesSent(user)).toEqual([
    ["li-Lime", 12],
    ["li-Peach", 12],
  ]);
});

/** Pick a product in the list under the scan box. */
async function add(user: User, name: string) {
  await user.type(scanBox(), name);
  fireEvent.mouseDown(await screen.findByRole("button", { name: new RegExp(`Cola - ${name}`) }));
  await settle();
}
const variant = (name: string, over: Record<string, unknown> = {}) =>
  product(name, { kind: "VARIANT", variantName: name, isActive: true, ...over });

it("a flavor added at its own list price joins the open question, with the range shown", async () => {
  catalog = [variant("Kiwi", { pricePerUnit: 14 })];
  const user = await open([line("Lime"), line("Mango")]);
  await type(user, row("Lime"), "12");
  await add(user, "Kiwi");
  expect(
    screen.getByText("You set $12.00 for this family. 2 flavors are $13.00 to $14.00."),
  ).toBeInTheDocument();
  await tap(user, "Make the 2 $12.00");
  expect(values()).toEqual(["12.00", "12.00", "12.00"]);
  expect(await pricesSent(user)).toEqual([
    ["li-Lime", 12],
    ["li-Mango", 12],
    ["p-Kiwi", 12],
  ]);
});

describe("a flavor added while its units load", () => {
  it("starts on a Case: it never takes the box price", async () => {
    flags = ["flag.units_v1"];
    units = [level({ isDefaultSelling: true })];
    catalog = [variant("Kiwi")];
    const user = await open([line("Lime"), line("Mango")]);
    await type(user, row("Lime"), "12");
    await add(user, "Kiwi");
    await waitFor(() => expect(values()).toEqual(["12.00", "13.00", "50.00"]));
    await tap(user, "Make it $12.00 too");
    expect(values()).toEqual(["12.00", "12.00", "50.00"]);
  });

  it("has units but starts on the box: it joins", async () => {
    flags = ["flag.units_v1"];
    units = [level({ isDefaultSelling: false })];
    catalog = [variant("Kiwi")];
    const user = await open([line("Lime"), line("Mango")]);
    await type(user, row("Lime"), "12");
    await add(user, "Kiwi");
    await tap(user, "Make the 2 $12.00");
    expect(values()).toEqual(["12.00", "12.00", "12.00"]);
  });
});

it("a substitute from the family is asked, and is no part of it once undone", async () => {
  catalog = [variant("Kiwi")];
  const user = await open([line("Lime"), line("Mango", 11)]);
  await type(user, row("Lime"), "12");
  expect(offer()).not.toBeInTheDocument();
  await user.click(within(row("Mango")).getByRole("button", { name: "Substitute" }));
  await user.click(await screen.findByRole("button", { name: /Cola - Kiwi/ }));
  await settle();
  expect(offer()).toBeInTheDocument();
  await user.click(within(row("Mango")).getByRole("button", { name: "Undo" }));
  await settle();
  expect(offer()).not.toBeInTheDocument();
  expect(values()).toEqual(["12.00", "11.00"]);
});

it("a line removed and put back asks nothing new and keeps its price", async () => {
  const user = await open([line("Lime"), line("Mango", 11), line("Peach")]);
  await type(user, row("Lime"), "12");
  await tap(user, "Make it $12.00 too");
  await user.click(within(row("Mango")).getByTitle(/^Remove /));
  const removed = mockToast.mock.calls.map((c) => c[0]).find((t) => /removed/i.test(t.title));
  act(() => removed.action.onClick());
  await settle();
  expect(offer()).not.toBeInTheDocument();
  expect(values()).toEqual(["12.00", "11.00", "12.00"]);
});

it("a line struck as not available, a custom item and a line of another family never move", async () => {
  const user = await open([
    line("Lime"),
    line("Mango"),
    line("Peach"),
    line("Salt", 13, { product: product("Salt", { parentProductId: null, parent: null }) }),
    line("Fee", 13, { productId: null, product: null, name: "Fee", boxes: null, pieces: null }),
  ]);
  await user.click(within(row("Mango")).getByRole("button", { name: "Not available" }));
  await type(user, row("Lime"), "12");
  await tap(user, "Make it $12.00 too");
  await user.click(within(row("Mango")).getByRole("button", { name: "Undo" }));
  expect(values()).toEqual(["12.00", "13.00", "12.00", "13.00", "13.00"]);
});

it("a delivered line that is locked never moves; one that can be corrected sends a price and no quantity", async () => {
  const out = { status: "DELIVERED", deliveredQty: 20 };
  const user = await open(
    [
      line("Lime"),
      line("Mango", 13, { ...out, lineEditMode: "CORRECT" }),
      line("Peach", 13, { ...out, lineEditMode: "LOCKED" }),
    ],
    { status: "PARTIALLY_DELIVERED" },
  );
  await type(user, row("Lime"), "12");
  await tap(user, "Make it $12.00 too");
  expect(await save(user)).toEqual([
    byHand("Lime", 12),
    { id: "li-Mango", action: "UPDATE", unitPrice: 12, overrideReason: undefined },
  ]);
});

describe("the other ways to set a price", () => {
  it("an amount off asks", async () => {
    const user = await open([line("Lime"), line("Mango")]);
    await type(user, row("Lime"), "1", /off/);
    await tap(user, "Make it $12.00 too");
    expect(values()).toEqual(["12.00", "12.00"]);
  });

  it("an amount off above the price is refused and asks nothing", async () => {
    catalog = [variant("Kiwi", { pricePerUnit: 14 })];
    const user = await open([line("Lime"), line("Mango")]);
    await add(user, "Kiwi");
    await type(user, row("Lime"), "50", /off/);
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(offer()).not.toBeInTheDocument();
    expect(values()).toEqual(["13.00", "13.00", "14.00"]);
  });

  it("'Use this price' from the history asks at once", async () => {
    history = [
      {
        date: "2026-09-20T00:00:00.000Z",
        source: "INVOICE",
        unitPrice: 12,
        unitLabel: "case",
        unitsPerBox: 10,
        qty: 2,
        boxes: 2,
        pieces: 0,
        avgCostAtSale: null,
        priceType: null,
      },
    ];
    const user = await open([line("Lime"), line("Mango")]);
    await user.click(within(row("Lime")).getByRole("button", { name: "Price history" }));
    await user.click((await screen.findAllByRole("button", { name: /use/i }))[0]);
    await settle();
    await tap(user, "Make it $12.00 too");
    expect(values()).toEqual(["12.00", "12.00"]);
  });
});

it.each([
  ["the price right is missing", () => ((priceEditAllowed = false), seedSession("OPERATOR"))],
  ["the customer's prices could not be read", () => (prices = "fails")],
])("no question while %s", async (_, given) => {
  given();
  const user = await open([line("Lime"), line("Mango")]);
  await type(user, row("Lime"), "12");
  expect(offer()).not.toBeInTheDocument();
});

it("Save draft and Publish send the same lines", async () => {
  const bodies: unknown[] = [];
  for (const button of [/^Save draft$/i, /publish/i]) {
    const user = await open([line("Lime"), line("Mango")], { status: "DRAFT" });
    await type(user, row("Lime"), "12");
    await tap(user, "Make it $12.00 too");
    patch.mockClear();
    await press(user, button);
    await waitFor(() => expect(patch).toHaveBeenCalled());
    bodies.push(patch.mock.calls[0][1].items);
    page.unmount();
  }
  expect(bodies[0]).toEqual([byHand("Lime", 12), byHand("Mango", 12)]);
  expect(bodies[1]).toEqual(bodies[0]);
});

it("an order whose invoice was sent asks before it saves, and sends the family once", async () => {
  const user = await open([line("Lime"), line("Mango")], { editRevertsSentInvoices: ["INV-1"] });
  await type(user, row("Lime"), "12");
  await tap(user, "Make it $12.00 too");
  await press(user);
  expect(patch).not.toHaveBeenCalled();
  await user.click(await screen.findByRole("button", { name: "Edit anyway" }));
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
  expect(sentItems()).toEqual([byHand("Lime", 12), byHand("Mango", 12)]);
});

it("a returned or credited line is not asked, does not ask, and is named", async () => {
  const user = await open([line("Lime"), line("Mango"), line("Peach")], {
    creditedLineIds: ["li-Mango"],
  });
  await type(user, row("Mango"), "12");
  expect(offer()).not.toBeInTheDocument();
  await type(user, row("Lime"), "11");
  expect(
    screen.getByText(
      "One other flavor is still $13.00. Mango was credited or returned, so it stays at $12.00.",
    ),
  ).toBeInTheDocument();
  await tap(user, "Make it $11.00 too");
  expect(values()).toEqual(["11.00", "12.00", "11.00"]);
});

it("Escape in a price box, on the sentence and on the button drops no price", async () => {
  const user = await open([line("Lime"), line("Mango")]);
  await user.click(rate(row("Lime")));
  await user.keyboard("12{Escape}");
  expect(values()).toEqual(["12.00", "13.00"].map((v, i) => (i ? v : "12")));
  await user.tab();
  await settle();
  act(() => offer()!.focus());
  await user.keyboard("{Escape}");
  await tap(user, "Make it $12.00 too");
  await user.keyboard("{Escape}");
  expect(values()).toEqual(["12.00", "12.00"]);
  expect(await pricesSent(user)).toEqual([
    ["li-Lime", 12],
    ["li-Mango", 12],
  ]);
});

it("both price boxes of a line say which line they belong to", async () => {
  await open([line("Lime"), cases("Mango", 2)]);
  const names = screen.getAllByRole("textbox", { name: /^(Price|\$ off)/ });
  expect(names.map((el) => el.getAttribute("aria-label"))).toEqual([
    "Price per Box, Cola - Lime",
    "$ off / unit, Cola - Lime",
    "Price per Case, Cola - Mango",
    "$ off / unit, Cola - Mango",
  ]);
});

it("a scan after the press goes to the scan box, and changes no price", async () => {
  const user = await open([line("Lime"), line("Mango")]);
  await type(user, row("Lime"), "12");
  await tap(user, "Make it $12.00 too");
  await user.keyboard("123");
  expect(scanBox()).toHaveValue("123");
  expect(values()).toEqual(["12.00", "12.00"]);
});

it("a second plain save after a refused one sends the same lines", async () => {
  patch.mockRejectedValueOnce({ response: { status: 400, data: { code: "REFUSED" } } });
  const user = await open([line("Lime"), line("Mango")]);
  await type(user, row("Lime"), "12");
  await tap(user, "Make it $12.00 too");
  const first = await save(user);
  await settle();
  expect(await save(user)).toEqual(first);
});
