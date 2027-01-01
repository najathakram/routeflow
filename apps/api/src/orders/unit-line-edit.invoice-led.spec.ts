import { BadRequestException, ConflictException } from "@nestjs/common";
import type { LadderUnit } from "@routeflow/pricing";
import { resolveLineUnits } from "../products/line-units";
import type { LineEditDecision } from "./delivered-line-edit-mode";
import { reduceDeliveredLineEntries } from "./delivered-line-lock";
import { updateUnitLine, type UnitWriteContext } from "./unit-line-edit";

/**
 * IF-1S PR 6 (decision 2026-12-01): on an invoice-led sale a shipped unit line (3 Cases of 24) is corrected like a plain
 * line. Two pure seams carry it; the real-path proof is invoice-led-unit-line.db.spec.ts.
 *  - the unit writer's quantity floor reads the edit's own per-line decision and the honoured "kept" mark, never the
 *    no-order facts (which always answer LOCKED UNIT);
 *  - the restated-entry strip keeps a unit line's label, so the unit writer still sees the unit (UNIT_AWARE_LINE otherwise).
 */
const product = { id: "p1", unit: "ea", unitsPerBox: 24, pricePerUnit: "1.00" };
const units: LadderUnit[] = [
  {
    label: "Case",
    factorToBase: 24,
    price: "24.00",
    priceTier2: null,
    priceTier3: null,
    priceTier4: null,
    priceTier5: null,
  },
];
/** 3 Cases of 24 shipped: qty and delivered are pieces, `boxes` counts Cases, `unitsPerBox` is the line's snapshot. */
const held = {
  id: "L1",
  productId: "p1",
  status: "DELIVERED",
  unitLabel: "Case",
  boxes: 3,
  pieces: 0,
  qty: 72,
  unitsPerBox: 24,
  deliveredQty: 72,
  unitPrice: 24,
  invoiceItems: [],
};
const CORRECT: LineEditDecision = { mode: "CORRECT", basis: "OFFICE" };
const BILL_ONLY: LineEditDecision = { mode: "BILL_ONLY" };

function ctxWith(
  lineModes?: ReadonlyMap<string, LineEditDecision>,
): UnitWriteContext & { tx: { orderItem: { create: jest.Mock; update: jest.Mock } } } {
  return {
    tx: { orderItem: { create: jest.fn(), update: jest.fn() } },
    authorOf: Object.assign(() => "STAFF" as const, { editor: "STAFF" as const }),
    orderId: "ord-1",
    ladders: new Map([["p1", units]]),
    tenantId: "t1",
    tier: () => 1,
    categoryMap: new Map(),
    priceEditAllowed: true,
    held: new Map([["L1", held]]),
    flooredDelivered: new Map([["L1", 72]]),
    ...(lineModes ? { lineModes } : {}),
  };
}
const cutToTwoCases = (ctx: UnitWriteContext, item: Record<string, unknown>) =>
  updateUnitLine(
    ctx,
    "L1",
    product,
    resolveLineUnits(product, units, { unitLabel: "Case" }, held),
    { id: "L1", unitLabel: "Case", qty: 2, ...item },
    false,
    held.qty,
  );
const writtenQty = (ctx: { tx: { orderItem: { update: jest.Mock } } }) =>
  ctx.tx.orderItem.update.mock.calls.map((c) => Number(c[0].data.qty));

describe("IF-1S PR 6: the unit writer's quantity floor reads the edit's own decision", () => {
  it("no per-line decisions (any caller but updateOrderItems): a cut below the shipped 3 Cases stays master's 409", async () => {
    await expect(cutToTwoCases(ctxWith(), { correctDelivered: true })).rejects.toThrow(
      ConflictException,
    );
  });

  it("CORRECT (came back): the cut to 2 Cases is written as 48 pieces", async () => {
    const ctx = ctxWith(new Map([["L1", CORRECT]]));
    await cutToTwoCases(ctx, { correctDelivered: true }); // today: 409 (the floor reads LOCKED UNIT)
    expect(writtenQty(ctx)).toEqual([48]);
  });

  it("BILL_ONLY with the kept mark: the cut is written; without the mark it stays the floor's 409", async () => {
    const kept = ctxWith(new Map([["L1", BILL_ONLY]]));
    await cutToTwoCases(kept, { billOnly: true }); // today: 409
    expect(writtenQty(kept)).toEqual([48]);
    await expect(cutToTwoCases(ctxWith(new Map([["L1", BILL_ONLY]])), {})).rejects.toThrow(
      ConflictException,
    );
  });
});

describe("IF-1S PR 6: the restated-entry strip keeps a unit line's label", () => {
  const order = { status: "DELIVERED" };
  it("a came-back cut on a CORRECT unit line keeps unitLabel", () => {
    const entry = { id: "L1", unitLabel: "Case", qty: 2, correctDelivered: true as const };
    expect(
      reduceDeliveredLineEntries(order, [held], [entry], new Map([["L1", CORRECT]]), true),
    ).toEqual([entry]); // today: unitLabel stripped, then UNIT_AWARE_LINE
  });

  it("a kept cut on a unit line keeps unitLabel (the admin's CORRECT line, and a BILL_ONLY line)", () => {
    const entry = { id: "L1", unitLabel: "Case", qty: 2, billOnly: true as const };
    for (const d of [CORRECT, BILL_ONLY])
      expect(
        reduceDeliveredLineEntries(order, [held], [entry], new Map([["L1", d]]), true),
      ).toEqual([entry]); // today (CORRECT): unitLabel stripped
  });
});

describe("W-2801 / W-2816: a new price alone never changes how much a unit line holds", () => {
  const CASE_OF_12: LadderUnit[] = [{ ...units[0], factorToBase: 12 }];
  /** 3 Cases of 12 + 8 pcs, delivered short of a fourth Case. */
  const part = { ...held, unitsPerBox: 12, pieces: 8, qty: 44, deliveredQty: 44 };
  const modes = new Map([["L1", CORRECT]]);

  const carried = (line: Record<string, unknown>) =>
    reduceDeliveredLineEntries(
      { status: "DELIVERED" },
      [{ ...part, ...line }],
      [{ id: "L1", unitLabel: "Case", unitPrice: 30 }],
      modes,
      true,
    );

  it.each([
    ["3 Cases", { pieces: 0, qty: 36 }, 3], // before: 36
    ["3 Cases + 8 pcs", {}, 3], // before: 44
    ["5 of the base unit", { boxes: null, pieces: null, unitsPerBox: 1, qty: 5 }, 5],
    ["a boxed line of 3 boxes", { unitLabel: null, pieces: 0, qty: 36 }, 36],
    ["a blank unit name", { unitLabel: " ", pieces: 0, qty: 36 }, 36],
  ])(
    "a price-only entry on %s carries its count, a line without a unit its pieces",
    (_w, line, qty) => {
      expect(carried(line)).toEqual([expect.objectContaining({ unitPrice: 30, qty })]);
    },
  );

  it.each([
    ["8 pcs", { boxes: 0, qty: 8 }, { boxes: 0, pieces: 8 }], // before: 8 Cases
    ["40 pieces with no split", { boxes: null, pieces: null, qty: 40 }, { boxes: 0, pieces: 0 }],
  ])(
    "a price-only entry on %s, a line with no count, carries its split back",
    (_w, line, split) => {
      const [entry] = carried(line)!;
      expect(entry).toEqual({ id: "L1", unitLabel: "Case", unitPrice: 30, ...split });
    },
  );

  async function written(item: Record<string, unknown>, line = {}, isSubstitute = false) {
    const row = { ...part, priceType: "STANDARD", ...line };
    const ctx = { ...ctxWith(modes), ladders: new Map([["p1", CASE_OF_12]]) };
    ctx.held = new Map([["L1", row]]);
    ctx.flooredDelivered = new Map();
    const sent = { id: "L1", unitLabel: "Case", correctDelivered: true, ...item };
    const resolved = resolveLineUnits(product, CASE_OF_12, sent, row);
    await updateUnitLine(ctx, "L1", product, resolved, sent, isSubstitute, row.qty);
    const { qty, boxes, pieces, subtotal } = ctx.tx.orderItem.update.mock.calls[0][0].data;
    return [qty, boxes, pieces, subtotal];
  }

  it.each([
    ["a higher price", { qty: 3, unitPrice: 30 }, [44, 3, 8, 110]], // before: 36 pieces, 90.00
    ["a lower price", { qty: 3, unitPrice: 20 }, [44, 3, 8, 73.33]],
    ["a price of 0.00", { qty: 3, unitPrice: 0 }, [44, 3, 8, 0]],
    ["no price", { qty: 3 }, [44, 3, 8, 88]],
    ["its unit in other letters", { qty: 3, unitLabel: " case" }, [44, 3, 8, 88]],
    ["one Case more", { qty: 4, unitPrice: 30 }, [48, 4, 0, 120]],
    ["one Case less", { qty: 2 }, [24, 2, 0, 48]],
  ])("3 Cases + 8 pcs sent with %s", async (_what, item, after) => {
    expect(await written(item)).toEqual(after);
  });

  it("the pieces stay at the line's own pack when the Case was resized, and a substitute is a new line", async () => {
    const resized = { unitsPerBox: 10, qty: 38 };
    expect(await written({ qty: 3, unitPrice: 30 }, resized)).toEqual([38, 3, 8, 114]);
    expect(await written({ qty: 3 }, {}, true)).toEqual([36, 3, 0, 72]);
  });

  const loose = { boxes: 0, pieces: 8, qty: 8, deliveredQty: 8 };
  const noSplit = { boxes: null, pieces: null, qty: 40, deliveredQty: 40 };
  it.each([
    ["8 pcs", { boxes: 0, pieces: 8 }, loose, [8, 0, 8, 20]], // before: 400
    ["40 pieces, all loose", { pieces: 40 }, { ...noSplit, pieces: 40 }, [40, 3, 4, 100]],
    ["40 pieces with no split", { boxes: 0, pieces: 0 }, noSplit, [40, 3, 4, 100]],
    ["3 Cases + 8 pcs", { boxes: 3, pieces: 8 }, {}, [44, 3, 8, 110]],
    ["8 pcs, no pack size on it", { pieces: 8 }, { ...loose, unitsPerBox: null }, [8, 0, 8, 20]],
  ])("%s sent back as its own split at 30.00 keeps its pieces", async (_w, sent, line, after) => {
    expect(await written({ unitPrice: 30, ...sent }, line)).toEqual(after);
  });

  it.each([
    ["other pieces", { pieces: 5 }, loose],
    ["other Cases", { boxes: 1, pieces: 8 }, loose],
    ["no quantity at all", {}, loose],
    ["a line of nothing", { pieces: 0 }, { boxes: 0, pieces: 0, qty: 0 }],
    ["part of a piece", { pieces: 0 }, { ...noSplit, qty: 7.5 }],
    ["a substitute", { pieces: 8 }, loose, true],
  ])("guard: %s stay refused", async (_w, sent, line, substitute = false) => {
    await expect(written({ unitPrice: 30, ...sent }, line, substitute)).rejects.toThrow(
      BadRequestException,
    );
  });

  it("guard: pieces or a split beside the count stay refused", async () => {
    for (const beside of [{ pieces: 8 }, { boxes: 3 }])
      await expect(written({ qty: 3, ...beside })).rejects.toThrow(BadRequestException);
  });
});
