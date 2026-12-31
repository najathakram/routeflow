import { InvoicesService } from "./invoices.service";
import { planEditedLines } from "./invoice-edit-figures";
import { saveTyped } from "./line-discount-share";
import { recomputeOrderFromInvoices } from "./order-backsync";
import { planPartialPriceFollow } from "./partial-price-follow";
import {
  billed,
  billsAfter,
  type Fns,
  type Goods,
  type Step,
} from "../../test/line-discount-memory";

jest.mock("./invoice-led", () => ({
  ...jest.requireActual("./invoice-led"),
  isInvoiceLed: async (config: { led: boolean }) => config.led,
}));

// The back-sync's neighbours, which write no line money: stock, history, links and the levy.
jest.mock("./backsync-stock-settle", () => ({ settleBackSyncStock: async () => undefined }));
jest.mock("../orders/order-revisions", () => ({
  ...jest.requireActual("../orders/order-revisions"),
  appendInvoiceSyncRevisionInTx: async () => undefined,
}));
jest.mock("../orders/order-composition", () => ({
  ...jest.requireActual("../orders/order-composition"),
  syncOrderLineCompositions: async () => undefined,
}));
jest.mock("./invoice-line-relink", () => ({
  ...jest.requireActual("./invoice-line-relink"),
  relinkExactPairs: async () => undefined,
  stampBacksyncLink: async () => undefined,
}));
jest.mock("../orders/recompute-line-category-taxes", () => ({
  recomputeLineCategoryTaxes: async () => undefined,
}));

const fns: Fns = {
  build: (InvoicesService.prototype as any).buildInvoiceItemData,
  plan: planEditedLines as Fns["plan"],
  sync: recomputeOrderFromInvoices as Fns["sync"],
  follow: planPartialPriceFollow as Fns["follow"],
  saveTyped: saveTyped as Fns["saveTyped"],
};

/**
 * W-3856: a line on more than one live bill whose order is edited, and a line with free units, keep the figures they had
 * before W-3647 and record no discount. These rows hold those figures; where W-3856 is to give another one, the name says it.
 */
describe("W-3856: lines billed in parts, and lines with free units, as before W-3647", () => {
  const PARTS: Array<[string, { less?: number; led?: boolean; bills: number[] }, Step[], string]> =
    [
      [
        "the order to 12, then the last 2 (W-3856: 230.00)",
        { less: 10, bills: [6, 4] },
        [
          { do: "order", qty: 12 },
          { do: "bill", units: 2 },
        ],
        "120.00 [null] + 80.00 [null] + 40.00 [null] = 240.00",
      ],
      [
        "0.00 typed on one of two, the order to 12, then the last 2 (W-3856: 236.00)",
        { less: 10, bills: [6, 4] },
        [
          { do: "page", bill: 0, discount: 0 },
          { do: "order", qty: 12 },
          { do: "bill", units: 2 },
        ],
        "120.00 [0] + 80.00 [null] + 40.00 [null] = 240.00",
      ],
      [
        "the 6 sent, the order's price to 18.00, the 4 voided and billed again (W-3856: 68.00)",
        { less: 10, bills: [6, 4] },
        [
          { do: "send", bill: 0 },
          { do: "order", price: 18 },
          { do: "void", bill: 1 },
          { do: "bill", units: 4 },
          { do: "page", bill: 1 },
        ],
        "114.00 [6] + 72.00 [null] = 186.00",
      ],
      [
        "the order's price to 18.00, the 4 voided, the price back, the 4 again (W-3856: 190.00)",
        { less: 10, bills: [6, 4] },
        [
          { do: "order", price: 18 },
          { do: "void", bill: 1 },
          { do: "order", price: 20 },
          { do: "bill", units: 4 },
        ],
        "120.00 [null] + 80.00 [null] = 200.00",
      ],
      [
        "one of two to 25.00, that price saved on the order (W-3856: 240.00)",
        { less: 10, bills: [5, 5] },
        [
          { do: "page", bill: 1, price: 25 },
          { do: "order", price: 25 },
        ],
        "125.00 [null] + 125.00 [null] = 250.00",
      ],
      [
        "the order to 8 and back, no discount",
        { bills: [6, 4] },
        [
          { do: "order", qty: 8 },
          { do: "order", qty: 10 },
        ],
        "120.00 [0] + 80.00 [null] = 200.00",
      ],
      [
        "the order to 8 and back, less 10.00 (W-3856: 190.00)",
        { less: 10, bills: [6, 4] },
        [
          { do: "order", qty: 8 },
          { do: "order", qty: 10 },
        ],
        "120.00 [null] + 80.00 [null] = 200.00",
      ],
      [
        "old, 5.00 typed on one of two, the order to 12 (W-3856: 235.00)",
        { bills: [5, 5] },
        [{ do: "old" }, { do: "page", bill: 0, discount: 5 }, { do: "order", qty: 12 }],
        "100.00 [null] + 100.00 [null] + 40.00 to bill = 240.00",
      ],
      [
        "an old sent bill of 4, 6.00 typed on the next, the order to 11 (W-3856: 214.00)",
        { led: true, bills: [4] },
        [
          { do: "old" },
          { do: "send", bill: 0 },
          { do: "bill", units: 6 },
          { do: "page", bill: 1, discount: 6 },
          { do: "order", qty: 11 },
        ],
        "80.00 [null] + 120.00 [null] + 20.00 to bill = 220.00",
      ],
      [
        "two bills at 20.00 and 25.00, both made again from the order (W-3856: 95.00 + 120.00)",
        { less: 10, bills: [5, 5] },
        [{ do: "page", bill: 1, price: 25 }, { do: "elsewhere" }],
        "107.50 [5] + 107.50 [5] = 215.00",
      ],
    ];
  it.each(PARTS)("%s", async (_name, line, steps, want) => {
    expect(await billsAfter(fns, line, steps)).toBe(want);
  });

  const six = { units: 6, size: 1, free: 1, price: 10, less: 6 };
  const boxes = { size: 4, price: 20 };
  it.each<[string, Goods, number[], number, number[], string]>([
    ["6 at 10.00, 1 free, less 6.00", six, [5, 1], -1, [], "44.00,0.00"],
    ["the same, the free one first", six, [1, 5], -1, [], "8.80,35.20"],
    ["the same in three", six, [2, 2, 2], -1, [], "17.60,17.60,8.80"],
    ["the 5 voided and billed again (W-3856: 44.00)", six, [5, 1], 0, [5], "0.00,35.20"],
    [
      "the 5 voided and billed as 2 and 3 (W-3856: 44.00)",
      six,
      [5, 1],
      0,
      [2, 3],
      "0.00,17.60,17.60",
    ],
    ["12, 2 free, less 10.00", { ...six, units: 12, free: 2, less: 10 }, [11, 1], -1, [], "90.00,0.00"], // prettier-ignore
    ["the same in three", { ...six, units: 12, free: 2, less: 10 }, [4, 4, 4], -1, [], "36.00,27.00,27.00"], // prettier-ignore
    ["6 boxes of 4, 1 free, less 30.00", { ...boxes, units: 6, free: 1, less: 30 }, [20, 4], -1, [], "70.00,0.00"], // prettier-ignore
    ["3 boxes of 4, 1 free, less 6.00, the 7 again (W-3856: 17.00 last)", { ...boxes, units: 3, free: 1, less: 6 }, [4, 7, 1], 1, [7], "17.00,0.00,12.75"], // prettier-ignore
    ["4 boxes of 4, 2 free, all of it off", { ...boxes, units: 4, free: 2, less: 40 }, [7, 1, 8], -1, [], "0.00,0.00,0.00"], // prettier-ignore
    ["every unit free, less 5.00", { ...six, free: 6, less: 5 }, [5, 1], -1, [], "0.00,0.00"],
  ])("%s", (_name, l, bills, v, parts, amounts) => {
    const { rows } = billed(fns, l, bills, v, parts);
    expect(rows.map((r) => Number(r.subtotal).toFixed(2)).join()).toBe(amounts);
    expect(rows.map((r) => r.lineDiscount)).toEqual(rows.map(() => null));
  });
});
