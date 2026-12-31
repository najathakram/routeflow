import { InvoicesService } from "./invoices.service";
import { planEditedLines } from "./invoice-edit-figures";
import { saveTyped } from "./line-discount-share";
import { recomputeOrderFromInvoices } from "./order-backsync";
import { planPartialPriceFollow } from "./partial-price-follow";
import {
  OneLine,
  billed,
  billsAfter,
  play,
  sequences,
  type Fns,
  type Goods,
  type Sequence,
  type Step,
  type Unit,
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
// free units, and an order edit of a line on two bills: `line-discount-parts.w3856.spec.ts`
const paid = (s: Sequence) => s.unit !== "free";
const whole = sequences(3647, 2000, false).filter(paid);
const part = sequences(3783, 1000, true).filter(paid);

/** Plain arithmetic, on purpose with nothing imported: the greater of 0.00 and price x paid units - discount. */
const SIZE: Record<Unit, number> = { piece: 1, box: 12, free: 12 };
const right = (row: any, unit: Unit, discount: number) => {
  const paid = Number(row.qty) / SIZE[unit] - Number(row.promoFreeUnits ?? 0);
  return (Math.max(0, Math.round((Number(row.unitPrice) * paid - discount) * 100)) / 100).toFixed(
    2,
  );
};
const amount = (row: any) => Number(row.subtotal).toFixed(2);
const fail = (n: number, s: Sequence, what: string) => `${n} ${JSON.stringify(s)}: ${what}`;

const wasWorth = (w: OneLine, step: { bill: number; price?: number; qty?: number }, unit: Unit) => {
  const row = w.rows()[step.bill];
  const qty = step.qty == null ? row.qty : step.qty * SIZE[unit];
  return Number(right({ ...row, qty, unitPrice: step.price ?? row.unitPrice }, unit, 0));
};

describe("W-3647: a line's discount through any two or three saves", () => {
  it.each([
    ["one bill of the whole line", whole],
    ["bills of a part each", part],
  ])(
    "%s: every amount is price x quantity less the last typed discount, and nothing is refused",
    async (_name, all) => {
      const wrong: string[] = [];
      let checks = 0;
      for (const [n, s] of all.entries()) {
        const own: number[] = [];
        let split = false;
        const blended: boolean[] = [];
        let prices: number[] = [];
        let at = -1;
        await play(fns, s, (w, step, did) => {
          at += 1;
          split ||= step?.do === "elsewhere" && w.rows().length > 1;
          if (split) return;
          checks += 1;
          const page = step?.do === "page" ? step : null;
          // live refuses it too: a discount typed above what the goods are worth
          if (
            did === false &&
            !(page!.discount! > 0 && wasWorth(w, page!, s.unit) < page!.discount!)
          )
            wrong.push(fail(n, s, `step ${at} refused`));
          if (page && did) {
            own[page.bill] = page.discount ?? own[page.bill];
            blended[page.bill] = false;
          }
          // an order line holds one price: bills at two prices share its amount, as live does with no discount at all
          if (step?.do === "rest" && new Set(prices).size > 1) blended[w.rows().length - 1] = true;
          prices = w.rows().map((r) => Number(r.unitPrice));
          w.rows().forEach((row, i) => {
            own[i] ??= w.box(i); // its part when it is made
            if (blended[i]) return;
            const want = `${right(row, s.unit, own[i])}, box ${own[i]}`;
            const got = `${amount(row)}, box ${w.box(i)}`;
            if (did && got !== want)
              wrong.push(fail(n, s, `step ${at}, bill ${i + 1}: ${got} for ${want}`));
          });
          const [, discount] = w.line();
          const sum = own.reduce((a, b) => a + b, 0);
          // billed whole, the line gives what its bills give; else never less than they do
          if (did && (w.left() > 0 ? discount < sum - 0.005 : Math.abs(discount - sum) > 0.005))
            wrong.push(fail(n, s, `step ${at}: the line gives ${discount}, its bills ${sum}`));
        });
      }
      expect(wrong).toEqual([]);
      expect(checks).toBeGreaterThan(1500);
    },
  );

  it("each bill of a line takes the discount's share of its quantity", () => {
    for (const s of part) {
      const w = new OneLine(fns, s);
      for (const units of s.bills) w.bill(units);
      expect(w.rows().map((_, i) => w.box(i))).toEqual(s.bills.map((n) => (s.less * n) / 10));
    }
  });

  /** W-3783: pieces at 20.00. The amount of every live bill [its discount], what is left to bill, and the order's line. */
  const PARTS: Array<[string, { less?: number; led?: boolean; bills: number[] }, Step[], string]> =
    [
      [
        "the 4 voided and billed again",
        { less: 10, bills: [6, 4] },
        [
          { do: "void", bill: 1 },
          { do: "bill", units: 4 },
        ],
        "114.00 [6] + 76.00 [4] = 190.00",
      ],
      [
        "0.00 typed on the first",
        { less: 10, bills: [6, 4] },
        [{ do: "page", bill: 0, discount: 0 }],
        "120.00 [0] + 76.00 [4] = 196.00",
      ],
      [
        "bills of 4, 3 and 3, 8.00 typed on the first",
        { less: 10, bills: [4, 3, 3] },
        [{ do: "page", bill: 0, discount: 8 }],
        "72.00 [8] + 57.00 [3] + 57.00 [3] = 186.00",
      ],
      [
        "billed whole, the order to 20, the second 10",
        { less: 10, bills: [10] },
        [
          { do: "send", bill: 0 },
          { do: "order", qty: 20 },
          { do: "bill", units: 10 },
        ],
        "190.00 [10] + 200.00 [0] = 390.00",
      ],
      [
        "a bill of 6, the order to 12, the other 6",
        { less: 10, bills: [6] },
        [
          { do: "order", qty: 12 },
          { do: "bill", units: 6 },
        ],
        "114.00 [6] + 116.00 [4] = 230.00",
      ],
      [
        "the 4 voided, the order's price to 18.00",
        { less: 10, bills: [6, 4] },
        [
          { do: "void", bill: 1 },
          { do: "order", price: 18 },
        ],
        "102.00 [6] + 68.00 to bill = 170.00",
      ],
      [
        "the 6 to 18.00 on its page, then the 4",
        { less: 10, bills: [6] },
        [
          { do: "page", bill: 0, price: 18 },
          { do: "bill", units: 4 },
          { do: "page", bill: 0 },
        ],
        "102.00 [6] + 76.00 [4] = 178.00",
      ],
      [
        "8.00 typed before the second bill",
        { less: 10, bills: [6] },
        [
          { do: "page", bill: 0, discount: 8 },
          { do: "bill", units: 4 },
        ],
        "112.00 [8] + 76.00 [4] = 188.00",
      ],
      [
        "8.00 typed after it, the second voided and billed again",
        { less: 10, bills: [6, 4] },
        [
          { do: "page", bill: 0, discount: 8 },
          { do: "void", bill: 1 },
          { do: "bill", units: 4 },
        ],
        "112.00 [8] + 76.00 [4] = 188.00",
      ],
      [
        "8.00 typed after it, the first voided and billed again",
        { less: 10, bills: [6, 4] },
        [
          { do: "page", bill: 0, discount: 8 },
          { do: "void", bill: 0 },
          { do: "bill", units: 6 },
        ],
        "76.00 [4] + 112.00 [8] = 188.00",
      ],
      [
        "8.00 typed between a void and the next bill",
        { less: 10, bills: [6, 4] },
        [
          { do: "void", bill: 1 },
          { do: "page", bill: 0, discount: 8 },
          { do: "bill", units: 4 },
        ],
        "112.00 [8] + 76.00 [4] = 188.00",
      ],
      [
        "old, none typed: as before the columns",
        { less: 10, bills: [6] },
        [{ do: "old" }, { do: "bill", units: 4 }],
        "114.00 [null] + 76.00 [null] = 190.00",
      ],
      [
        "an old void bill, 6.00 typed on the live one of 6, the order to 8: as before the columns",
        { led: true, bills: [10] },
        [
          { do: "old" },
          { do: "void", bill: 0 },
          { do: "bill", units: 6 },
          { do: "page", bill: 0, discount: 6 },
          { do: "order", qty: 8 },
        ],
        "120.00 [null] + 40.00 to bill = 160.00",
      ],
      [
        "the same, 30.00 typed",
        { led: true, bills: [10] },
        [
          { do: "old" },
          { do: "void", bill: 0 },
          { do: "bill", units: 6 },
          { do: "page", bill: 0, discount: 30 },
          { do: "order", qty: 8 },
        ],
        "120.00 [null] + 40.00 to bill = 160.00",
      ],
      [
        "the same, 6.00 typed, the order's price to 18.00",
        { led: true, bills: [10] },
        [
          { do: "old" },
          { do: "void", bill: 0 },
          { do: "bill", units: 6 },
          { do: "page", bill: 0, discount: 6 },
          { do: "order", price: 18 },
        ],
        "108.00 [null] + 72.00 to bill = 180.00",
      ],
      [
        "one of two bills to 25.00, voided, billed again",
        { less: 10, bills: [5, 5] },
        [
          { do: "page", bill: 1, price: 25 },
          { do: "void", bill: 1 },
          { do: "bill", units: 5 },
        ],
        "95.00 [5] + 120.00 [5] = 215.00",
      ],
      [
        "the same, billed again as 2 and 3",
        { less: 10, bills: [5, 5] },
        [
          { do: "page", bill: 1, price: 25 },
          { do: "void", bill: 1 },
          { do: "bill", units: 2 },
          { do: "bill", units: 3 },
        ],
        "95.00 [5] + 48.00 [2] + 72.00 [3] = 215.00",
      ],
      [
        "the same, the other one voided",
        { less: 10, bills: [5, 5] },
        [
          { do: "page", bill: 1, price: 25 },
          { do: "void", bill: 0 },
          { do: "bill", units: 5 },
        ],
        "120.00 [5] + 95.00 [5] = 215.00",
      ],
      [
        "the same, the live bill to 30.00 by hand before the 5",
        { less: 10, bills: [5, 5] },
        [
          { do: "page", bill: 1, price: 25 },
          { do: "void", bill: 1 },
          { do: "page", bill: 0, price: 30 },
          { do: "bill", units: 5 },
          { do: "page", bill: 0 },
        ],
        "145.00 [5] + 120.00 [5] = 265.00",
      ],
      [
        "the same, the live bill to 0.00 by hand before the 5",
        { less: 10, bills: [5, 5] },
        [
          { do: "page", bill: 1, price: 25 },
          { do: "void", bill: 1 },
          { do: "page", bill: 0, price: 0 },
          { do: "bill", units: 5 },
          { do: "page", bill: 0 },
        ],
        "0.00 [5] + 120.00 [5] = 120.00",
      ],
      [
        "6 to 30.00, the 4 billed as 2, the 6 voided: the 8 open ones as last billed",
        { less: 30, bills: [6, 4] },
        [
          { do: "page", bill: 0, price: 30 },
          { do: "void", bill: 1 },
          { do: "bill", units: 2 },
          { do: "void", bill: 0 },
        ],
        "34.00 [6] + 196.00 to bill = 230.00",
      ],
      [
        "both voided, the 4 at 30.00: the next 6 and 4 come to the line",
        { less: 10, bills: [6, 4] },
        [
          { do: "page", bill: 1, price: 30 },
          { do: "void", bill: 0 },
          { do: "void", bill: 0 },
          { do: "bill", units: 6 },
        ],
        "138.00 [6] + 92.00 to bill = 230.00",
      ],
      [
        "old, one to 25.00, one voided, 5.00 typed: as before the columns",
        { bills: [3, 3, 4] },
        [
          { do: "old" },
          { do: "page", bill: 2, price: 25 },
          { do: "void", bill: 0 },
          { do: "page", bill: 0, discount: 5 },
        ],
        "55.00 [5] + 100.00 [0] + 66.00 to bill = 220.00",
      ],
      [
        "old, billed in part: what is left to bill is no further from right (95.00) than before the columns",
        { less: 10, bills: [6] },
        [
          { do: "old" },
          { do: "bill", units: 4 },
          { do: "page", bill: 1, price: 25, discount: 5 },
          { do: "void", bill: 1 },
          { do: "page", bill: 0, discount: 3 },
        ],
        "117.00 [3] + 83.60 to bill = 209.00",
      ],
      [
        "one bill at a time: 30.00 less 5.00, voided, 3 billed, cut to 2 at 18.00: 8 at 20.00 less 3.50",
        { bills: [5] },
        [
          { do: "page", bill: 0, price: 30, qty: 2, discount: 5 },
          { do: "void", bill: 0 },
          { do: "bill", units: 3 },
          { do: "page", bill: 0, price: 18, qty: 2, discount: 0 },
        ],
        "36.00 [0] + 156.50 to bill = 196.50",
      ],
      [
        "one bill at a time: voided, 5 billed, the order to 22.00, cut to 3 at 25.00: 7 at 22.00 less 5.00",
        { less: 10, bills: [10] },
        [
          { do: "void", bill: 0 },
          { do: "bill", units: 5 },
          { do: "order", price: 22 },
          { do: "page", bill: 0, price: 25, qty: 3, discount: 0 },
        ],
        "75.00 [0] + 149.00 to bill = 215.00",
      ],
      [
        "one bill at a time: 30.00 less 4.00, voided, 4 billed, to 18.00: 6 at 20.00 less 4.80",
        { less: 10, bills: [6] },
        [
          { do: "page", bill: 0, price: 30, discount: 4 },
          { do: "void", bill: 0 },
          { do: "bill", units: 4 },
          { do: "page", bill: 0, price: 18 },
        ],
        "68.80 [3.2] + 115.20 to bill = 192.00",
      ],
      [
        "one of two to 25.00, voided, billed again, no discount: as before",
        { bills: [5, 5] },
        [
          { do: "page", bill: 1, price: 25 },
          { do: "void", bill: 1 },
          { do: "bill", units: 5 },
          { do: "page", bill: 0 },
        ],
        "100.00 [0] + 112.50 [0] = 212.50",
      ],
      [
        "10 sent, the order to 12, the last 2 carry none of it",
        { less: 10, bills: [10] },
        [
          { do: "send", bill: 0 },
          { do: "order", qty: 12 },
          { do: "bill", units: 2 },
        ],
        "190.00 [10] + 40.00 [0] = 230.00",
      ],
      [
        "less 10.00, one of two to 18.00 less 8.00, voided, billed again",
        { less: 10, bills: [5, 5] },
        [
          { do: "page", bill: 1, price: 18, discount: 8 },
          { do: "void", bill: 1 },
          { do: "bill", units: 5 },
        ],
        "95.00 [5] + 82.00 [8] = 177.00",
      ],
      [
        "less 10.00, one of two to 19.00 less 8.00, voided, billed again",
        { less: 10, bills: [5, 5] },
        [
          { do: "page", bill: 1, price: 19, discount: 8 },
          { do: "void", bill: 1 },
          { do: "bill", units: 5 },
        ],
        "95.00 [5] + 87.00 [8] = 182.00",
      ],
      [
        "less 30.00, one of two to 18.00 less 8.00, voided, billed again",
        { less: 30, bills: [5, 5] },
        [
          { do: "page", bill: 1, price: 18, discount: 8 },
          { do: "void", bill: 1 },
          { do: "bill", units: 5 },
        ],
        "85.00 [15] + 82.00 [8] = 167.00",
      ],
      [
        "less 30.00, one of two to 19.00 less 8.00, voided, billed again",
        { less: 30, bills: [5, 5] },
        [
          { do: "page", bill: 1, price: 19, discount: 8 },
          { do: "void", bill: 1 },
          { do: "bill", units: 5 },
        ],
        "85.00 [15] + 87.00 [8] = 172.00",
      ],
      [
        "less 10.00, one of two to 19.00 alone, voided, billed again",
        { less: 10, bills: [5, 5] },
        [
          { do: "page", bill: 1, price: 19 },
          { do: "void", bill: 1 },
          { do: "bill", units: 5 },
        ],
        "95.00 [5] + 90.00 [5] = 185.00",
      ],
      [
        "the 4 to 18.00 less 0.00, later cut to 1, the last 3 billed",
        { less: 10, bills: [6, 4] },
        [
          { do: "page", bill: 1, price: 18, discount: 0 },
          { do: "page", bill: 1, qty: 1 },
          { do: "bill", units: 3 },
        ],
        "114.00 [6] + 18.00 [0] + 54.00 [0] = 186.00",
      ],
      [
        "one of two to 25.00, later cut to 3, the last 2 billed",
        { less: 10, bills: [5, 5] },
        [
          { do: "page", bill: 1, price: 25 },
          { do: "page", bill: 1, qty: 3 },
          { do: "bill", units: 2 },
        ],
        "95.00 [5] + 70.00 [5] + 50.00 [0] = 215.00",
      ],
    ];
  it.each(PARTS)("%s", async (_name, line, steps, want) => {
    expect(await billsAfter(fns, line, steps)).toBe(want);
  });

  /** Every split of a line into two or three bills, in pieces and in boxes with loose pieces. */
  const splits = (qty: number, step: number) => {
    const all: number[][] = [];
    for (let a = 1; a < qty; a += step) {
      all.push([a, qty - a]);
      for (let b = 1; a + b < qty; b += step) all.push([a, b, qty - a - b]);
    }
    return all;
  };
  /** What is wrong with them: they come to the line's amount, its discount and its free units, and none is below 0.00. */
  const faults = (l: Goods, { lineAmount, rows }: ReturnType<typeof billed>) => {
    const sum = (k: string) => rows.reduce((n, r) => n + Number(r[k]), 0).toFixed(2);
    // no discount: a cent off once one was voided, as before W-3647
    const cent = !l.less && Math.abs(Number(sum("subtotal")) - lineAmount) < 0.011;
    const got = [
      cent ? lineAmount.toFixed(2) : sum("subtotal"),
      sum("lineDiscount"),
      sum("promoFreeUnits"),
    ].join();
    const want = [lineAmount, l.less, l.free].map((n) => n.toFixed(2)).join();
    const below = rows.some((r) => r.subtotal < 0 || r.discount < 0 || r.lineDiscount < 0);
    return got !== want || below ? `${JSON.stringify(l)}: ${rows.map(amount)}, ${got} for ${want}` : ""; // prettier-ignore
  };

  it.each([
    ["made in order", false],
    ["with any one of them voided and billed again, whole or in two", true],
  ])(
    "the bills of a line come to its amount, %s",
    (_name, voids) => {
      const wrong: string[] = [];
      let count = 0;
      for (const size of [1, 4, 12])
        for (const units of size > 1 ? [2, 3, 4] : [2, 6, 12])
          for (const loose of size > 1 ? [0, 1] : [0])
            for (const price of [3.33, 10])
              for (const less of [0, 0.01, 6, 30, 1000])
                for (const bills of splits(units * size + loose, size > 6 ? 7 : size > 1 ? 3 : 1)) {
                  const l = { units, size, loose, free: 0, price, less };
                  const again = bills.flatMap((n, v) => [
                    [v, n],
                    ...(n > 1 ? [[v, 1, n - 1]] : []),
                  ]);
                  for (const [v, ...parts] of voids ? again : [[-1]]) {
                    count += 1;
                    const fault = faults(l, billed(fns, l, bills, v, parts));
                    if (fault) wrong.push(`${bills}, void ${v}, ${parts}: ${fault}`);
                  }
                }
      expect(wrong.slice(0, 20)).toEqual([]);
      expect(count).toBeGreaterThan(voids ? 10_000 : 3_000);
    },
    120_000,
  );

  it("2 boxes of 6, all of it off, billed 1, 1 and 10", () => {
    const l = { units: 2, size: 6, free: 0, price: 10, less: 20 };
    const made = billed(fns, l, [1, 1, 10]);
    expect([made.rows.map(amount).join(), faults(l, made)]).toEqual(["0.00,0.00,0.00", ""]);
  });
});
