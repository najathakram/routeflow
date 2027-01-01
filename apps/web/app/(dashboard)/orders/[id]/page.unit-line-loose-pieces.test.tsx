import { readFileSync } from "fs";
import { join } from "path";
import * as React from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Providers } from "@/app/providers";
import { seedSession } from "@/test-utils/session";
import OrderDetailPage from "./page";

/**
 * W-2801 / W-2816: a delivery that came up short leaves a line of 3 Cases + 8 pcs (44 pieces at 24.00 a Case, 88.00). The
 * server keeps those 44 pieces while the unit and the count stay, so the page must say so before Save: the pieces beside the
 * unit, and every amount worked out on 44. Another count is whole Cases, on the page as on the server.
 */
const get = jest.fn();
const patch = jest.fn();
const post = jest.fn();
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
const level = (label: string, factorToBase: number, price: string) => ({
  ...{ id: `u-${label}`, label, factorToBase, price, isDefaultSelling: false, sortOrder: 0 },
  ...{ priceTier2: null, priceTier3: null, priceTier4: null, priceTier5: null },
});
let units: unknown[] = [];
jest.mock("@/lib/api/product-units", () => ({
  ...jest.requireActual("@/lib/api/product-units"),
  useUnitsEnabled: () => units.length > 0,
  useProductUnits: () => ({ data: units }),
}));

const PART = {
  id: "li-1",
  productId: "p-1",
  product: { id: "p-1", name: "Widget", unit: "ea", unitsPerBox: null, pricePerUnit: 2 },
  ...{ qty: 44, boxes: 3, pieces: 8, unitsPerBox: 12, unitLabel: "Case" as string | null },
  ...{ unitPrice: 24, originalPrice: 24, subtotal: 88, status: "PENDING" },
};
const WHOLE = { ...PART, qty: 36, pieces: 0, subtotal: 72 };
const EACH = {
  ...PART,
  ...{ qty: 5, boxes: null, pieces: null, unitsPerBox: 1, unitLabel: "Each" },
  ...{ unitPrice: 5, originalPrice: 5, subtotal: 25 },
};
const BOXED = {
  ...PART,
  ...{ unitLabel: null, product: { ...PART.product, unit: "Box", unitsPerBox: 12 } },
};
const SINGLE = { ...EACH, unitLabel: null, unitsPerBox: null };
const OTHER = { id: "p-2", name: "Tray", unit: "ea", unitsPerBox: null, pricePerUnit: "5.00" };
const CRATE = { id: "p-3", name: "Crate", unit: "Box", unitsPerBox: 6, pricePerUnit: "24.00" };
const CARTON = { ...CRATE, id: "p-4", name: "Carton", unitsPerBox: 12, pricePerUnit: "30.00" };

/** The page in edit mode. A draft opens in it; any other order by its Edit Items button. */
async function open(line: object, over: Record<string, unknown> = {}) {
  const { subtotal } = line as typeof PART;
  const order = {
    ...{ id: "o1", orderNumber: "ORD-1", customerId: "c-1", status: "DRAFT", fulfillPath: "ROUTE" },
    customer: { id: "c-1", businessName: "Acme Retail" },
    ...{ editWindow: { editable: true }, cancelBlockedReason: null, urgent: false },
    ...{ subtotal, tax: 0, total: subtotal, lineItems: [line] },
    ...over,
  };
  get.mockImplementation((url: string) => {
    if (url === "/orders/o1") return Promise.resolve({ data: order });
    return Promise.resolve({ data: url === "/products" ? { data: [OTHER, CRATE, CARTON] } : [] });
  });
  patch.mockResolvedValue({ data: order });
  render(
    <Providers>
      <OrderDetailPage />
    </Providers>,
  );
  if (order.status !== "DRAFT")
    fireEvent.click(await screen.findByRole("button", { name: /^Edit Items$/ }));
  await screen.findByTestId("edit-bar-total");
}
const row = () => document.querySelector<HTMLElement>('[data-line-id="li-1"]')!;
const count = (n: number) =>
  fireEvent.change(within(row()).getByRole("spinbutton", { name: /^Qty/ }), {
    target: { value: String(n) },
  });
const price = (v: string) => {
  const field = within(row()).getByLabelText(/price/i, { selector: "input" });
  fireEvent.change(field, { target: { value: v } });
  fireEvent.blur(field);
};
const sellBy = async (unit: string) => {
  const picker = within(row()).getByRole("combobox", { name: /Sell Widget by/ });
  await waitFor(() => expect(picker).toBeEnabled()); // the customer's prices are in
  fireEvent.change(picker, { target: { value: unit } });
};
const swapFor = async (name: string) => {
  const substitute = within(row()).getByRole("button", { name: "Substitute" });
  await waitFor(() => expect(substitute).toBeEnabled()); // the customer's prices are in
  fireEvent.click(substitute);
  fireEvent.click(await screen.findByRole("button", { name: new RegExp(name) }));
};
const undo = () => fireEvent.click(within(row()).getByRole("button", { name: "Undo" }));
async function saved() {
  fireEvent.click(screen.getByRole("button", { name: /^Save (draft|changes)$/i }));
  await waitFor(() => expect(patch).toHaveBeenCalled());
  return patch.mock.calls[0][1].items;
}
/** The loose pieces beside the unit, the row's amount, the subtotal, and the new total under the lines and beside Save. */
const shown = () => {
  const money = (el: Element) => /\$[\d.,]+$/.exec(el.textContent ?? "")?.[0];
  const totals = screen.getAllByText("New total").map((el) => el.closest("div, p")!);
  const preview = totals.find((el) => el.tagName === "DIV")!.parentElement!;
  return {
    loose: within(row()).queryByTestId("unit-line-loose")?.textContent ?? null,
    amount: money(row().querySelector(".money.w-20")!),
    subtotal: money(within(preview).getByText("Subtotal").parentElement!),
    totals: [...new Set(totals.map(money))].join(),
  };
};
const all = (amount: string, loose: string | null = null, totals = amount) => ({
  ...{ loose, amount, subtotal: amount, totals },
});
const questions = () =>
  post.mock.calls.filter(([url]) => url === "/orders/o1/items/total").map(([, body]) => body.items);
const LOOSE = "+ 8 pcs";
/** What the page asks with for a line kept in a unit. */
const by = (unitLabel: string, over: object) => ({
  ...{ action: "UPDATE", unitLabel, productId: "p-1" },
  ...over,
});
/**
 * W-3683: the page shows the figures the server gives for this edit; the pieces beside the unit are its own. `sent` is the
 * line it asks with, null when the line is back as stored and nothing is asked.
 */
const says = async (want: ReturnType<typeof all>, sent: object | null) => {
  const [subtotal, total] = [want.amount, want.totals].map((v) => Number(v.slice(1)));
  const line = { id: "li-1", productId: "p-1", qty: 0, freeUnits: 0, subtotal };
  const rest = { tax: 0, categoryTax: 0, shippingFee: 0, discount: 0 };
  post.mockResolvedValue({ data: { ...rest, subtotal, total, lines: [line] } });
  if (sent) await waitFor(() => expect(questions().at(-1)).toEqual([{ id: "li-1", ...sent }]));
  else {
    const before = questions().length;
    await act(() => new Promise((r) => setTimeout(r, 450)));
    expect(questions()).toHaveLength(before);
  }
  await waitFor(() => expect(shown()).toEqual(want));
};

beforeEach(() => {
  jest.clearAllMocks();
  seedSession("TENANT_ADMIN");
  units = [];
});
afterEach(() => seedSession(null));

describe("order edit: 3 Cases + 8 pcs says its 44 pieces before Save (W-2801)", () => {
  it("opens as the order holds it: the pieces beside the unit, 88.00", async () => {
    await open(PART);
    expect(shown()).toEqual(all("$88.00", LOOSE));
    expect(row()).toHaveTextContent("Cases+ 8 pcs");
  });

  it.each([
    ["30", "$110.00"],
    ["20", "$73.33"],
  ])("a new price of %s is worked out on 44 pieces; Save sends what it sent", async (p, amount) => {
    await open(PART);
    price(p);
    await says(all(amount, LOOSE), by("Case", { qty: 3, unitPrice: Number(p) }));
    expect(await saved()).toEqual([
      expect.objectContaining({ id: "li-1", qty: 3, unitLabel: "Case", unitPrice: Number(p) }),
    ]);
    expect(JSON.stringify(patch.mock.calls[0][1])).not.toMatch(/boxes|pieces/);
  });

  it("another count is whole Cases, at the new price too, and the pieces are back with the 3", async () => {
    await open(PART);
    count(4);
    await says(all("$96.00"), by("Case", { qty: 4 }));
    count(2);
    await says(all("$48.00"), by("Case", { qty: 2 }));
    count(3);
    await says(all("$88.00", LOOSE), null);
    price("30");
    count(4);
    await says(all("$120.00"), by("Case", { qty: 4, unitPrice: 30 }));
  });

  it("the word after the count is the line's own unit at every count, never the product's", async () => {
    await open(PART);
    const word = () =>
      within(row()).getByRole("spinbutton", { name: /^Qty/ }).nextElementSibling!.textContent;
    expect(word()).toBe("Cases+ 8 pcs");
    count(4);
    expect(word()).toBe("Cases");
    count(1);
    expect(word()).toBe("Case");
    count(3);
    expect(word()).toBe("Cases+ 8 pcs");
  });

  it.each([
    ["3 whole Cases", WHOLE, "Cases"],
    ["5 Each", EACH, "Each"],
    ["a line without a unit of its own", SINGLE, "ea"],
  ])("the word after the count: %s", async (_what, line, word) => {
    await open(line);
    const field = within(row()).getByRole("spinbutton", { name: /^Qty/ });
    expect(field.nextElementSibling).toHaveTextContent(new RegExp(`^${word}$`));
  });

  it("another unit counts from 1 as today; back on the Case, 3 is 3 Cases + 8 pcs again", async () => {
    units = [level("Case", 12, "24.00"), level("Pack", 6, "12.00")];
    await open(PART);
    expect(shown()).toEqual(all("$88.00", LOOSE));
    await sellBy("Pack");
    await says(all("$12.00"), by("Pack", { qty: 1, unitPrice: 12 }));
    count(3);
    await says(all("$36.00"), by("Pack", { qty: 3, unitPrice: 12 }));
    await sellBy("Case");
    await says(all("$24.00"), by("Case", { qty: 1 }));
    count(3);
    await says(all("$88.00", LOOSE), null);
  });

  it("another product carries all 44 pieces, and Undo brings the pieces back", async () => {
    await open(PART);
    const substitute = within(row()).getByRole("button", { name: "Substitute" });
    await waitFor(() => expect(substitute).toBeEnabled()); // the customer's prices are in
    fireEvent.click(substitute);
    fireEvent.click(await screen.findByRole("button", { name: /Tray/ }));
    await says(all("$220.00"), { substituteProductId: "p-2", unitLabel: null, qty: 44 }); // 44 at 5.00
    fireEvent.click(within(row()).getByRole("button", { name: "Undo" }));
    await says(all("$88.00", LOOSE), null);
  });

  describe("W-3829: another product takes every piece the line holds, split at its own pack", () => {
    const four = () => count(4);
    const fourAndBack = () => [4, 3].forEach(count);
    const toPack = () => sellBy("Pack");
    const toPackAndBack = async () => {
      await sellBy("Pack");
      await sellBy("Case");
      count(3);
    };
    const asIs = () => undefined;
    const split = (qty: number, boxes: number, pieces: number) => ({ qty, boxes, pieces });

    it.each([
      ["3 Cases + 8 pcs, no pack", PART, asIs, "Tray", "$220.00", { qty: 44 }],
      ["3 Cases + 8 pcs, a pack of 6", PART, asIs, "Crate", "$176.00", split(44, 7, 2)],
      ["3 Cases + 8 pcs, a pack of 12", PART, asIs, "Carton", "$110.00", split(44, 3, 8)],
      ["4 typed", PART, four, "Tray", "$240.00", { qty: 48 }],
      ["4 typed, a pack of 6", PART, four, "Crate", "$192.00", split(48, 8, 0)],
      ["4 typed, then 3", PART, fourAndBack, "Tray", "$220.00", { qty: 44 }],
      ["sold by the Pack", PART, toPack, "Tray", "$30.00", { qty: 6 }],
      ["Pack, then 3 Cases", PART, toPackAndBack, "Crate", "$176.00", split(44, 7, 2)],
      ["3 whole Cases", WHOLE, asIs, "Tray", "$180.00", { qty: 36 }],
      ["5 Each", EACH, asIs, "Tray", "$25.00", { qty: 5 }],
      ["3 boxes + 8 pcs", BOXED, asIs, "Crate", "$176.00", split(44, 7, 2)],
      ["a single line of 5", SINGLE, asIs, "Tray", "$25.00", { qty: 5 }],
      [
        "a split that isn't its quantity",
        { ...PART, qty: 40 },
        asIs,
        "Tray",
        "$180.00",
        { qty: 36 },
      ],
    ])("%s", async (_what, line, before, product, amount, quantity) => {
      units = [level("Case", 12, "24.00"), level("Pack", 6, "12.00")];
      await open(line);
      await before();
      await swapFor(product);
      const substituteProductId = { Tray: "p-2", Crate: "p-3", Carton: "p-4" }[product];
      const label = line.unitLabel ? { unitLabel: null } : {}; // names the new product's own pack, not the Case
      const entry = { substituteProductId, ...label, ...quantity };
      await says(all(amount), entry);
      expect(await saved()).toEqual([{ id: "li-1", ...entry }]);
    });

    // The database test sends these same bodies (invoice-led-unit-line.db.spec.ts), so page and server can't drift apart.
    // Read, never imported: the web image has no apps/api, and its build type checks this file.
    type Swap = { what: string; line: string; to: string; price?: string; body: object } & {
      stored: { subtotal: number };
    };
    const bodies = join(__dirname, "../../../../../api/src/orders/unit-line-swap.bodies.json");
    const swaps: Swap[] = JSON.parse(readFileSync(bodies, "utf8"));
    describe.each(swaps)("$what", (swap) => {
      const lines: Record<string, object> = { WHOLE, PART, EACH, BOXED, SINGLE };
      const product = swap.to === "Crate" ? CRATE : OTHER;
      const amount = `$${swap.stored.subtotal}.00`;

      it("sends the body the server is tested with", async () => {
        await open(lines[swap.line]!);
        await swapFor(swap.to);
        if (swap.price) price(swap.price);
        await says(all(amount), { substituteProductId: product.id, ...swap.body });
        const [{ overrideReason: _reason, ...entry }] = await saved();
        expect(entry).toEqual({ id: "li-1", substituteProductId: product.id, ...swap.body });
      });

      it("reopens as stored; a note then goes alone", async () => {
        const held = { ...PART, ...swap.stored, unitLabel: null, productId: product.id, product };
        await open({ ...held, originalPrice: product.pricePerUnit });
        expect(shown()).toEqual(all(amount));
        const note = within(row()).getByPlaceholderText(/Note for this line/);
        fireEvent.change(note, { target: { value: "Top shelf" } });
        const [entry] = await saved();
        expect(entry).toEqual({ id: "li-1", action: "UPDATE", notes: "Top shelf" });
      });
    });

    it("Undo gives the line back whole, and a second product takes the 44 again", async () => {
      await open(PART);
      await swapFor("Tray");
      undo();
      await says(all("$88.00", LOOSE), null);
      await swapFor("Crate");
      await says(all("$176.00"), {
        substituteProductId: "p-3",
        unitLabel: null,
        ...split(44, 7, 2),
      });
      undo();
      price("30");
      await says(all("$110.00", LOOSE), by("Case", { qty: 3, unitPrice: 30 }));
      const [entry] = await saved();
      expect(entry).toMatchObject({ id: "li-1", qty: 3, unitLabel: "Case", unitPrice: 30 });
      for (const key of ["substituteProductId", "boxes", "pieces"])
        expect(entry).not.toHaveProperty(key);
    });

    it("0 Cases + 8 pcs offers no Substitute, as today", async () => {
      await open({ ...PART, qty: 8, boxes: 0, subtotal: 16 });
      expect(within(row()).queryByRole("button", { name: "Substitute" })).toBeNull();
    });
  });

  it("the total by product counts the loose pieces while the line keeps them", async () => {
    units = [level("Case", 12, "24.00"), level("Pack", 6, "12.00")];
    const product = { ...PART.product, parentProductId: null };
    const lines = [
      { ...PART, product },
      { ...WHOLE, product, id: "li-2" },
    ];
    await open(PART, { lineItems: lines, subtotal: 160, total: 160 });
    const block = await screen.findByRole("region", { name: "Total by product" });
    const counted = () => block.textContent!.replace(/\u00a0/g, " ").split("Widget")[1];
    expect(counted()).toBe("6 cases · 8 pcs");
    price("30");
    expect(counted()).toBe("6 cases · 8 pcs");
    count(4);
    expect(counted()).toBe("7 cases");
    await sellBy("Pack");
    await sellBy("Case");
    count(3);
    expect(counted()).toBe("6 cases · 8 pcs");
  });

  it.each([
    ["sales tax", { tax: 8.8, total: 96.8 }, {}, "$96.80", "$121.00"],
    ["a tax per piece", { total: 92.4 }, { categoryTaxAmount: 4.4 }, "$92.40", "$114.40"],
    ["a shipping fee", { shippingFee: 5, total: 93 }, {}, "$93.00", "$115.00"],
  ])(
    "with %s: opens on the stored total, and 30.00 is on 44 pieces",
    async (_what, over, line, before, after) => {
      await open({ ...PART, ...line }, over);
      expect(shown()).toEqual(all("$88.00", LOOSE, before));
      price("30");
      await says(all("$110.00", LOOSE, after), by("Case", { qty: 3, unitPrice: 30 }));
    },
  );

  it("a free Case (buy 2, get 1) comes off the 44 pieces: 64.00", async () => {
    await open({ ...PART, promoFreeUnits: 1, subtotal: 64 });
    expect(shown()).toEqual(all("$64.00", LOOSE));
  });

  it("delivered, an admin's correction: 110.00, and the price goes alone as today", async () => {
    const line = { status: "DELIVERED", deliveredQty: 44, lineEditMode: "CORRECT" };
    await open({ ...PART, ...line }, { status: "DELIVERED" });
    price("30");
    await says(all("$110.00", LOOSE), by("Case", { unitPrice: 30 }));
    const [entry] = await saved();
    expect(entry).toMatchObject({ id: "li-1", unitLabel: "Case", unitPrice: 30 });
    expect(entry).not.toHaveProperty("qty");
  });

  describe("W-2841: 0 Cases + 8 pcs, a line no count can name", () => {
    const EIGHT = { ...PART, qty: 8, boxes: 0, subtotal: 16 };
    const delivered = { status: "DELIVERED", deliveredQty: 8, lineEditMode: "CORRECT" };

    it("30.00 is on the 8 pieces: 20.00, and its own split goes with it", async () => {
      await open(EIGHT);
      expect(within(row()).getByRole("status")).toHaveTextContent("8 pcs");
      price("30");
      await says(all("$20.00"), by("Case", { boxes: 0, pieces: 8, unitPrice: 30 })); // before: $16.00, then "Nothing was saved."
      const [entry] = await saved();
      expect(entry).toMatchObject({ id: "li-1", unitLabel: "Case", unitPrice: 30 });
      expect(entry).toMatchObject({ boxes: 0, pieces: 8 });
      expect(entry).not.toHaveProperty("qty");
    });

    it("delivered, an admin's correction: the price goes alone", async () => {
      await open({ ...EIGHT, ...delivered }, { status: "DELIVERED" });
      price("30");
      await says(all("$20.00"), by("Case", { unitPrice: 30 }));
      const [entry] = await saved();
      expect(entry).toMatchObject({ id: "li-1", unitLabel: "Case", unitPrice: 30 });
      for (const key of ["qty", "boxes", "pieces"]) expect(entry).not.toHaveProperty(key);
    });

    it("W-2871: there is no count to type 0 into; the line's Remove button takes it off", async () => {
      await open(EIGHT);
      expect(within(row()).queryByRole("spinbutton", { name: /^Qty/ })).toBeNull();
      fireEvent.click(within(row()).getByRole("button", { name: /^Remove / }));
      expect(row()).toBeNull();
    });

    it("a note goes with no quantity and no price", async () => {
      await open(EIGHT);
      const note = within(row()).getByPlaceholderText(/Note for this line/);
      fireEvent.change(note, { target: { value: "Top shelf" } });
      expect(shown()).toEqual(all("$16.00"));
      const [entry] = await saved();
      expect(entry).toMatchObject({ id: "li-1", notes: "Top shelf" });
      for (const key of ["qty", "boxes", "pieces", "unitPrice"])
        expect(entry).not.toHaveProperty(key);
    });
  });

  it("delivered and locked: the quantity as text says the pieces too", async () => {
    const line = { status: "DELIVERED", deliveredQty: 44, lineEditMode: "LOCKED" };
    await open({ ...PART, ...line }, { status: "PARTIALLY_DELIVERED" });
    expect(row()).toHaveTextContent("Qty3 Cases + 8 pcs");
    expect(shown()).toEqual(all("$88.00"));
  });

  it.each([
    ["3 Cases", WHOLE, "$72.00"],
    ["5 Each", EACH, "$25.00"],
    ["3 boxes + 8 pcs", BOXED, "$88.00"],
    ["a single line of 5", SINGLE, "$25.00"],
    ["0 Cases + 8 pcs, locked", { ...PART, qty: 8, boxes: 0, subtotal: 16 }, "$16.00"],
    ["a split that isn't its quantity, as stored", { ...PART, qty: 40, subtotal: 80 }, "$80.00"],
  ])("control: %s is as today", async (_what, line, amount) => {
    await open(line);
    expect(shown()).toEqual(all(amount));
  });
});
