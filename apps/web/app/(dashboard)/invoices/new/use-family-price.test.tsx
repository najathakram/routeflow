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
  tap(/^Undo$/);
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

it("Undo leaves a row that is now another product", () => {
  tapped();
  change("Mango", { productId: "p-Grape", product: cola("Grape"), qty: 2 });
  undo();
  expect(prices()).toEqual([12, 12]);
});

it("Undo leaves a row that is now another size", () => {
  tapped();
  change("Mango", { unitLabel: "Case", unitFactor: 12 });
  undo();
  expect(prices()).toEqual([12, 12]);
});

it("Undo leaves a row whose price is no longer the one the tap set", () => {
  props = { customerPricesData: [{ productId: "p-Mango", pricingTier: 2 }] };
  render(<Harness start={[line("Lime"), line("Mango")]} />);
  type("Lime", 12);
  tap(/^Make /);
  change("Mango", { unitPrice: 12.75 });
  undo();
  expect(prices()).toEqual([12, 12.75]);
});

it("Undo stays through an added line that brings no offer, and ends at a save", () => {
  tapped();
  act(() => set((prev) => [...prev, line("Plum", 12, { product: cola("Plum") })]));
  expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy();
  act(() => fam.saved());
  expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
});

it("a new offer takes the Undo's place", () => {
  tapped();
  act(() => set((prev) => [...prev, line("Plum", 13)]));
  expect(offer()).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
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
