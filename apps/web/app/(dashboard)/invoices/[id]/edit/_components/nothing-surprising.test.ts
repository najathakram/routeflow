import type { InvoiceEditPreview, SaleEditAnswerPreview } from "@routeflow/types";
import { nothingSurprising, stockWords } from "./nothing-surprising";

const kept = {
  route: "in_place",
  wouldRefuse: null,
  retryable: false,
  statusAfter: "SENT",
  stock: [],
  totalAfter: 55,
};
const quiet = {
  route: "in_place",
  statusBefore: "SENT",
  wouldRefuse: null,
  creditedBefore: 0,
  saleEdit: { shippedCuts: [], byAnswer: { KEPT: kept, CAME_BACK: kept } },
};
const withKept = (extra: object) => ({
  ...quiet,
  saleEdit: { shippedCuts: [], byAnswer: { KEPT: { ...kept, ...extra }, CAME_BACK: kept } },
});
const ask = (p: unknown, shown = 55, exemptButTaxed = false) =>
  nothingSurprising(p as InvoiceEditPreview, shown, exemptButTaxed);
// A new credit or memo figure on the answer fails the web type check until it is listed here.
// Not moves: the memo's id, and `creditedTotal`, which only comes with a refusal (`wouldRefuse`, already a surprise).
type MoneyMove = Exclude<
  Extract<keyof SaleEditAnswerPreview, `credit${string}` | `memo${string}`>,
  "creditNoteId" | "creditedTotal" | "creditInAll"
>;
const moneyMoves: Record<MoneyMove, true> = {
  creditCreated: true,
  creditReturned: true,
  creditUsed: true,
  memoUsed: true,
  creditMoved: true,
};

describe("W-2602 nothingSurprising", () => {
  it("is true for a plain change", () => expect(ask(quiet)).toBe(true));

  it("credit that only another invoice of the order makes is no stop, as before (W-3353)", () =>
    expect(ask(withKept({ creditInAll: 10 }))).toBe(true));

  it("i: is false when the footer shows another total than the server's, by a cent or more", () => {
    expect(ask(quiet, 54.99)).toBe(false);
    expect(ask(quiet, 55.000000001)).toBe(true);
    expect(ask(withKept({ totalAfter: undefined }))).toBe(false);
  });

  it("j: is false when the customer is exempt now and the stored invoice has tax", () =>
    expect(ask(quiet, 55, true)).toBe(false));

  it.each<[string, unknown]>([
    ["a: no sale edit", { ...quiet, saleEdit: undefined }],
    ["b: another route", { ...quiet, route: "through_order" }],
    ["c: the save would refuse", { ...quiet, wouldRefuse: "PAID" }],
    ["c: the kept answer would refuse", withKept({ wouldRefuse: "PAID" })],
    ["c: ask again", withKept({ retryable: true })],
    [
      "d: a shipped line is cut",
      { ...quiet, saleEdit: { ...quiet.saleEdit, shippedCuts: [{ orderItemId: "oi-1" }] } },
    ],
    ...Object.keys(moneyMoves).map((k): [string, unknown] => [
      `e: ${k} would move`,
      withKept({ [k]: 5 }),
    ]),
    ["f: the status changes", withKept({ statusAfter: "PARTIAL" })],
    ["g: an earlier credit memo", { ...quiet, creditedBefore: 5 }],
    ["h: the order goes back to Pending", withKept({ orderBackToPending: true })],
    ["missing: no preview", undefined],
    ["missing: creditedBefore", { ...quiet, creditedBefore: undefined }],
    ["missing: wouldRefuse", { ...quiet, wouldRefuse: undefined }],
    ["missing: statuses", { ...withKept({ statusAfter: undefined }), statusBefore: undefined }],
  ])("is false, %s", (_row, preview) => expect(ask(preview)).toBe(false));
});

describe("W-2602 stockWords", () => {
  const row = (productId: string, pieces: number) => ({ productId, pieces });
  const cola = { productId: "p-box", unitsPerBox: 12, boxes: 1 };
  const cases = { productId: "p-oj", unitsPerBox: 24, boxes: 2, unitLabel: "Case" };

  it.each([
    [[row("p", -2)], "2 pieces left stock."],
    [[row("p", 1)], "1 piece went back to stock."],
    [[row("p-box", -27)], "2 boxes + 3 pcs left stock."],
    [[row("p-oj", -48)], "2 Cases left stock."],
    [[row("p", -2), row("q", -3)], "5 pieces left stock."],
    [[row("p-box", -12), row("p", 2)], "1 box left stock. 2 pieces went back to stock."],
    [[], ""],
  ])("%j reads %s", (rows, words) => expect(stockWords(rows, [cola, cases])).toBe(words));

  it("says pieces when the product is sold two ways on the invoice", () => {
    const loose = { productId: "p-box", unitsPerBox: null, boxes: null };
    expect(stockWords([row("p-box", -12)], [cola, loose])).toBe("12 pieces left stock.");
  });
});
