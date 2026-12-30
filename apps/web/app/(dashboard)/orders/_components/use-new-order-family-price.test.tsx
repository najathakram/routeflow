import * as React from "react";
import { act, render, screen } from "@testing-library/react";
import { useNewOrderFamilyPrice } from "./use-new-order-family-price";

/** W-3659: the lines the window cannot easily reach: other units, a unit still loading. */
const line = (name: string, over: Record<string, unknown> = {}) =>
  ({
    tempId: name,
    productId: `p-${name}`,
    productName: `Cola - ${name}`,
    product: { id: `p-${name}`, name, parentProductId: "fam", parent: { name: "Cola" } },
    unit: "Box",
    unitsPerBox: 10,
    listPrice: 13,
    unitPrice: 13,
    priceType: "STANDARD",
    tierPrices: { pricePerUnit: 13 },
    qty: 10,
    ...over,
  }) as any;
const kase = (name: string, over = {}) =>
  line(name, {
    unit: "Case",
    unitLabel: "Case",
    unitFactor: 40,
    unitsPerBox: undefined,
    packBase: { unit: "Box", unitsPerBox: 10 },
    listPrice: 50,
    unitPrice: 50,
    ...over,
  });

let fam: ReturnType<typeof useNewOrderFamilyPrice>;
let items: any[];
function Harness({ start, layer }: { start: any[]; layer?: Record<string, any[]> }) {
  const [rows, setRows] = React.useState(start);
  items = rows;
  fam = useNewOrderFamilyPrice({
    lineItems: rows,
    setLineItems: setRows,
    hold: false,
    customerId: "c1",
    tierOverrides: new Map(),
    layerOf: (id) => layer?.[id],
    withPrice: (li, price) => ({ ...li, unitPrice: price!, discountedPrice: price! }),
  });
  return rows.map((r) => <div key={r.tempId}>{fam.under(r.tempId)}</div>);
}
async function ask(start: any[], price: number, layer?: Record<string, any[]>) {
  render(<Harness start={start} layer={layer} />);
  await act(async () => fam.used(start[0].tempId, price));
}
const prices = () => items.map((i) => i.unitPrice);
beforeEach(() => {
  Element.prototype.scrollIntoView = jest.fn();
});

it("a case price goes to the other cases, not to the boxes", async () => {
  await ask([kase("Peach"), kase("Mango"), line("Kiwi")], 45);
  expect(screen.getByText(/The boxes of 10 stay as they are/)).toBeInTheDocument();
  await act(async () => screen.getByRole("button", { name: "Make it $45.00 too" }).click());
  expect(prices()).toEqual([45, 45, 13]);
});

it("a case price agreed with the customer stays; one agreed for the box doesn't hold the case", async () => {
  const row = { source: "customer", aboveList: false };
  await ask([kase("Peach"), kase("Mango", { unitPrice: 48 }), kase("Kiwi")], 45, {
    "p-Mango": [{ ...row, ref: "Case", label: "Case", price: 48, listPrice: 50 }],
    "p-Kiwi": [{ ...row, ref: "pack", label: null, price: 12, listPrice: 13 }],
  });
  await act(async () => screen.getByRole("button", { name: "Make it $45.00 too" }).click());
  expect(prices()).toEqual([45, 48, 45]);
});

it("a flavor still waiting for its unit is left out, and named", async () => {
  await ask([line("Peach"), line("Mango"), line("Kiwi", { startOnDefaultUnit: true })], 16);
  expect(screen.getByRole("status")).toHaveTextContent(
    "Kiwi is waiting for its unit, so it isn't included yet.",
  );
  await act(async () => screen.getByRole("button", { name: "Make it $16.00 too" }).click());
  expect(prices()).toEqual([16, 16, 13]);
});
