import { ConflictException } from "@nestjs/common";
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
