import { InvoicesService } from "./invoices.service";
import { planEditedLines } from "./invoice-edit-figures";
import { saveTyped } from "./line-discount-share";
import { recomputeOrderFromInvoices } from "./order-backsync";
import { planPartialPriceFollow } from "./partial-price-follow";
import {
  OneLine,
  play,
  sequences,
  type Fns,
  type Sequence,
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
const whole = sequences(3647, 2000, false);
const part = sequences(3783, 1000, true);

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
      for (const [n, s] of all.entries()) {
        const own: number[] = [];
        const blended: boolean[] = [];
        let prices: number[] = [];
        let at = -1;
        await play(fns, s, (w, step, did) => {
          at += 1;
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
          if (step?.do === "elsewhere" && new Set(prices).size > 1)
            prices.forEach((_, i) => (blended[i] = true));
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
    },
  );

  it("each bill of a line takes the discount's share of what it is paid for: a free unit takes none", () => {
    for (const s of part) {
      const w = new OneLine(fns, s);
      for (const units of s.bills) w.bill(units);
      const paid = s.bills.map((n, i) => n - Number(w.rows()[i].promoFreeUnits ?? 0));
      const all = s.unit === "free" ? 8 : 10;
      expect(w.rows().map((_, i) => w.box(i))).toEqual(paid.map((n) => (s.less * n) / all));
    }
  });

  /** Every split of a line into two or three bills, in pieces and in boxes with loose pieces, with and without free units. */
  const splits = (qty: number, step: number) => {
    const all: number[][] = [];
    for (let a = 1; a < qty; a += step) {
      all.push([a, qty - a]);
      for (let b = 1; a + b < qty; b += step) all.push([a, b, qty - a - b]);
    }
    return all;
  };
  type Line = { units: number; size: number; loose?: number; free: number; price: number; less: number }; // prettier-ignore
  /** The rows of these bills, made in this order; `v` is voided after them and billed again as `parts`. */
  const billed = (l: Line, bills: number[], v = -1, parts: number[] = []) => {
    const { units, size, loose = 0 } = l;
    const [qty, goods] = [units * size + loose, (units - l.free + loose / size) * l.price];
    const lineAmount = Math.max(0, Math.round((goods - l.less) * 100 + 1e-6) / 100);
    const li = {
      ...{ id: "line", productId: "p", qty, unitPrice: l.price, promoFreeUnits: l.free },
      ...(size > 1 ? { boxes: units, pieces: loose, unitsPerBox: size } : { boxes: null }),
      ...{ subtotal: lineAmount, lineDiscount: l.less, product: { name: "A", unitsPerBox: size } },
      invoiceItems: [] as any[],
    };
    const bill = (n: number) => {
      const priorBilledQty = li.invoiceItems.reduce((sum, r) => sum + r.qty, 0);
      li.invoiceItems.push({ ...fns.build(li, n, null, { priorBilledQty }), invoiceId: "i" });
    };
    bills.forEach(bill);
    if (v >= 0) li.invoiceItems.splice(v, 1);
    parts.forEach(bill);
    return { lineAmount, rows: li.invoiceItems };
  };
  /** What is wrong with them: they come to the line's amount, its discount and its free units, and none is below 0.00. */
  const faults = (l: Line, { lineAmount, rows }: ReturnType<typeof billed>) => {
    const sum = (k: string) => rows.reduce((n, r) => n + Number(r[k]), 0).toFixed(2);
    const got = [sum("subtotal"), sum("lineDiscount"), sum("promoFreeUnits")].join();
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
            for (const free of [0, 1, 2, units].filter(
              (n, i, a) => n <= units && a.indexOf(n) === i,
            ))
              for (const price of [3.33, 10])
                for (const less of [0, 0.01, 6, 30, 1000])
                  for (const bills of splits(
                    units * size + loose,
                    size > 6 ? 7 : size > 1 ? 3 : 1,
                  )) {
                    const l = { units, size, loose, free, price, less };
                    const again = bills.flatMap((n, v) => [
                      [v, n],
                      ...(n > 1 ? [[v, 1, n - 1]] : []),
                    ]);
                    for (const [v, ...parts] of voids ? again : [[-1]]) {
                      count += 1;
                      const fault = faults(l, billed(l, bills, v, parts));
                      if (fault) wrong.push(`${bills}, void ${v}, ${parts}: ${fault}`);
                    }
                  }
      expect(wrong.slice(0, 20)).toEqual([]);
      expect(count).toBeGreaterThan(voids ? 30_000 : 10_000);
    },
    120_000,
  );

  const six = { units: 6, size: 1, free: 1, price: 10, less: 6 };
  const boxes = { size: 4, price: 20 };
  it.each<[string, Line, number[], number, number[], string]>([
    ["6 at 10.00, 1 free, less 6.00", six, [5, 1], -1, [], "44.00,0.00"],
    ["the same, the free one first", six, [1, 5], -1, [], "8.80,35.20"],
    ["the same in three", six, [2, 2, 2], -1, [], "17.60,17.60,8.80"],
    ["the 5 voided and billed again", six, [5, 1], 0, [5], "0.00,44.00"],
    ["the 5 voided and billed as 2 and 3", six, [5, 1], 0, [2, 3], "0.00,17.60,26.40"],
    ["12, 2 free, less 10.00", { ...six, units: 12, free: 2, less: 10 }, [11, 1], -1, [], "90.00,0.00"], // prettier-ignore
    ["the same in three", { ...six, units: 12, free: 2, less: 10 }, [4, 4, 4], -1, [], "36.00,27.00,27.00"], // prettier-ignore
    ["6 boxes of 4, 1 free, less 30.00", { ...boxes, units: 6, free: 1, less: 30 }, [20, 4], -1, [], "70.00,0.00"], // prettier-ignore
    ["3 boxes of 4, 1 free, less 6.00, the 7 again", { ...boxes, units: 3, free: 1, less: 6 }, [4, 7, 1], 1, [7], "17.00,0.00,17.00"], // prettier-ignore
    ["4 boxes of 4, 2 free, all of it off", { ...boxes, units: 4, free: 2, less: 40 }, [7, 1, 8], -1, [], "0.00,0.00,0.00"], // prettier-ignore
    ["2 boxes of 6, all of it off", { units: 2, size: 6, free: 0, price: 10, less: 20 }, [1, 1, 10], -1, [], "0.00,0.00,0.00"], // prettier-ignore
    ["every unit free, less 5.00", { ...six, free: 6, less: 5 }, [5, 1], -1, [], "0.00,0.00"],
  ])("%s", (_name, l, bills, v, parts, amounts) => {
    const made = billed(l, bills, v, parts);
    expect([made.rows.map(amount).join(), faults(l, made)]).toEqual([amounts, ""]);
  });
});
