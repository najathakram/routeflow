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
/** Stored as a plain count of boxes, its size only on the product. */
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
let priceEditAllowed: boolean | "fails";
let history: unknown[];
let tier: number;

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
  tier = 1;
  priceEditAllowed = true;
  get.mockImplementation(async (url: string) => {
    if (url === "/orders/o1") return { data: order };
    if (url === "/tenants/me/addons") return { data: { addons: [] } };
    if (url === "/billing/subscription") return { data: { flags } };
    if (url === "/customers/c1") return { data: { id: "c1", pricingTier: tier } };
    if (url.startsWith("/customers/c1/prices")) {
      if (prices === "fails") throw Object.assign(new Error("down"), { response: { status: 500 } });
      return { data: prices };
    }
    if (url.endsWith("/price-history") && url.includes("/products/"))
      return { data: { customerId: "c1", costVisible: false, rows: history, summaries: [] } };
    if (/^\/products\/[^/]+\/units$/.test(url)) return { data: units };
    if (url === "/products") return { data: { data: catalog } };
    if (url.includes("/permissions")) {
      if (priceEditAllowed === "fails")
        throw Object.assign(new Error("down"), { response: { status: 500 } });
      return { data: { priceEditAllowed } };
    }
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

  /** Lime is saved without a size: its boxes may have been smaller when 13.00 was agreed. */
  describe("typed on a line that holds no size", () => {
    const kiwi = (pricePerUnit: number) => [variant("Kiwi", { unitsPerBox: 20, pricePerUnit })];

    it("a flavor added at another list price is not asked", async () => {
      catalog = kiwi(26);
      const user = await open([counted("Lime", 20)]);
      await type(user, row("Lime"), "12");
      await add(user, "Kiwi");
      expect(values()).toEqual(["12.00", "26.00"]);
      expect(offer()).not.toBeInTheDocument();
      expect(await pricesSent(user)).toEqual([
        ["li-Lime", 12],
        ["p-Kiwi", undefined],
      ]);
    });

    it("a line substituted at another list price is not asked", async () => {
      catalog = kiwi(26);
      const user = await open([counted("Lime", 20), line("Mango", 11)]);
      await user.click(within(row("Mango")).getByRole("button", { name: "Substitute" }));
      await user.click(await screen.findByRole("button", { name: /Cola - Kiwi/ }));
      await type(user, row("Lime"), "12");
      expect(values()).toEqual(["12.00", "26.00"]);
      expect(offer()).not.toBeInTheDocument();
    });

    it("a flavor added at the same list price is asked", async () => {
      catalog = kiwi(13);
      const user = await open([counted("Lime", 20)]);
      await type(user, row("Lime"), "12");
      await add(user, "Kiwi");
      expect(screen.getByText(/1 flavor is still \$13\.00\./)).toBeInTheDocument();
      await tap(user, /^Make /);
      expect(values()).toEqual(["12.00", "12.00"]);
    });

    it("the other way round, the saved line is not asked", async () => {
      catalog = kiwi(26);
      const user = await open([counted("Lime", 20)]);
      await add(user, "Kiwi");
      const at = screen.getByText("Cola - Kiwi").closest<HTMLElement>("[data-line-id]")!;
      await type(user, at, "24");
      expect(values()).toEqual(["13.00", "24.00"]);
      expect(offer()).not.toBeInTheDocument();
    });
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

/** W-2864, W-2888: the server prices a line sent without a price at the customer's own, so a typed list price is sent. */
describe("a price equal to the list price, for a customer whose own price is lower", () => {
  /** An added line, a box of its own on the page. */
  const added = (name: string) =>
    screen.getByText(`Cola - ${name}`).closest<HTMLElement>("[data-line-id]")!;
  const swap = async (user: User, from: string, to: string) => {
    await user.click(within(row(from)).getByRole("button", { name: "Substitute" }));
    await user.click(await screen.findByRole("button", { name: new RegExp(`Cola - ${to}`) }));
    await settle();
  };
  const caseAt45 = () => {
    tier = 2;
    flags = ["flag.units_v1"];
    units = [level({ priceTier2: "45.00", isDefaultSelling: true })];
    catalog = [variant("Kiwi"), variant("Plum")];
  };

  it("an added Case, typed by hand", async () => {
    caseAt45();
    const user = await open([line("Lime")]);
    await add(user, "Kiwi");
    await waitFor(() => expect(values()).toEqual(["13.00", "45.00"]));
    await type(user, added("Kiwi"), "50");
    expect(values()).toEqual(["13.00", "50.00"]);
    expect(await pricesSent(user)).toEqual([["p-Kiwi", 50]]);
  });

  it("an added Case, by the button", async () => {
    caseAt45();
    const user = await open([line("Lime")]);
    await add(user, "Kiwi");
    await waitFor(() => expect(values()).toEqual(["13.00", "45.00"]));
    await add(user, "Plum");
    await waitFor(() => expect(values()).toEqual(["13.00", "45.00", "45.00"]));
    await type(user, added("Kiwi"), "50");
    await tap(user, "Make it $50.00 too");
    expect(values()).toEqual(["13.00", "50.00", "50.00"]);
    expect(await pricesSent(user)).toEqual([
      ["p-Kiwi", 50],
      ["p-Plum", 50],
    ]);
  });

  it("a substitute, typed by hand", async () => {
    tier = 2;
    catalog = [variant("Kiwi", { priceTier2: 11 })];
    const user = await open([line("Lime", 11)]);
    await swap(user, "Lime", "Kiwi");
    expect(values()).toEqual(["11.00"]);
    await type(user, row("Lime"), "13");
    expect(await pricesSent(user)).toEqual([["li-Lime", 13]]);
  });

  it("a substitute, by the button", async () => {
    tier = 2;
    catalog = [variant("Kiwi", { priceTier2: 11 })];
    const user = await open([line("Lime", 11), line("Mango", 11)]);
    await swap(user, "Mango", "Kiwi");
    await type(user, row("Lime"), "13");
    await tap(user, "Make it $13.00 too");
    expect(values()).toEqual(["13.00", "13.00"]);
    expect(await pricesSent(user)).toEqual([
      ["li-Lime", 13],
      ["li-Mango", 13],
    ]);
  });

  it("a saved box line changed to a Case, typed by hand at the box's old price", async () => {
    caseAt45();
    const user = await open([line("Lime")]);
    const unit = await within(row("Lime")).findByRole("combobox", { name: /Sell .* by/ });
    await user.selectOptions(unit, "Case");
    expect(values()).toEqual(["45.00"]);
    await type(user, row("Lime"), "13");
    expect(await pricesSent(user)).toEqual([["li-Lime", 13]]);
  });

  /** The server refuses the whole save for a price it may not take, so what master leaves out stays left out. */
  describe("typed without the price right: not sent, as before", () => {
    beforeEach(() => {
      priceEditAllowed = false;
      seedSession("OPERATOR");
    });

    it.each([
      ["typed at list", "50", undefined],
      ["the box emptied, back to the customer's own", "{Backspace}", 45],
    ])("an added Case, %s", async (_, keys, sent) => {
      caseAt45();
      const user = await open([line("Lime")]);
      await add(user, "Kiwi");
      await waitFor(() => expect(values()).toEqual(["13.00", "45.00"]));
      await type(user, added("Kiwi"), keys);
      expect(await pricesSent(user)).toEqual([["p-Kiwi", sent]]);
    });

    it("a substitute typed at list", async () => {
      tier = 2;
      catalog = [variant("Kiwi", { priceTier2: 11 })];
      const user = await open([line("Lime", 11)]);
      await swap(user, "Lime", "Kiwi");
      await type(user, row("Lime"), "13");
      expect(await pricesSent(user)).toEqual([["li-Lime", undefined]]);
    });

    it("a saved box line changed to a Case, typed at the box's old price, by Save draft and by Publish", async () => {
      for (const button of [/^Save draft$/i, /publish/i]) {
        caseAt45();
        const user = await open([line("Lime")], { status: "DRAFT" });
        const unit = await within(row("Lime")).findByRole("combobox", { name: /Sell .* by/ });
        await user.selectOptions(unit, "Case");
        await type(user, row("Lime"), "13");
        fireEvent.change(within(row("Lime")).getAllByRole("spinbutton")[0], {
          target: { value: "3" },
        });
        patch.mockClear();
        await press(user, button);
        await waitFor(() => expect(patch).toHaveBeenCalled());
        const [sent] = patch.mock.calls[0][1].items;
        expect(sent).toMatchObject({ id: "li-Lime", unitLabel: "Case" });
        expect(sent).not.toHaveProperty("unitPrice");
        page.unmount();
      }
    });

    it("the customer's own price typed over a stored special one is still sent: the server takes it", async () => {
      const user = await open([line("Lime", 4, { priceType: "DISCOUNTED" })]);
      await type(user, row("Lime"), "13");
      expect(await pricesSent(user)).toEqual([["li-Lime", 13]]);
    });
  });

  it("an emptied price box goes back to the customer's own price, shown and sent", async () => {
    caseAt45();
    const user = await open([line("Lime")]);
    await add(user, "Kiwi");
    await waitFor(() => expect(values()).toEqual(["13.00", "45.00"]));
    await type(user, added("Kiwi"), "40");
    await type(user, added("Kiwi"), "{Backspace}");
    expect(values()).toEqual(["13.00", "45.00"]);
    expect(await pricesSent(user)).toEqual([["p-Kiwi", 45]]);
  });

  it("an emptied price box on a substitute, too", async () => {
    tier = 2;
    catalog = [variant("Kiwi", { priceTier2: 11 })];
    const user = await open([line("Lime", 11)]);
    await swap(user, "Lime", "Kiwi");
    await type(user, row("Lime"), "{Backspace}");
    expect(values()).toEqual(["11.00"]);
    expect(await pricesSent(user)).toEqual([["li-Lime", 11]]);
  });

  it.each([
    ["emptied", "{Backspace}"],
    ["typed 0", "0"],
  ])("the amount off %s is the list price, shown and sent", async (_, keys) => {
    caseAt45();
    const user = await open([line("Lime")]);
    await add(user, "Kiwi");
    await waitFor(() => expect(values()).toEqual(["13.00", "45.00"]));
    await type(user, added("Kiwi"), keys, /off/);
    expect(values()).toEqual(["13.00", "50.00"]);
    expect(await pricesSent(user)).toEqual([["p-Kiwi", 50]]);
  });

  describe("the page can't know the price right: the server answers", () => {
    const refusal = Object.assign(new Error("no"), {
      response: { status: 403, data: { code: "PRICE_EDIT_NOT_PERMITTED" } },
    });
    const kiwiAt = async (price: string, over = {}) => {
      caseAt45();
      const user = await open([line("Lime")], over);
      await add(user, "Kiwi");
      await waitFor(() => expect(values()).toEqual(["13.00", "45.00"]));
      await type(user, added("Kiwi"), price);
      return user;
    };
    const sends = () => patch.mock.calls.map((c) => c[1].items?.map((i: any) => i.unitPrice));
    beforeEach(() => seedSession("OPERATOR"));

    it.each([
      ["the read failed, by Save", "fails" as const, /^Save draft$/i],
      ["switched off since, by Save", true, /^Save draft$/i],
      ["switched off since, by Publish", true, /publish/i],
    ])(
      "%s: a refused list price is left out and the save goes through",
      async (_, read, button) => {
        priceEditAllowed = read;
        const user = await kiwiAt("50", { status: "DRAFT" });
        patch.mockRejectedValueOnce(refusal);
        await press(user, button);
        await waitFor(() => expect(sends().slice(0, 2)).toEqual([[50], [undefined]]));
        expect(patch.mock.calls[1][1]).not.toHaveProperty("withoutPriceRight");
        await waitFor(() => expect(screen.queryByTestId("edit-bar-total")).toBeNull());
      },
    );

    it("the read failed for someone who has the right: the typed price is sent and kept", async () => {
      priceEditAllowed = "fails";
      const user = await kiwiAt("50");
      expect(await pricesSent(user)).toEqual([["p-Kiwi", 50]]);
      await waitFor(() => expect(screen.queryByTestId("edit-bar-total")).toBeNull());
      expect(patch).toHaveBeenCalledTimes(1);
    });

    it("any other typed price is refused as on master, and the edit stays open", async () => {
      const user = await kiwiAt("40");
      patch.mockRejectedValue(refusal);
      await press(user);
      await waitFor(() => expect(mockToast).toHaveBeenCalled());
      expect(new Set(sends().flat())).toEqual(new Set([40]));
      expect(values()).toEqual(["13.00", "40.00"]);
    });
  });

  it("a price nobody typed is still not sent", async () => {
    flags = ["flag.units_v1"];
    units = [level({ isDefaultSelling: true })];
    catalog = [variant("Kiwi"), variant("Plum")];
    const user = await open([line("Lime"), line("Mango")]);
    await swap(user, "Mango", "Plum");
    await add(user, "Kiwi");
    await waitFor(() => expect(values()).toEqual(["13.00", "13.00", "50.00"]));
    // through both price boxes, typing nothing
    for (const box of [rate(row("Mango")), rate(added("Kiwi"))]) {
      await user.click(box);
      await user.tab();
      await user.tab();
    }
    const items = await save(user);
    expect(items).toHaveLength(2);
    for (const i of items) expect(i).not.toHaveProperty("unitPrice");
  });
});

describe("a line that can't move is named, and why", () => {
  const out = { status: "DELIVERED", deliveredQty: 20, lineEditMode: "LOCKED" };
  const partly = { status: "PARTIALLY_DELIVERED" };
  const says = (text: string) =>
    expect(screen.getAllByRole("status").map((el) => el.textContent)).toContain(text);

  it("two delivered flavors, in the question and after the tap (R-4819)", async () => {
    const route = { ...out, lockedReason: "ROUTE" };
    const user = await open(
      [line("Lime"), line("Mango"), line("Peach", 13, route), line("Kiwi", 13, route)],
      partly,
    );
    await type(user, row("Lime"), "12");
    const stay = " Peach and Kiwi were delivered, so they stay at $13.00.";
    says(`One other flavor is still $13.00.${stay}`);
    await tap(user, "Make it $12.00 too");
    says(`You set 1 Cola flavor to $12.00.${stay}`);
    expect(await pricesSent(user)).toEqual([
      ["li-Lime", 12],
      ["li-Mango", 12],
    ]);
  });

  it("a flavor with one line delivered and one still open", async () => {
    const user = await open(
      [line("Lime"), line("Mango"), line("Mango", 13, { ...out, id: "li-Mango-2" })],
      partly,
    );
    await type(user, row("Lime"), "12");
    says("One other flavor is still $13.00. One Mango line was delivered, so it stays at $13.00.");
  });

  it("a flavor with two lines delivered and one still open counts both", async () => {
    const gone = [2, 3].map((n) => line("Mango", 13, { ...out, id: `li-Mango-${n}` }));
    const user = await open([line("Lime"), line("Mango"), ...gone], partly);
    await type(user, row("Lime"), "12");
    says("One other flavor is still $13.00. 2 Mango lines were delivered, so they stay at $13.00.");
  });

  it("delivered at two prices, and four of them by number", async () => {
    const gone = ["Peach", "Kiwi", "Plum"].map((n) => line(n, 13, out));
    const user = await open([line("Lime"), line("Mango"), ...gone, line("Grape", 14, out)], partly);
    await type(user, row("Lime"), "12");
    says("One other flavor is still $13.00. 4 flavors were delivered, so they keep their prices.");
  });

  it("delivered in another size", async () => {
    const big = line("Kiwi", 26, { ...out, unitsPerBox: 20, boxes: 1 });
    const user = await open([line("Lime"), line("Mango"), big], partly);
    await type(user, row("Lime"), "12");
    says("The other flavor is still $13.00. The boxes of 20 stay as they are.");
  });

  it("credited or returned, two of them", async () => {
    const user = await open([line("Lime"), line("Mango"), line("Peach"), line("Kiwi")], {
      creditedLineIds: ["li-Peach", "li-Kiwi"],
    });
    await type(user, row("Lime"), "12");
    says(
      "One other flavor is still $13.00. Peach and Kiwi were credited or returned, so they stay at $13.00.",
    );
  });

  it("marked not available", async () => {
    const user = await open([line("Lime"), line("Mango"), line("Peach")]);
    await user.click(within(row("Peach")).getByRole("button", { name: "Not available" }));
    await type(user, row("Lime"), "12");
    says("One other flavor is still $13.00. Peach is marked not available, so it stays at $13.00.");
  });

  it("an amount off that is still too high", async () => {
    const user = await open([line("Lime"), line("Mango"), line("Peach")]);
    await type(user, row("Peach"), "50", /off/);
    await type(user, row("Lime"), "12");
    says(
      "One other flavor is still $13.00. Peach has an amount off to fix, so it stays at $13.00.",
    );
  });

  it("a pack size that can't be read", async () => {
    const odd = line("Peach", 13, { boxes: 2, pieces: 5, unitsPerBox: null });
    const user = await open([line("Lime"), line("Mango"), odd]);
    expect(within(row("Peach")).getByText(/pack size can't be read/)).toBeInTheDocument();
    await type(user, row("Lime"), "12");
    says("One other flavor is still $13.00. Peach can't be changed here, so it stays at $13.00.");
  });

  it("a unit line whose count can't be read: a tap on it would have refused the save", async () => {
    const broken = { ...cases("Peach", 4), qty: 5, boxes: null, pieces: null }; // R-4818's line
    const user = await open([cases("Lime", 4), cases("Mango", 4), broken]);
    expect(within(row("Peach")).getByText("This line needs repair")).toBeInTheDocument();
    await type(user, row("Lime"), "12");
    says("One other flavor is still $13.00. Peach can't be changed here, so it stays at $13.00.");
    await tap(user, "Make it $12.00 too");
    expect(await pricesSent(user)).toEqual([
      ["li-Lime", 12],
      ["li-Mango", 12],
    ]);
  });

  it("sold with no box size", async () => {
    const split = { qty: 4, boxes: 0, pieces: 4, unitsPerBox: null, subtotal: 52 };
    const user = await open([line("Lime"), line("Mango"), line("Peach", 13, split)]);
    await type(user, row("Lime"), "12");
    says("One other flavor is still $13.00. Peach has no box size here, so it stays at $13.00.");
  });

  it("still waiting for its unit", async () => {
    flags = ["flag.units_v1"];
    catalog = [variant("Kiwi", { pricePerUnit: 14 })];
    const answer = get.getMockImplementation()!;
    get.mockImplementation((url: string) =>
      url === "/products/p-Kiwi/units" ? new Promise(() => {}) : answer(url),
    );
    const user = await open([line("Lime"), line("Mango")]);
    await type(user, row("Lime"), "12");
    await add(user, "Kiwi");
    says(
      "One other flavor is still $13.00. Kiwi is waiting for its unit, so it isn't included yet.",
    );
  });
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

it("W-3657: asks for flavors that are single products, with an Undo on each line", async () => {
  const loose = (flavor: string) => {
    const name = `Acme Bar 15K 5CT - ${flavor}`;
    return line(flavor, 13, {
      product: product(flavor, { name, parentProductId: null, parent: null }),
    });
  };
  const user = await open([loose("Mint"), loose("Lime"), loose("Kiwi")]);
  await type(user, row("Mint"), "12");
  expect(screen.getByText("Kiwi · Lime")).toBeInTheDocument();
  await tap(user, "Make the other 2 $12.00");
  await tap(user, "Undo Lime: back to $13.00");
  expect(offer()).not.toBeInTheDocument();
  expect(await pricesSent(user)).toEqual([
    ["li-Mint", 12],
    ["li-Kiwi", 12],
  ]);
});

it("a discount the server keeps moves (W-3670); one it would drop stays and is named; an old count of pieces is none", async () => {
  const pieces = { boxes: null, pieces: null, subtotal: 26 };
  const user = await open([
    line("Lime"),
    line("Mango", 13, pieces),
    line("Kiwi", 13, { subtotal: 16, lineDiscount: "10" }),
    line("Peach", 13, { subtotal: 16, lineDiscount: 0 }),
    line("Plum", 13, { subtotal: 3, lineDiscount: 0, promoFreeUnits: 1 }),
  ]);
  await type(user, row("Lime"), "12");
  expect(
    screen.getByText(/Peach and Plum would lose their discounts, so they stay at \$13\.00\./),
  ).toBeInTheDocument();
  await tap(user, "Make the other 2 $12.00");
  expect(await pricesSent(user)).toEqual([
    ["li-Lime", 12],
    ["li-Mango", 12],
    ["li-Kiwi", 12],
  ]);
});

it("a part box whose discount the server would drop stays and is named (W-3670)", async () => {
  const partBox = counted("Date", 10, { qty: 1.5, subtotal: 9.5, lineDiscount: 0 });
  const user = await open([line("Lime"), line("Mango"), partBox]);
  await type(user, row("Lime"), "12");
  expect(
    screen.getByText(/Date would lose its discount, so it stays at \$13\.00\./),
  ).toBeInTheDocument();
  await tap(user, "Make it $12.00 too");
  expect(values()).toEqual(["12.00", "12.00", "13.00"]);
});
