jest.mock("../invoices/invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({
  compressDocument: jest.fn(),
  compressImage: jest.fn(),
}));
jest.mock("./order-composition", () => ({
  ...jest.requireActual("./order-composition"),
  syncOrderLineCompositions: jest.fn(),
}));
const mockSettle = jest.fn();
jest.mock("./order-stock", () => ({
  ...jest.requireActual("./order-stock"),
  settleStockForEdit: (...a: unknown[]) => mockSettle(...a),
}));
import { asLeft } from "./kept-counts";
import { KeptCountsWorld, type Seed, type Step } from "./testing/kept-counts-world";

/**
 * W-2900: an order follows its invoice, so a save after a short visit takes what did not come off the order. What was ordered
 * is written down (`kept-counts.ts`) and comes back when the order can be delivered again. 10 A at 5.00, 5 B at 4.00 and
 * 2 C at 3.00 are 76.00 in each case but the last ones.
 */
const ABC: Seed = {
  lines: [
    { id: "A", qty: 10, price: 5 },
    { id: "B", qty: 5, price: 4 },
    { id: "C", qty: 2, price: 3 },
  ],
};
const BOXES: Seed = {
  lines: [
    { id: "A", qty: 10, price: 28.2, pack: 12 },
    { id: "B", qty: 5, price: 4 },
  ],
};
const visit = (A: number, B: number, C: number): Step => ({ visit: { A, B, C } });
const short = visit(6, 5, 2);
const save: Step = { save: {} };
const price: Step = { save: { A: { price: 4 } } };
const reopen: Step = { reopen: true };
const rest = { visit: { A: 4 } };
const typedA: Step = { save: {}, add: [{ of: "A", qty: 1, price: 5 }] };

async function after(steps: Step[], seed = ABC) {
  const w = await KeptCountsWorld.open(seed, mockSettle);
  const said: string[] = [];
  for (const s of steps) said.push(await w.step(s));
  return { ...w.read(), refused: said.filter((t) => t !== "ok"), w };
}

describe("W-2900: what was ordered comes back when the order can be delivered again", () => {
  it("1: a new price after a short visit, and the rest comes", async () => {
    expect(await after([short, price, reopen, rest])).toMatchObject({
      ...{ refused: [], order: 66, billed: 66, out: { A: 10, B: 5, C: 2 } },
    });
  });

  it("2: the same, reopened before the price: nothing goes back on the shelf", async () => {
    const done = await after([short, reopen, price]);
    expect(done).toMatchObject({ order: 66, billed: 50, out: { A: 10, B: 5, C: 2 } });
    expect(await after([short, reopen, price, rest])).toMatchObject({
      ...{ refused: [], order: 66, billed: 66, out: { A: 10, B: 5, C: 2 } },
    });
  });

  it("3: reopened and saved as it is", async () => {
    expect(await after([short, reopen, save])).toMatchObject({ order: 76, billed: 56 });
    expect(await after([short, save, reopen, save, save])).toMatchObject({ order: 76, billed: 56 });
  });

  it("4: all refused, a charge typed, and all of it comes the next time", async () => {
    const steps = [visit(0, 0, 0), { save: {}, charge: 15 }, reopen];
    expect(await after(steps)).toMatchObject({ order: 76, billed: 15 });
    expect(await after([...steps, visit(10, 5, 2)])).toMatchObject({
      ...{ refused: [], order: 76, billed: 91, status: "DELIVERED" },
    });
  });

  it("5: the visit undone", async () => {
    expect(await after([short, price, { undo: true }])).toMatchObject({
      ...{ order: 66, billed: 66, status: "CONFIRMED" },
    });
  });

  it("6: the count that came typed by hand", async () => {
    const byHand: Step[] = [{ ...short, unbilled: true } as Step, { save: { A: { qty: 6 } } }];
    expect(await after([...byHand, rest])).toMatchObject({ refused: [], order: 76, billed: 76 });
  });

  // off: the amounts unchanged code gives
  it.each([
    [true, 66, 58],
    [false, 58, 50],
  ])("7: raised on the invoice (it leads: %s)", async (on, two, none) => {
    const led = { ...ABC, led: on };
    const raised = [short, price, { save: { A: { qty: 8 } } }, reopen];
    expect(await after([...raised, { visit: { A: 2 } }], led)).toMatchObject({ billed: two });
    expect(await after([...raised, { visit: { A: 0 } }], led)).toMatchObject({ billed: none });
  });

  it("8: fewer typed on the open order is what it sells now", async () => {
    const full: Step = { updateFromOrder: true };
    const steps = [visit(0, 5, 2), save, reopen, full, { save: { A: { qty: 4 } } }];
    expect(await after(steps)).toMatchObject({ order: 46, billed: 46 });
  });

  it("9: a count set on the order page stays", async () => {
    const steps = [
      short,
      save,
      reopen,
      { page: { A: 7 } },
      price,
      { visit: { A: 0 } },
      save,
      reopen,
    ];
    expect((await after(steps)).lines).toContain("A 7@4=28/6");
  });

  it("10: the product typed again as a new line counts once", async () => {
    const typed = { save: {}, add: [{ of: "A", qty: 3, price: 5 }] };
    for (const steps of [
      [save, typed, reopen],
      [save, reopen, typed],
    ])
      expect((await after([visit(0, 5, 2), ...steps])).lines).toBe(
        "B 5@4=20/5 C 2@3=6/2 N3 3@5=15/3",
      );
  });

  it("raised on the invoice and set back: 10 were ordered, not 8", async () => {
    const to = (qty: number): Step => ({ save: { A: { qty } } });
    const done = await after([short, save, to(8), to(6), reopen, rest]);
    expect(done).toMatchObject({ refused: [], order: 76, billed: 76 });
  });

  it("all refused at 8.25 % tax: 76.00 and its tax of 6.27 come back", async () => {
    const done = await after([visit(0, 0, 0), save, reopen], { ...ABC, taxRate: 0.0825 });
    expect(done).toMatchObject({ refused: [], order: 82.27 });
  });

  it("11: the credit check judges what the order comes back to", async () => {
    const { w } = await after([visit(0, 0, 0), save, reopen]);
    expect(w.judged).toEqual([76]);
  });

  const withA = (more: object, seed: Partial<Seed> = {}): Seed => ({
    ...{ ...ABC, ...seed },
    lines: [{ ...ABC.lines[0], ...more }, ...ABC.lines.slice(1)],
  });
  // A at 4.00 is 40.00, with B and C 66.00
  it.each<[string, Seed, number]>([
    ["sold by the box of 12", withA({ pack: 12 }), 66],
    ["8.25 % tax", withA({}, { taxRate: 0.0825 }), 71.45],
    ["a levy of 0.15 a piece", withA({ levy: 0.15 }), 67.5],
    // a bill of a part records no discount (as before), so a new price there is the price with none
    ["7.00 off the line", withA({ lineDiscount: 7 }), 66],
    ["one free in five", withA({ free: 5 }), 58],
    ["6.00 off the order", withA({}, { discount: 6 }), 60],
  ])("row 1 with %s", async (_what, seed, total) => {
    for (const steps of [
      [short, price, reopen, rest],
      [short, reopen, price, rest],
    ])
      expect(await after(steps, seed)).toMatchObject({ refused: [], order: total, billed: total });
  });

  it("7.00 off the line stays when the price does: 43.00, with B and C 69.00", async () => {
    const done = await after([short, save, reopen, save, rest], withA({ lineDiscount: 7 }));
    expect(done).toMatchObject({ refused: [], order: 69, billed: 69 });
  });

  // 8.25 % on 66.00 is 5.45; an order at 0.00 states no rate itself, so without the written one it is untaxed, as today
  it.each<[string, Step[], number]>([
    ["nothing left on the order", [visit(0, 0, 0), save], 76],
    ["goods left on it", [short, price], 71.45],
  ])("a row written without a tax rate: %s", async (_what, steps, total) => {
    const { w } = await after(steps, withA({}, { taxRate: 0.0825 }));
    for (const { meta } of w.audit.filter((a) => a.action === "order.counts-kept"))
      delete meta.taxRate;
    for (const s of [reopen, save]) {
      expect(await w.step(s)).toBe("ok");
      expect(w.read().order).toBe(total);
    }
    expect(w.judged.every(Number.isFinite)).toBe(true);
  });

  it("6 of 10 at 5.00 with 2 free stand at 25.00, one of them free, as a bill of 6 does", async () => {
    const A = { id: "A", qty: 10, unitPrice: 5, promoFreeUnits: 2, subtotal: 40, invoicedQty: 6 };
    const meta = { n: 1, taxRate: 0, lines: [{ id: "A", qty: 10, seen: 6, used: true }] };
    const tx = { auditLog: { findMany: async () => [{ meta }] } };
    const basis = { hasMutations: true, byLineId: new Map([["A", 6]]) } as never;
    const [left] = await asLeft(tx, { id: "o1" }, [A], basis);
    expect(left).toMatchObject({ qty: 6, promoFreeUnits: 1, subtotal: 25 });
  });

  it("a count set on the order page of a closed order is its own: A comes off as it does today", async () => {
    const extra = { save: {}, add: [{ of: "B", qty: 1, price: 4 }] }; // two rows of B: the page edit leaves the draft at 6 A
    const steps = [short, extra, { page: { A: 8 } }, { save: { A: null } }];
    // opened again: 6 A came and were taken off the draft, so they stay off
    for (const more of [[], [reopen]])
      expect(await after([...steps, ...more])).toMatchObject({
        ...{ refused: [], order: 30, billed: 30 },
      });
  });

  it("the second of two visits undone: A comes off the draft as it does today", async () => {
    const steps = [short, { visit: { A: 2 } }, save, { undo: true as const }];
    expect(await after(steps)).toMatchObject({ refused: [], order: 76, billed: 56 });
    const off: Step = { save: { A: null } };
    expect(await after([...steps, off])).toMatchObject({ refused: [], order: 26, billed: 26 });
  });

  it("a line taken off a sent invoice stays off: a visit would not bill it", async () => {
    const steps = [visit(0, 0, 0), { save: { A: null } }, reopen];
    const done = await after(steps, { ...ABC, bills: "sent" });
    expect(done).toMatchObject({ refused: [], order: 26, billed: 26 });
    expect(done.w.audit.filter((a) => a.action === "order.counts-kept")).toEqual([]);
  });

  // a visit leaves a draft with a typed product row as it is, so what came then would never be billed
  it.each<[string, Step[]]>([
    ["the order opens", [typedA, reopen]],
    ["a save on the open order", [reopen, typedA]],
  ])("a product typed on the draft: nothing comes back when %s", async (_when, steps) => {
    const done = await after([visit(10, 0, 2), ...steps, { visit: { B: 5 } }]);
    expect(done).toMatchObject({ order: 61, billed: 61 });
    expect(done.refused).toEqual([expect.stringContaining("B was cancelled")]);
  });

  it("the draft sent before the order opens: nothing comes back, a visit would not bill it", async () => {
    const done = await after([short, save, { send: true }, reopen, rest]);
    expect(done).toMatchObject({ order: 56, billed: 56 });
    expect(done.refused).toEqual([expect.stringContaining("A: 0 left")]);
  });

  it("a line with no product, all refused, beside a typed charge: a visit would bill none of it", async () => {
    const seed = { lines: [{ ...ABC.lines[0], unlisted: true as const }, ...ABC.lines.slice(1)] };
    const steps: Step[] = [visit(0, 0, 0), { save: {}, charge: 15 }, reopen, visit(10, 5, 2)];
    const done = await after(steps, seed);
    expect(done).toMatchObject({ order: 0, billed: 15 });
    expect(done.refused).toEqual([expect.stringContaining("was cancelled")]);
  });

  it("6 A came and are taken off one of two drafts: they stay off when the order opens", async () => {
    const steps = [short, save, { save: { A: null } }, reopen];
    const done = await after(steps, { ...ABC, bills: "apart" });
    expect(done).toMatchObject({ refused: [], order: 26, billed: 26 });
  });

  it("billed on a sent invoice alone: the rest comes and nothing is unbilled", async () => {
    const done = await after([short, reopen, rest], { ...ABC, bills: "sent" });
    expect(done).toMatchObject({ refused: [], order: 76, billed: 76, out: { A: 10, B: 5, C: 2 } });
  });

  it("6 and 2 come, the second visit is undone, and the last 4 come", async () => {
    const second: Step[] = [{ visit: { A: 2 } }, save, { undo: true }];
    for (const steps of [second, [save, ...second]])
      expect(await after([short, ...steps, rest])).toMatchObject({
        ...{ refused: [], order: 76, billed: 76, out: { A: 10, B: 5, C: 2 } },
      });
  });

  it.each([
    [5, "A", "B", 20],
    [5, "B", "A", 169.2],
    [2, "A", "B", 8],
  ])("12: %s B came, %s off saves and %s off is refused", async (b, first, second, billed) => {
    const came: Step = { visit: { A: 6, B: b } };
    const off = (id: string): Step => ({ save: { [id]: null } });
    for (const steps of [[came], [came, reopen], [came, save, reopen]] as Step[][]) {
      const done = await after([...steps, off(first), off(second)], BOXES);
      // saved whole before, the first one is refused too
      const want = steps.length === 3 ? 2 : 1;
      expect(done.refused).toEqual(Array(want).fill("refused LINE_ALREADY_DELIVERED"));
      if (want === 1) expect(done.billed).toBe(billed);
    }
  });
});
