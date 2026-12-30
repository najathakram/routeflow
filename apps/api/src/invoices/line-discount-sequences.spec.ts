import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fillLineDiscounts, withLineDiscounts } from "../orders/line-discounts";
import { InvoicesService } from "./invoices.service";
import { planEditedLines } from "./invoice-edit-figures";
import { saveTyped } from "./line-discount-share";
import { recomputeOrderFromInvoices } from "./order-backsync";
import { planPartialPriceFollow } from "./partial-price-follow";
import {
  play,
  sequences,
  type Fns,
  type Sequence,
  type Unit,
} from "./testing/line-discount-memory";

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

const live: { part: string[]; wholeRefused: number[][] } = JSON.parse(
  readFileSync(join(__dirname, "testing/line-discount-part-bills.live.json"), "utf8"),
);
const fns: Fns = {
  build: (InvoicesService.prototype as any).buildInvoiceItemData,
  plan: planEditedLines as Fns["plan"],
  sync: recomputeOrderFromInvoices as Fns["sync"],
  follow: planPartialPriceFollow as Fns["follow"],
  own: { fill: fillLineDiscounts, shown: withLineDiscounts },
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

describe("W-3647: a line's discount through any two or three saves", () => {
  it("whole bill: every amount is price x quantity less the last typed discount, and the box shows it", async () => {
    const wrong: string[] = [];
    for (const [n, s] of whole.entries()) {
      let typed = s.less;
      await play(fns, s, async (w, step, did) => {
        if (!did) return;
        if (step?.do === "page") typed = step.discount ?? typed;
        const [row] = w.rows();
        const want = `${right(row, s.unit, typed)}, box ${typed}`;
        const got = `${amount(row)}, box ${await w.box(0)}`;
        if (got !== want) wrong.push(fail(n, s, `${got} for ${want}`));
      });
    }
    expect(wrong).toEqual([]);
  });

  it("part bill: every amount is right, or live's to the cent", async () => {
    const wrong: string[] = [];
    for (const [n, s] of part.entries()) {
      const was = live.part[n].split(" > ").map((x) => x.split(" + "));
      const own: number[] = [];
      let at = -1;
      await play(fns, s, (w, step, did) => {
        at += 1;
        if (step?.do === "page" && did) own[step.bill] = step.discount ?? own[step.bill];
        w.rows().forEach((row, i) => {
          const paid = Number(row.qty) / w.size - Number(row.promoFreeUnits ?? 0);
          own[i] ??= (s.less * paid) / (s.unit === "free" ? 8 : 10); // its share when it is made
          if (!did) return;
          const ok = [right(row, s.unit, own[i]), was[at]?.[i]];
          if (!ok.includes(amount(row)))
            wrong.push(
              fail(n, s, `step ${at}, bill ${i + 1}: ${amount(row)} for ${ok.join(" or live's ")}`),
            );
        });
      });
    }
    expect(wrong).toEqual([]);
  });

  it("no save is refused that live takes", async () => {
    const refused = async (all: Sequence[]) => {
      const out: number[][] = [];
      for (const [n, s] of all.entries()) {
        const seen = await play(fns, s);
        if (seen.at(-1) === "refused") out.push([n, seen.length - 1]);
      }
      return out;
    };
    const liveEnds = new Map(live.wholeRefused.map(([n, step]) => [n, step]));
    const newWhole = (await refused(whole)).filter(([n, at]) => !((liveEnds.get(n) ?? 9) <= at));
    const newPart = (await refused(part)).filter(([n, at]) => {
      const seen = live.part[n].split(" > ");
      return !(seen.at(-1) === "refused" && seen.length - 1 <= at);
    });
    expect({ newWhole, newPart }).toEqual({ newWhole: [], newPart: [] });
  });
});
