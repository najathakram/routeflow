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

  it("the first bill of a line takes its share of the discount", () => {
    for (const s of part) {
      const w = new OneLine(fns, s);
      for (const units of s.bills) w.bill(units);
      expect(w.rows().map((_, i) => w.box(i))).toEqual(s.bills.map((n) => (s.less * n) / 10));
    }
  });
});
