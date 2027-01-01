import { renderWithProviders, screen } from "@/test-utils/render";
import type { ActiveOrderSummary } from "@/lib/api/orders";
import { MergeChanges } from "./MergeChanges";

/** W-3487: the "Open order exists" question says only what the merge changes, in the amounts the save stores. */
const open: ActiveOrderSummary = {
  id: "o1",
  orderNumber: "ORD-1",
  status: "PENDING",
  itemCount: 1,
  total: 36,
  createdAt: "2027-01-01T00:00:00.000Z",
  shippingFee: 10,
  urgent: false,
  lines: [
    { productId: "can", qty: 1, unitPrice: 13, unitsPerBox: null },
    { productId: "box", qty: 12, unitPrice: 50, unitsPerBox: 12 },
  ],
};
const can = { productId: "can", productName: "Peach", qty: 1, listPrice: 10 };
const box = { ...can, productId: "box", productName: "Peach box", qty: 12, unitsPerBox: 12 };
const two = { ...open, lines: [open.lines![0], { ...open.lines![0], unitPrice: 20 }] };
type Props = Partial<React.ComponentProps<typeof MergeChanges>>;

it.each<[string, Props, string[]]>([
  ["nothing typed", { lines: [can] }, []],
  ["a larger fee", { shippingFee: 25 }, ["Shipping becomes $25.00."]],
  ["a smaller fee", { shippingFee: 5 }, ["Shipping stays $10.00."]],
  ["a note", { notes: "B" }, ["Your note is added."]],
  ["an empty note", { notes: "  " }, []],
  ["urgent", { urgent: true }, ["The order is marked urgent."]],
  ["urgent on an urgent order", { urgent: true, open: { ...open, urgent: true } }, []],
  ["urgent in POS mode, which sends none", { urgent: true, pos: true }, []],
  [
    "another price",
    { lines: [{ ...can, discountedPrice: 15 }] },
    ["Peach: all 2 at $15.00 (was $13.00)."],
  ],
  [
    "a price on a line with free units: they end",
    {
      open: { ...open, lines: [{ ...open.lines![0], freeUnits: 2 }] },
      lines: [{ ...can, discountedPrice: 9 }],
    },
    ["Peach: all 2 at $9.00 (was $13.00). It no longer gets free units."],
  ],
  ...[
    ["today's list price", { ...can, discountedPrice: 10 }],
    ["today's special price", { ...can, specialPrice: 10, listPrice: 20, discountedPrice: 10 }],
  ].map(([what, line]): [string, Props, string[]] => [
    `${what} typed on a line with free units: they stay`,
    {
      open: { ...open, lines: [{ ...open.lines![0], freeUnits: 2 }] },
      lines: [line as typeof can],
    },
    ["Peach: all 2 at $10.00 (was $13.00)."],
  ]),
  ["the same price", { lines: [{ ...can, discountedPrice: 13 }] }, []],
  [
    "a price on one of two open lines of the product: the other keeps its own",
    { open: two, lines: [{ ...can, qty: 2, discountedPrice: 15 }] },
    ["Peach: 3 at $15.00 (was $13.00)."],
  ],
  [
    "two new lines of one product: the last price counts for the whole line, as it is saved",
    { lines: [{ ...can, discountedPrice: 15 }, { ...can, qty: 2, discountedPrice: 14 }, can] },
    ["Peach: all 5 at $14.00 (was $13.00)."],
  ],
  [
    "a price per box: its quantity is in pieces, so no count",
    { lines: [{ ...box, discountedPrice: 55 }] },
    ["Peach box: all at $55.00 (was $50.00)."],
  ],
  ["a box of another size", { lines: [{ ...box, unitsPerBox: 6, discountedPrice: 55 }] }, []],
  ["a product it doesn't hold", { lines: [{ ...can, productId: "new", discountedPrice: 9 }] }, []],
  [
    "a price, without the right to change prices",
    { mayPrice: false, lines: [{ ...can, discountedPrice: 15 }] },
    [],
  ],
  [
    "an answer from an older server",
    {
      open: { ...open, shippingFee: undefined, lines: undefined },
      shippingFee: 25,
      lines: [{ ...can, discountedPrice: 15 }],
    },
    [],
  ],
])("%s", (_name, props, says) => {
  renderWithProviders(<MergeChanges open={open} shippingFee={0} lines={[]} mayPrice {...props} />);
  expect(screen.queryAllByRole("listitem").map((li) => li.textContent)).toEqual(says);
});
