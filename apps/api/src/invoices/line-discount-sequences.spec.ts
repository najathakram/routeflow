import { InvoicesService } from "./invoices.service";
import { planEditedLines } from "./invoice-edit-figures";
import { saveTyped } from "./line-discount-share";
import { recomputeOrderFromInvoices } from "./order-backsync";
import { planPartialPriceFollow } from "./partial-price-follow";
import {
  OneLine,
  billsAfter,
  play,
  sequences,
  type Fns,
  type Sequence,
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
const all = sequences(3647, 2000).filter((s) => s.unit !== "free");

/** Plain arithmetic, on purpose with nothing imported: the greater of 0.00 and price x units - discount. */
const right = (row: any, size: number, discount: number) =>
  Math.max(0, Math.round(((Number(row.unitPrice) * Number(row.qty)) / size - discount) * 100)) /
  100;

describe("W-3647: a line's discount through any two or three saves", () => {
  it("one bill of the whole line: its amount is price x quantity less the last typed discount, and nothing is refused", async () => {
    const wrong: string[] = [];
    let checks = 0;
    for (const [n, s] of all.entries()) {
      let own = s.less;
      await play(fns, s, (w, step, did) => {
        checks += 1;
        const [row] = w.rows();
        const typed = step?.do === "page" ? step : null;
        // live refuses it too: a discount typed above what the goods are worth
        const at = {
          qty: (typed?.qty ?? NaN) * w.size || row.qty,
          unitPrice: typed?.price ?? row.unitPrice,
        };
        const over = (typed?.discount ?? 0) > 0 && right(at, w.size, 0) < typed!.discount!;
        if (did === false && !over) wrong.push(`${n} ${JSON.stringify(s)}: refused`);
        if (!did) return;
        own = typed?.discount ?? own;
        const got = [Number(row.subtotal), w.box(0), w.line()[1]].join();
        const want = [right(row, w.size, own), own, own].join();
        if (got !== want) wrong.push(`${n} ${JSON.stringify(s)}: ${got} for ${want}`);
      });
    }
    expect(wrong).toEqual([]);
    expect(checks).toBeGreaterThan(1500);
  });

  /** Pieces at 20.00: every live bill's amount [the discount it records], what is left to bill, and the order's line. */
  type Case = [string, { less?: number; led?: boolean; bills: number[] }, Step[], string];
  const WHOLE: Case[] = [
    [
      "voided first, a line without a discount",
      { bills: [10] },
      [
        { do: "void", bill: 0 },
        { do: "bill", units: 10 },
      ],
      "200.00 [null] = 200.00",
    ],
    [
      "the order's price to 18.00",
      { less: 10, bills: [10] },
      [{ do: "order", price: 18 }],
      "170.00 [10] = 170.00",
    ],
    [
      "4.00 typed, the order to 12",
      { less: 10, bills: [10] },
      [
        { do: "page", bill: 0, discount: 4 },
        { do: "order", qty: 12 },
      ],
      "196.00 [4] + 40.00 to bill = 236.00",
    ],
    [
      "10 sent, the order to 12, the last 2 carry none of it",
      { less: 10, bills: [10] },
      [
        { do: "send", bill: 0 },
        { do: "order", qty: 12 },
        { do: "bill", units: 2 },
      ],
      "190.00 [10] + 40.00 [null] = 230.00",
    ],
    [
      "the same, the last 2 on two bills",
      { less: 10, bills: [10] },
      [
        { do: "send", bill: 0 },
        { do: "order", qty: 12 },
        { do: "bill", units: 1 },
        { do: "bill", units: 1 },
      ],
      "190.00 [10] + 20.00 [null] + 20.00 [null] = 230.00",
    ],
    [
      "old, its one bill made again from the order",
      { less: 10, bills: [10] },
      [{ do: "old" }, { do: "elsewhere" }],
      "190.00 [0] = 190.00",
    ],
  ];
  /** From its first bill of a part, or a void one, a line's amounts are the ones it had before W-3647. */
  const AS_BEFORE: Case[] = [
    [
      "bills of 6 and 4, the 4 voided and billed again",
      { less: 10, bills: [6, 4] },
      [
        { do: "void", bill: 1 },
        { do: "bill", units: 4 },
      ],
      "114.00 [null] + 76.00 [null] = 190.00",
    ],
    [
      "0.00 typed on the first of two",
      { less: 10, bills: [6, 4] },
      [{ do: "page", bill: 0, discount: 0 }],
      "114.00 [null] + 76.00 [null] = 190.00",
    ],
    [
      "a bill of 6, the order to 12, the other 6",
      { less: 10, bills: [6] },
      [
        { do: "order", qty: 12 },
        { do: "bill", units: 6 },
      ],
      "120.00 [null] + 120.00 [null] = 240.00",
    ],
    [
      "the 6 to 18.00 on its page, then the 4",
      { less: 10, bills: [6] },
      [
        { do: "page", bill: 0, price: 18 },
        { do: "bill", units: 4 },
      ],
      "108.00 [null] + 76.00 [null] = 190.00",
    ],
    [
      "the same where the invoice leads",
      { less: 10, led: true, bills: [6] },
      [
        { do: "page", bill: 0, price: 18 },
        { do: "bill", units: 4 },
      ],
      "108.00 [null] + 72.00 [null] = 180.00",
    ],
    [
      "8.00 typed on the 6, the order's price to 18.00",
      { less: 10, bills: [6, 4] },
      [
        { do: "page", bill: 0, discount: 8 },
        { do: "order", price: 18 },
      ],
      "108.00 [null] + 72.00 [null] = 180.00",
    ],
    [
      "one of two cut to 3, the last 2 billed",
      { less: 10, bills: [5, 5] },
      [
        { do: "page", bill: 1, qty: 3 },
        { do: "bill", units: 2 },
      ],
      "95.00 [null] + 60.00 [null] + 38.00 [null] = 190.00",
    ],
    [
      "both voided, billed again as one: it does not come back",
      { less: 10, bills: [6, 4] },
      [
        { do: "void", bill: 0 },
        { do: "void", bill: 0 },
        { do: "bill", units: 10 },
        { do: "order", price: 18 },
      ],
      "180.00 [null] = 180.00",
    ],
    [
      "a whole bill voided and made again, the order's price to 18.00",
      { less: 10, bills: [10] },
      [
        { do: "void", bill: 0 },
        { do: "bill", units: 10 },
        { do: "order", price: 18 },
      ],
      "180.00 [null] = 180.00",
    ],
    [
      "the order's price to 18.00, voided and made again: its box shows the 30.00, so 0.00 typed takes it off",
      { less: 30, bills: [10] },
      [
        { do: "order", price: 18 },
        { do: "void", bill: 0 },
        { do: "bill", units: 10 },
        { do: "page", bill: 0, discount: 0 },
      ],
      "180.00 [null] = 180.00",
    ],
    [
      "voided and made again, to 2.00: worth less than its 30.00, and saved",
      { less: 30, bills: [10] },
      [
        { do: "void", bill: 0 },
        { do: "bill", units: 10 },
        { do: "page", bill: 0, price: 2 },
      ],
      "0.00 [null] = 0.00",
    ],
    [
      "a whole bill voided, the order's price to 18.00, billed again",
      { less: 10, bills: [10] },
      [
        { do: "void", bill: 0 },
        { do: "order", price: 18 },
        { do: "bill", units: 10 },
      ],
      "180.00 [null] = 180.00",
    ],
    [
      "a whole bill voided, 6 billed, 5.00 typed on it",
      { less: 10, led: true, bills: [10] },
      [
        { do: "void", bill: 0 },
        { do: "bill", units: 6 },
        { do: "page", bill: 0, discount: 5 },
      ],
      "115.00 [null] + 76.67 to bill = 191.67",
    ],
    [
      "old, billed 6 and 4, 3.00 typed on the 6",
      { less: 10, bills: [6] },
      [{ do: "old" }, { do: "bill", units: 4 }, { do: "page", bill: 0, discount: 3 }],
      "117.00 [null] + 76.00 [null] = 193.00",
    ],
  ];
  it.each([...WHOLE, ...AS_BEFORE])("%s", async (_name, line, steps, want) => {
    expect(await billsAfter(fns, line, steps)).toBe(want);
  });
});
