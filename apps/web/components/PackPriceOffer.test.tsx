import * as React from "react";
import { readFileSync } from "node:fs";
import path from "node:path";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { usePackPriceOffer } from "./PackPriceOffer";

/** W-3404 H1-H5: the message after a new box size. The real hook, toast and product save; only the network is made up. */
// jsdom has no pointer capture, and the toast asks for it on every press.
Element.prototype.hasPointerCapture = () => false;

const get = jest.fn();
const patch = jest.fn();
let rights: () => Promise<{ data: unknown }>;
let product: Record<string, unknown>;
let orders: () => Promise<{ data: unknown }>;
let billing: () => Promise<{ data: unknown }>;

jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: (...a: unknown[]) => get(...a),
    patch: (...a: unknown[]) => patch(...a),
  },
}));

const line = (extra: object) => ({ data: { data: [{ isActive: false, items: [extra] }] } });
const NONE = { unit: "each", unitsPerBox: null };
const OFFER = "Widget: $15.00 now counts for a box of 5.";
const SUM = "If $15.00 is the price of one piece, a box of 5 is $75.00.";
const BY_HAND = "Change the tier prices the same way.";
const back = jest.fn();
const onUsed = jest.fn(() => back);

type Call = Parameters<ReturnType<typeof usePackPriceOffer>>;
let sizeSaved: (...a: Call) => Promise<void>;
function Screen() {
  sizeSaved = usePackPriceOffer();
  return null;
}
const open = () => renderWithProviders(<Screen />);
const save = (size: number | null = 5, was: Call[1] = NONE, extra: object = {}) =>
  React.act(() => sizeSaved("p1", was, { unitsPerBox: size, ...extra }, onUsed));
const bodies = () => patch.mock.calls.map((c) => c[1]);
const buttons = () => screen.queryAllByRole("button", { name: /^Use / });

beforeEach(() => {
  jest.clearAllMocks();
  rights = () => Promise.resolve({ data: { groups: ["PRICING"] } });
  product = {
    id: "p1",
    name: "Widget",
    kind: "STANDARD",
    unit: "each",
    unitsPerBox: 5,
    pricePerUnit: "15.00",
    priceTier2: "13.00",
    priceTier3: "12.50",
    priceTier4: "12.00",
    priceTier5: "11.00",
  };
  orders = () => Promise.resolve({ data: { data: [] } });
  billing = () => Promise.resolve({ data: { flags: [] } });
  patch.mockResolvedValue({ data: { id: "p1" } });
  get.mockImplementation((url: string) =>
    url === "/products/p1"
      ? Promise.resolve({ data: product })
      : url === "/order-templates"
        ? orders()
        : url === "/billing/subscription"
          ? billing()
          : url === "/users/me/permissions"
            ? rights()
            : Promise.reject(new Error(`unmocked ${url}`)),
  );
});

describe("usePackPriceOffer", () => {
  it("H1: the tap sends the five figures and expectedUnitsPerBox, nothing else; Undo sends the old ones", async () => {
    const user = userEvent.setup();
    open();
    await save();
    expect(screen.getByText(OFFER)).toBeInTheDocument();
    expect(screen.getByText(`${SUM} The tier prices change the same way.`)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Use $75.00 a box" }));

    expect(await screen.findByText("Widget: a box of 5 is now $75.00.")).toBeInTheDocument();
    expect(screen.queryByText(OFFER)).toBeNull();
    const forth = {
      pricePerUnit: "75.00",
      priceTier2: "65.00",
      priceTier3: "62.50",
      priceTier4: "60.00",
      priceTier5: "55.00",
      expectedUnitsPerBox: 5,
    };
    const old = {
      pricePerUnit: "15.00",
      priceTier2: "13.00",
      priceTier3: "12.50",
      priceTier4: "12.00",
      priceTier5: "11.00",
      expectedUnitsPerBox: 5,
    };
    expect(bodies()).toEqual([forth]);
    expect(onUsed).toHaveBeenCalledWith(old, forth);
    expect(back).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Undo" }));

    await waitFor(() => expect(back).toHaveBeenCalledTimes(1));
    expect(bodies()).toEqual([forth, old]);
  });

  it("H1: a tap that failed brings the message back; one refused as stale doesn't", async () => {
    const user = userEvent.setup();
    open();
    await save();
    patch.mockRejectedValueOnce(new Error("network"));
    await user.click(buttons()[0]);
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(OFFER)).toBeInTheDocument();

    patch.mockRejectedValueOnce({
      response: { status: 409, data: { code: "PRODUCT_PACK_STALE" } },
    });
    await user.click(buttons()[0]);
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
    await React.act(async () => {});
    expect(screen.queryByText(OFFER)).toBeNull();
    expect(onUsed).not.toHaveBeenCalled();
  });

  const QTY = "Change the quantity before the price.";
  it("H2: on a standing order, paused too: the quantity sentence, no button", async () => {
    orders = () => Promise.resolve(line({ productId: "p1", unitLabel: null }));
    open();
    await save();
    expect(
      screen.getByText(
        `${SUM} ${BY_HAND} It is on a standing order, and that quantity now counts boxes too. ${QTY}`,
      ),
    ).toBeInTheDocument();
    expect(buttons()).toHaveLength(0);
  });

  it.each([
    [6, "boxes of 6"],
    [null, "pieces"],
  ])("H2: a size of 5 becomes %s: the standing quantity counts %s", async (size, counts) => {
    orders = () => Promise.resolve(line({ productId: "p1" }));
    product.unitsPerBox = size;
    open();
    await save(size, { unit: "each", unitsPerBox: 5 });
    expect(screen.getByText(new RegExp(`that quantity now counts ${counts} too\\.`))).toBeVisible();
    expect(buttons()).toHaveLength(0);
  });

  it.each([
    ["a line in its own unit", { productId: "p1", unitLabel: "piece" }],
    ["another product's line", { productId: "p2", unitLabel: null }],
  ])("H2: a standing order with %s: button", async (_name, item) => {
    orders = () => Promise.resolve(line(item));
    open();
    await save();
    expect(buttons()).toHaveLength(1);
  });

  it("H2: standing orders can't be read: no button, and nothing claimed", async () => {
    orders = () => Promise.reject(new Error("403"));
    open();
    await save();
    expect(
      screen.getByText(
        `${SUM} ${BY_HAND} If it is on a standing order, check that quantity before you change the price.`,
      ),
    ).toBeInTheDocument();
    expect(buttons()).toHaveLength(0);
  });

  it.each([
    ["on", () => Promise.resolve({ data: { flags: ["flag.units_prices_v2"] } })],
    ["not known", () => Promise.reject(new Error("network"))],
  ])("H3: the units and prices switch is %s: words only", async (_name, answer) => {
    billing = answer;
    open();
    await save();
    expect(
      screen.getByText(`${SUM} ${BY_HAND} Check customers' own prices too.`),
    ).toBeInTheDocument();
    expect(buttons()).toHaveLength(0);
  });

  it.each([
    ["a family", () => (product.kind = "FAMILY")],
    ["no price rights", () => (rights = () => Promise.resolve({ data: { groups: ["ORDERS"] } }))],
    ["price rights that couldn't be read", () => (rights = () => Promise.reject(new Error("500")))],
  ])("H3: %s: words only", async (_name, set) => {
    set();
    open();
    await save();
    expect(screen.getByText(`${SUM} ${BY_HAND}`)).toBeInTheDocument();
    expect(buttons()).toHaveLength(0);
  });

  it("H4: a second size replaces the first message", async () => {
    open();
    await save();
    product.unitsPerBox = 6;
    await save(6, { unit: "each", unitsPerBox: 5 });
    expect(screen.queryByText(OFFER)).toBeNull();
    expect(screen.getAllByText(/now counts for/)).toHaveLength(1);
    expect(buttons()).toHaveLength(1);
  });

  it("H4: the first save's slower read shows nothing after the second", async () => {
    open();
    let late = (_: { data: unknown }) => {};
    get.mockImplementationOnce(() => new Promise((r) => (late = r)));
    let first: Promise<void> = Promise.resolve();
    React.act(() => void (first = sizeSaved("p1", NONE, { unitsPerBox: 5 })));
    const old = { ...product };
    product.unitsPerBox = 6;
    await save(6, { unit: "each", unitsPerBox: 5 });
    await React.act(async () => {
      late({ data: old });
      await first;
    });
    expect(screen.getAllByText(/now counts for/)).toHaveLength(1);
    expect(screen.getByText("Widget: $15.00 now counts for a box of 6.")).toBeInTheDocument();
  });

  it("H5: a save that carried a price, or no new size, or a product that can't be read: no message", async () => {
    open();
    await save(5, NONE, { pricePerUnit: "75.00" });
    await save(5, { unit: "each", unitsPerBox: 5 });
    expect(get).not.toHaveBeenCalledWith("/products/p1");
    get.mockImplementation(() => Promise.reject(new Error("network")));
    await save();
    expect(screen.queryByText(/now counts for/)).toBeNull();
  });

  it("pin: every screen that saves a box size through usePackReadingSave makes the offer", () => {
    const dir = path.join(__dirname, "../app/(dashboard)/products");
    for (const file of ["page.tsx", "[id]/page.tsx"]) {
      const src = readFileSync(path.join(dir, file), "utf8");
      expect(src).toContain("usePackReadingSave(updateProduct)");
      expect(src).toMatch(/void offerBoxPrice\(/);
    }
  });
});
