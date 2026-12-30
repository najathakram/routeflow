import * as React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useFamilyPrice } from "./use-family-price";

/** W-3138: each condition that keeps a price still, one test each, on the hook itself. */

let mockRight = true;
jest.mock("@/lib/api/my-permissions", () => ({ usePriceEditAllowed: () => mockRight }));

const cola = (name: string, over: Record<string, unknown> = {}) => ({
  id: `p-${name}`,
  name,
  parentProductId: "fam",
  parent: { id: "fam", name: "Cola" },
  unit: "Box",
  unitsPerBox: 10,
  ...over,
});
const line = (name: string, unitPrice = 13, over: Record<string, unknown> = {}) =>
  ({
    key: name,
    productId: `p-${name}`,
    product: cola(name),
    description: name,
    unit: "Box",
    unitsPerBox: 10,
    qty: 1,
    unitPrice,
    ...over,
  }) as any;

let fam: ReturnType<typeof useFamilyPrice>;
let items: any[] = [];
let set: React.Dispatch<React.SetStateAction<any[]>>;
let props: Record<string, any> = {};
let clock = 1_000_000;

function Harness({ start }: { start: any[] }) {
  const [rows, setRows] = React.useState(start);
  items = rows;
  set = setRows;
  fam = useFamilyPrice({
    goods: rows,
    setItems: setRows,
    customer: null,
    customerPricesData: [],
    layerLineFor: () => undefined,
    layerLevelLine: () => undefined,
    priceLayer: { layerOf: () => undefined },
    pricingGate: { blockPick: false },
    toScan: () => undefined,
    ...props,
  });
  return (
    <>
      {rows.map((r) => (
        <div key={r.key}>{fam.under(r.key)}</div>
      ))}
    </>
  );
}

const type = (key: string, price: number) => {
  act(() => fam.typed(key, price));
  act(() => fam.used(key, price));
};
const tap = (name: RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const undo = () => {
  clock += 700;
  tap(/^Undo:/);
};
const offer = () => screen.queryByRole("button", { name: /^Make / });
const prices = () => items.map((i) => i.unitPrice);
const change = (key: string, patch: Record<string, unknown>) =>
  act(() => set((prev) => prev.map((i) => (i.key === key ? { ...i, ...patch } : i))));

beforeEach(() => {
  mockRight = true;
  props = {};
  jest.spyOn(Date, "now").mockImplementation(() => clock);
});
afterEach(() => jest.restoreAllMocks());

it("leaves a line that is waiting for its unit", () => {
  render(<Harness start={[line("Lime"), line("Mango", 13, { startOnDefaultUnit: true })]} />);
  type("Lime", 12);
  expect(offer()).toBeNull();
});

/** W-3657: a flavor with no parent, only its name; list price 13. */
const loose = (flavor: string, unitPrice = 13, over: Record<string, unknown> = {}, list = 13) => {
  const name = `Acme Bar 15K 5CT - ${flavor}`;
  const own = { parentProductId: null, parent: null, unitsPerBox: 5, pricePerUnit: list };
  const product = cola(name, own);
  return line(name, unitPrice, { key: flavor, unitsPerBox: 5, product, ...over });
};
const add = (...rows: any[]) => act(() => set((prev) => [...prev, ...rows]));

describe("flavors that are single products (W-3657)", () => {
  const button = (name: string | RegExp) => screen.getByRole("button", { name });
  const undoOne = (flavor: string) => {
    clock += 700;
    tap(new RegExp(`^Undo (Acme.* )?${flavor}: back to \\$13.00$`));
  };

  it("asks for flavors that are single products", () => {
    render(<Harness start={[loose("Mint"), loose("Lime"), loose("Kiwi")]} />);
    type("Mint", 12);
    expect(prices()).toEqual([12, 13, 13]);
    expect(screen.getByText("The other 2 flavors are still $13.00.")).toBeTruthy();
    expect(screen.getByText("Kiwi · Lime")).toBeTruthy();
    tap(/^Make the other 2 \$12.00$/);
    expect(prices()).toEqual([12, 12, 12]);
    expect(screen.getByText("You set 2 Acme Bar 15K 5CT flavors to $12.00.")).toBeTruthy();
  });

  it("leaves other prices: another list price stays and is named, a special one stays", () => {
    props = { customerPricesData: [{ productId: "p-Acme Bar 15K 5CT - Plum", pricingTier: 2 }] };
    const start = [loose("Mint"), loose("Lime"), loose("Kiwi", 14, {}, 14)];
    render(<Harness start={start} />);
    type("Mint", 12);
    screen.getByText(/One other flavor is .* Acme Bar 15K 5CT - Kiwi stays at \$14.00\.$/);
    add(loose("Plum", 9), loose("Grape", 12.5)); // Grape came in at 12.50, list 13.00
    type("Mint", 12);
    tap(/^Make /);
    expect(prices()).toEqual([12, 12, 14, 9, 12]);
  });

  it("a Case moves by the list price of its Case, not of its product", () => {
    const unit = (listPrice: number) => ({ unitLabel: "Case", unitFactor: 12, listPrice });
    const start = [loose("Mint", 26, unit(26)), loose("Lime", 25, unit(26))];
    render(<Harness start={[...start, loose("Kiwi", 28, unit(28))]} />);
    type("Mint", 24);
    tap(/^Make /);
    expect(prices()).toEqual([24, 24, 28]);
  });

  it.each([
    [13, true],
    [14, false],
  ])("a flavor added later at list %s: asked %s", (list, asked) => {
    render(<Harness start={[loose("Mint")]} />);
    type("Mint", 12);
    add(loose("Lime", list, {}, list));
    expect(!!offer()).toBe(asked);
  });

  it("all names stand before the button, none in the live region", () => {
    const toScan = jest.fn();
    props = { toScan };
    const names = "Mint Apple Fig Grape Kiwi Lemon Lime Mango Melon Peach Pear Plum".split(" ");
    const turbo = "Acme Bar 15K Turbo Plum 5CT";
    const start = names.map((n) => loose(n));
    const product = { ...start[0].product, id: "p-t", name: turbo };
    render(<Harness start={[...start, { ...start[0], key: "t", productId: "p-t", product }]} />);
    type("Mint", 12);
    const shown = screen.getByText(/ · /);
    for (const name of [...names.slice(1), "Turbo Plum"]) expect(shown.textContent).toContain(name);
    expect(button(/^Make /)).toHaveAccessibleDescription(shown.textContent!);
    expect(shown.compareDocumentPosition(button(/^Make /))).toBe(4); // the button follows
    for (const said of screen.getAllByRole("status")) expect(said.textContent).not.toMatch(/Turbo/);
    tap(/^Make /);
    expect(screen.getAllByText("Was $13.00.")).toHaveLength(12);
    expect(screen.getAllByRole("status")).toHaveLength(1);
    fireEvent.keyDown(button(/^Undo Lime/), { key: "1" }); // a scan that starts there
    expect(toScan).toHaveBeenLastCalledWith(true);
  });

  it.each([
    ["found by name", loose],
    ["linked", line],
  ])("Undo for one, then for all: %s", (_, flavor) => {
    render(<Harness start={["Mint", "Lime", "Kiwi"].map((n) => flavor(n))} />);
    type("Mint", 12);
    tap(/^Make /);
    undoOne("Lime");
    expect(prices()).toEqual([12, 13, 12]);
    expect(offer()).toBeNull();
    expect(screen.getByText("The earlier price is back.")).toBe(document.activeElement);
    tap(/^Undo Kiwi/); // the second tap of a double tap
    expect(prices()).toEqual([12, 13, 12]);
    undo();
    expect(prices()).toEqual([12, 13, 13]);
    clock += 700;
    tap(/^Make /);
    undoOne("Lime");
    undoOne("Kiwi");
    expect(screen.queryByRole("button")).toBeNull(); // nothing asks by itself
    type("Mint", 11);
    expect(screen.getByText("Kiwi · Lime")).toBeTruthy();
  });

  it("Undo for one keeps a question open on another family", () => {
    render(<Harness start={[loose("Mint"), loose("Lime"), line("Peach"), line("Plum")]} />);
    type("Mint", 12);
    tap(/^Make /);
    type("Peach", 11);
    undoOne("Lime");
    expect(prices()).toEqual([12, 13, 11, 13]);
    expect(offer()).toBeTruthy();
  });
});

it("names a line that is waiting for its unit, and one with no box size", () => {
  const start = [
    line("Lime"),
    line("Mango"),
    line("Kiwi", 13, { startOnDefaultUnit: true }),
    line("Plum", 13, { unitLabel: "Case" }), // an old draft without the size of its Case
  ];
  render(<Harness start={start} />);
  type("Lime", 12);
  const said = () => screen.getAllByRole("status").map((el) => el.textContent);
  const why =
    " Kiwi is waiting for its unit, so it isn't included yet." +
    " Plum has no box size here, so it stays at $13.00.";
  expect(said()).toContain(`One other flavor is still $13.00.${why}`);
  tap(/^Make it/);
  expect(prices()).toEqual([12, 12, 13, 13]);
  expect(said()).toContain(`You set 1 Cola flavor to $12.00.${why}`);
});

it("leaves a flavor with the customer's own price row, not one with a plain row", () => {
  props = { customerPricesData: [{ productId: "p-Mango", pricingTier: 2 }] };
  const start = [line("Lime"), line("Mango", 11), line("Peach")];
  render(<Harness start={start} />);
  type("Lime", 12);
  tap(/^Make /);
  expect(prices()).toEqual([12, 11, 12]);
});

it("moves a flavor whose customer row names no tier", () => {
  props = { customerPricesData: [{ productId: "p-Mango", pricingTier: null }] };
  render(<Harness start={[line("Lime"), line("Mango", 11)]} />);
  type("Lime", 12);
  tap(/^Make /);
  expect(prices()).toEqual([12, 12]);
});

it("counts a unit line that cannot be matched to the customer's prices as special", () => {
  props = { priceLayer: { layerOf: (id: string) => (id === "p-Mango" ? {} : undefined) } };
  const unit = { unitLabel: "Case", unitFactor: 12 };
  render(<Harness start={[line("Lime", 24, unit), line("Mango", 18, unit)]} />);
  type("Lime", 22);
  expect(offer()).toBeNull();
});

it("asks nothing while the customer's prices are not read", () => {
  props = { pricingGate: { blockPick: true } };
  render(<Harness start={[line("Lime"), line("Mango")]} />);
  type("Lime", 12);
  expect(offer()).toBeNull();
});

it("asks nothing once the typed line is another size or product", () => {
  render(<Harness start={[line("Lime"), line("Mango")]} />);
  type("Lime", 45);
  change("Lime", { unitLabel: "Case", unitFactor: 12, unitPrice: 24 });
  change("Mango", { unitLabel: "Case", unitFactor: 12, unitPrice: 26 });
  expect(offer()).toBeNull();
});

it("takes no offer from many lines arriving at once", () => {
  render(<Harness start={[line("Lime", 12, { priceEdited: true }), line("Mango")]} />);
  expect(offer()).toBeNull();
});

it("takes the old reason off a moved line, and Undo puts every price field back", () => {
  const mango = line("Mango", 13, {
    priceEdited: true,
    overrideReason: "dent",
    startedFrom: { source: "last" },
    priceType: "TIER",
  });
  render(<Harness start={[line("Lime"), mango]} />);
  type("Lime", 12);
  tap(/^Make /);
  expect(items[1]).toMatchObject({ unitPrice: 12, overrideReason: undefined });
  undo();
  expect(items[1]).toEqual(expect.objectContaining(mango));
});

const tapped = () => {
  render(<Harness start={[line("Lime"), line("Mango")]} />);
  type("Lime", 12);
  tap(/^Make /);
};
/** Mango changes after the tap; Peach did not. */
const undoAfter = (patch: Record<string, unknown>) => {
  render(<Harness start={[line("Lime"), line("Mango"), line("Peach")]} />);
  type("Lime", 12);
  tap(/^Make /);
  change("Mango", patch);
  undo();
};

it("Undo leaves a row that is now another product", () => {
  undoAfter({ productId: "p-Grape", product: cola("Grape"), qty: 2 });
  expect(prices()).toEqual([12, 12, 13]);
});

it("Undo leaves a row that is now another size", () => {
  undoAfter({ unitLabel: "Case", unitFactor: 12 });
  expect(prices()).toEqual([12, 12, 13]);
});

it("Undo leaves a row whose price is no longer the one the tap set", () => {
  undoAfter({ unitPrice: 12.75 });
  expect(prices()).toEqual([12, 12.75, 13]);
});

it("Undo stays through an added line that brings no offer", () => {
  tapped();
  act(() => set((prev) => [...prev, line("Plum", 12, { product: cola("Plum") })]));
  expect(screen.getByRole("button", { name: /^Undo:/ })).toBeTruthy();
});

const bothUnder = (row: number) => {
  const own = document.body.firstElementChild!.children[row] as HTMLElement;
  expect(own.textContent).toMatch(/Make .*Undo/);
};

it("a new offer and the Undo stand together under the new line", () => {
  tapped();
  act(() => set((prev) => [...prev, line("Plum", 13)]));
  bothUnder(2);
});

it("Undo leaves a line typed by hand, even back at the family price", () => {
  render(<Harness start={[line("Lime"), line("Mango"), line("Peach")]} />);
  type("Lime", 12);
  tap(/^Make /);
  type("Mango", 11);
  type("Mango", 12);
  clock += 700;
  tap(/^Undo:/);
  expect(prices()).toEqual([12, 12, 13]);
});

it('"Back to" the tier price clears the typed mark', () => {
  render(<Harness start={[line("Lime", 11, { priceEdited: true }), line("Mango")]} />);
  act(() => fam.back("Lime", 13));
  expect(items[0]).toMatchObject({ unitPrice: 13, priceEdited: false });
});

it("leaves a pack line the customer's price layer answers for", () => {
  props = { layerLineFor: (p: { id: string }) => (p.id === "p-Mango" ? {} : undefined) };
  render(<Harness start={[line("Lime"), line("Mango", 11)]} />);
  type("Lime", 12);
  expect(offer()).toBeNull();
});

it("Undo leaves an untouched line untouched again", () => {
  tapped();
  expect(items[1].priceEdited).toBe(true);
  undo();
  expect(items[1].priceEdited).toBeFalsy();
});

it("a second tap: Undo goes back to before that tap, one step", () => {
  render(<Harness start={[line("Lime"), line("Mango"), line("Peach")]} />);
  type("Lime", 12);
  tap(/^Make /);
  clock += 700;
  type("Lime", 11);
  tap(/^Make /);
  undo();
  expect(prices()).toEqual([11, 12, 12]);
  expect(screen.queryByRole("button", { name: /^Undo:/ })).toBeNull();
});

it("the offer ignores a second tap that lands where the last one was", () => {
  tapped();
  act(() => set((prev) => [...prev, line("Plum", 13)]));
  tap(/^Make /);
  expect(prices()).toEqual([12, 12, 13]);
});

it("the done words count only the lines Undo still covers", () => {
  render(<Harness start={[line("Lime"), line("Mango"), line("Peach")]} />);
  type("Lime", 12);
  tap(/^Make /);
  type("Mango", 11);
  expect(screen.getByText("You set 1 Cola flavor to $12.00.")).toBeTruthy();
});

it("Undo leaves the newer offer in place", () => {
  tapped();
  act(() => set((prev) => [...prev, line("Plum", 13)]));
  undo();
  const rows = document.body.firstElementChild!.children;
  expect(rows[2].contains(offer())).toBe(true);
});

it("earlier prices that differ: the button says so, with no second sentence", () => {
  render(<Harness start={[line("Lime"), line("Mango"), line("Peach", 14)]} />);
  type("Lime", 12);
  tap(/^Make /);
  const said = "You set 2 Cola flavors to $12.00.";
  expect(screen.getByText(said)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Undo: back to earlier prices" })).toBeTruthy();
});

it("Undo ends at every customer change: first pick, taken away, picked again", () => {
  const who = (id: string | null) => {
    props = { customer: id ? { id } : null };
    act(() => set((prev) => [...prev]));
  };
  const gone = () => expect(screen.queryByRole("button", { name: /^Undo:/ })).toBeNull();
  const round = () => {
    clock += 700;
    change("Mango", { unitPrice: 13, priceEdited: false });
    type("Lime", 13);
    type("Lime", 12);
    tap(/^Make /);
  };
  tapped();
  who("c1");
  gone();
  round();
  who(null);
  gone();
  round();
  who("c1");
  gone();
});
