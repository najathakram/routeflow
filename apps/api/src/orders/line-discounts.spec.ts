import { lineShare } from "@routeflow/pricing";
import { leftForBill, type BillOpts } from "../invoices/line-discount-share";
import { orderLineDiscount } from "./line-discounts";

/** W-3647: 10 x 20.00 less 10.00, and the bills of it. */
const money = { boxes: null, pieces: null, unitsPerBox: null, promoFreeUnits: null };
const bill = (qty: number, discount: number, lineDiscount?: number, status = "DRAFT") => ({
  ...{ ...money, qty, unitPrice: 20, subtotal: qty * 20 - discount, discount, lineDiscount },
  ...{ invoiceId: `of ${qty}`, invoice: { status } },
});
const line = (lineDiscount: number | null, ...invoiceItems: Array<ReturnType<typeof bill>>) => ({
  ...{ ...money, qty: 10, unitPrice: 20, subtotal: 190, lineDiscount, invoiceItems },
});

describe("the discount of an order line", () => {
  it.each([
    ["stored", line(10), 10],
    ["stored as none", { ...line(0), subtotal: 200 }, 0],
    ["old, its one bill has it", line(null, bill(10, 10)), 10],
    ["on two live bills: none, as before W-3647 (W-3856)", line(null, bill(6, 6), bill(4, 4)), 0],
    [
      "old, on a live and a void part: none, as before",
      line(null, bill(6, 6), bill(4, 4, undefined, "VOID")),
      0,
    ],
    ["old, a part bill has its share: none, as before", line(null, bill(6, 6)), 0],
    ["old, only a void bill has it", line(null, bill(10, 10, undefined, "VOID")), 10],
    ["old, its bill recorded none", line(null, bill(10, 0)), 0],
    ["old, and its amount lacks nothing", { ...line(null, bill(10, 10)), subtotal: 200 }, 0],
    ["old, never billed", line(null), 0],
  ])("%s", (_name, held, discount) => expect(orderLineDiscount(held)).toBe(discount));
});

describe("one bill's part of it", () => {
  const share = (li: ReturnType<typeof line>, opts: BillOpts & { qty: number }) =>
    lineShare({ qty: 10, freeUnits: 0, freeSize: 1 }, opts.qty, leftForBill(li, opts));
  it.each([
    ["all of it", line(10), { qty: 10 }, 190, 10],
    ["6 of 10", line(10), { qty: 6 }, 114, 6],
    ["the 4 left", line(10, bill(6, 6, 6)), { qty: 4, priorBilledQty: 6 }, 76, 4],
    [
      "the 4 left of a first bill at 0.00",
      line(10, bill(6, 0, 0)),
      { qty: 4, priorBilledQty: 6 },
      70,
      10,
    ],
    ["2 of the 4 left", line(10, bill(6, 6, 6)), { qty: 2, priorBilledQty: 6 }, 38, 2],
    ["one that has its own", line(10), { qty: 6, row: bill(6, 9, 9) }, 111, 9],
    ["a line without one", { ...line(0), subtotal: 200 }, { qty: 6 }, 120, 0],
  ])("%s", (_name, li, opts, subtotal, discount) =>
    expect(share(li, opts)).toMatchObject({ subtotal, discount, lineDiscount: discount }),
  );
});
