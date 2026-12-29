import { CostingMethod, MovementType, Prisma } from "@prisma/client";
import { foldLedger, isReplayCorrection } from "./fold-ledger";
import { InventoryService } from "./inventory.service";

/**
 * Row 635 / SA-902 MUST 3: ONE fold. `foldLedger` is the loop `replayProduct` runs, extracted so the B562 D2 average
 * repair reconstructs with the same code (a JS copy is a FAIL). Parity: over the same rows, `foldLedger`'s average equals
 * the live replay's `newAvgCost`.
 */
const D = (v: number | string) => new Prisma.Decimal(v);
type Row = {
  type: MovementType;
  quantity: number;
  unitCost?: number | null;
  costValue?: number | null;
  avgCostAfter?: number | null;
  reference?: string | null;
};
const rows = (...r: Row[]) =>
  r.map((x, i) => ({
    id: `m${i}`,
    type: x.type,
    quantity: D(x.quantity),
    unitCost: x.unitCost == null ? null : D(x.unitCost),
    costValue: x.costValue == null ? null : D(x.costValue),
    reference: x.reference ?? null,
    avgCostAfter: x.avgCostAfter == null ? null : D(x.avgCostAfter),
    notes: null,
    reasonNote: null,
    createdAt: new Date(Date.UTC(2026, 8, 1 + i)),
  }));

/** The live replay over `movements`, through the public in-tx entry, writing nothing (no drift → no correction read). */
async function liveReplay(
  movements: ReturnType<typeof rows>,
  opts: {
    costingMethod?: CostingMethod;
    averageCost?: number | null;
    throwOnGap?: boolean;
    counter?: number;
  } = {},
) {
  const stock =
    opts.counter != null ? D(opts.counter) : movements.reduce((s, m) => s.add(m.quantity), D(0));
  const tx = {
    product: {
      findFirst: jest.fn().mockResolvedValue({
        id: "p1",
        name: "P",
        currentStock: stock,
        averageCost: opts.averageCost == null ? null : D(opts.averageCost),
        costingMethod: opts.costingMethod ?? CostingMethod.AVCO,
      }),
      update: jest.fn().mockResolvedValue({ currentStock: stock }),
    },
    stockMovement: {
      findMany: jest.fn().mockResolvedValue(movements),
      create: jest.fn().mockResolvedValue({ id: "corr" }),
    },
    auditLog: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const svc = new InventoryService({} as any, {} as any);
  return svc.recomputeProductInTx(tx as any, "p1", { throwOnGap: opts.throwOnGap ?? false });
}

// Every row has its third element: `it.each` passes `done` to a test fn that takes more params than the row has.
const CASES: Array<
  [string, Row[], { costingMethod?: CostingMethod; averageCost?: number }, number]
> = [
  [
    "§0 pair with the sale on the ledger: 10@1, sell 8, 10@3 → 2.6667",
    [
      { type: MovementType.PURCHASE, quantity: 10, unitCost: 1 },
      { type: MovementType.SALE, quantity: -8 },
      { type: MovementType.PURCHASE, quantity: 10, unitCost: 3 },
    ],
    {},
    2.6667, // the average, worked by hand (Opus #3696 MUST 4: a literal, so a fold mutation goes red)
  ],
  [
    "sales-blind: 10@1, 10@3, then the backfill −8 → 2.0",
    [
      { type: MovementType.PURCHASE, quantity: 10, unitCost: 1 },
      { type: MovementType.PURCHASE, quantity: 10, unitCost: 3 },
      { type: MovementType.SALE, quantity: -8, reference: "B562:BACKFILL:h" },
    ],
    {},
    2, // the average, worked by hand (Opus #3696 MUST 4: a literal, so a fold mutation goes red)
  ],
  [
    "W-2014: a split variant's first row (ADJ +100 @ 2, snapshot 2) seeds the average; sale, then PURCHASE +50 @ 2 -> 2",
    [
      { type: MovementType.ADJUSTMENT, quantity: 100, unitCost: 2, avgCostAfter: 2 },
      { type: MovementType.SALE, quantity: -10, avgCostAfter: 2 },
      { type: MovementType.PURCHASE, quantity: 50, unitCost: 2, avgCostAfter: 2 },
    ],
    {},
    2, // worked by hand; on master this folded to 0.7143 (0.6667 without the sale)
  ],
  [
    "W-2014 R-3256 shape 1: ADJ +100 @ 2 then a split with no cost stored as 0 (snapshot kept 2) -> 2",
    [
      { type: MovementType.ADJUSTMENT, quantity: 100, unitCost: 2, avgCostAfter: 2 },
      { type: MovementType.ADJUSTMENT, quantity: 50, unitCost: 0, avgCostAfter: 2 },
    ],
    {},
    2, // live kept 2; the amendment must not blend the made-up 0 (1.3333)
  ],
  [
    "W-2014 R-3256 shape 2: average 3 set outside the ledger, count +50, split +50 @ 2 (snapshot 2.5) -> 2.5",
    [
      { type: MovementType.ADJUSTMENT, quantity: 50, avgCostAfter: 3 },
      { type: MovementType.ADJUSTMENT, quantity: 50, unitCost: 2, avgCostAfter: 2.5 },
    ],
    {},
    2.5, // live: (50 * 3 + 50 * 2) / 100
  ],
  [
    "W-2014 R-3256 shape 3: older stock with no row, split +50 @ 2 (snapshot 2.5), then a backfill row +50 -> 2.5",
    [
      { type: MovementType.ADJUSTMENT, quantity: 50, unitCost: 2, avgCostAfter: 2.5 },
      {
        type: MovementType.ADJUSTMENT,
        quantity: 50,
        avgCostAfter: 2.5,
        reference: "B562:BACKFILL:h",
      },
    ],
    {},
    2.5,
  ],
  [
    "W-2014: 10 @ 3 then a split row stored as 0 whose snapshot kept 3 -> 3",
    [
      { type: MovementType.PURCHASE, quantity: 10, unitCost: 3, avgCostAfter: 3 },
      { type: MovementType.ADJUSTMENT, quantity: 40, unitCost: 0, avgCostAfter: 3 },
    ],
    {},
    3,
  ],
  [
    "W-2014: 10 @ 3 then a real $0 receipt (snapshot 0.6) -> 0.6",
    [
      { type: MovementType.PURCHASE, quantity: 10, unitCost: 3, avgCostAfter: 3 },
      { type: MovementType.ADJUSTMENT, quantity: 40, unitCost: 0, avgCostAfter: 0.6 },
    ],
    {},
    0.6,
  ],
  [
    "W-2014: a row with no snapshot keeps the pre-W-2014 result (10 @ 3 + 40 @ 0 -> 0.6; a first row alone is ignored)",
    [
      { type: MovementType.PURCHASE, quantity: 10, unitCost: 3 },
      { type: MovementType.ADJUSTMENT, quantity: 40, unitCost: 0 },
    ],
    {},
    0.6,
  ],
  [
    "W-2014: a first split row with no snapshot is ignored as before; the null average then adopts purchase 50 @ 2 -> 2 (W-2135, was 0.6667)",
    [
      { type: MovementType.ADJUSTMENT, quantity: 100, unitCost: 2 },
      { type: MovementType.PURCHASE, quantity: 50, unitCost: 2 },
    ],
    {},
    2,
  ],
  [
    "W-2014: a split row written while STANDARD (average kept, snapshot null) is ignored; the null average adopts PURCHASE 50 @ 3 -> 3 (W-2135; was 1)",
    [
      { type: MovementType.ADJUSTMENT, quantity: 100, unitCost: 2, avgCostAfter: null },
      { type: MovementType.PURCHASE, quantity: 50, unitCost: 3, avgCostAfter: 1 },
    ],
    {},
    3, // live: stock 100 with no average (unknown), so the purchase cost is adopted
  ],
  [
    "W-2014: a backdated PURCHASE before the split blends into it (PURCHASE 50 @ 4, split +50 @ 2 snapshot 3 -> 3)",
    [
      { type: MovementType.PURCHASE, quantity: 50, unitCost: 4, avgCostAfter: 4 },
      { type: MovementType.ADJUSTMENT, quantity: 50, unitCost: 2, avgCostAfter: 3 },
    ],
    {},
    3,
  ],
  [
    "a bill revert reverses the average (negative PURCHASE)",
    [
      { type: MovementType.PURCHASE, quantity: 10, unitCost: 2 },
      { type: MovementType.PURCHASE, quantity: 5, unitCost: 5 },
      { type: MovementType.PURCHASE, quantity: -5, unitCost: 5 },
    ],
    {},
    2, // the average, worked by hand (Opus #3696 MUST 4: a literal, so a fold mutation goes red)
  ],
  [
    "costed adjustments both ways",
    [
      { type: MovementType.PURCHASE, quantity: 10, unitCost: 2 },
      { type: MovementType.ADJUSTMENT, quantity: 4, unitCost: 3.5 },
      { type: MovementType.ADJUSTMENT, quantity: -2, unitCost: 3.5 },
    ],
    {},
    2.25, // the average, worked by hand (Opus #3696 MUST 4: a literal, so a fold mutation goes red)
  ],
  [
    "W-1483: LANDED_COST 48 after PURCHASE 10@50, SALE -6 capitalises into the 4 on hand -> 62",
    [
      { type: MovementType.PURCHASE, quantity: 10, unitCost: 50 },
      { type: MovementType.SALE, quantity: -6 },
      { type: MovementType.LANDED_COST, quantity: 0, costValue: 48 },
    ],
    {},
    62, // the live writer's avg for the same events (stock-movements.spec), worked by hand
  ],
  [
    "T4 (SA-1540 A3 D3): a reversal LANDED_COST -48 folds back to 50 (wrong: the negative row skipped, 62)",
    [
      { type: MovementType.PURCHASE, quantity: 10, unitCost: 50 },
      { type: MovementType.SALE, quantity: -6 },
      { type: MovementType.LANDED_COST, quantity: 0, costValue: 48 },
      { type: MovementType.LANDED_COST, quantity: 0, costValue: -48 },
    ],
    {},
    50,
  ],
  [
    "T5 (SA-1540 A3 D3): a floored reversal -80 on 4 @ 20 (after a COST_BASIS reset) folds to 0",
    [
      { type: MovementType.PURCHASE, quantity: 10, unitCost: 50 },
      { type: MovementType.SALE, quantity: -6 },
      { type: MovementType.LANDED_COST, quantity: 0, costValue: 120 },
      { type: MovementType.COST_BASIS, quantity: 0, unitCost: 20, reference: null },
      { type: MovementType.LANDED_COST, quantity: 0, costValue: -80 },
    ],
    {},
    0,
  ],
  [
    "a LANDED_COST row with value 0 moves nothing",
    [
      { type: MovementType.PURCHASE, quantity: 10, unitCost: 50 },
      { type: MovementType.LANDED_COST, quantity: 0, costValue: 0 },
    ],
    {},
    50,
  ],
  [
    "a STANDARD product ignores a LANDED_COST row (its average is frozen)",
    [
      { type: MovementType.PURCHASE, quantity: 10, unitCost: 50 },
      { type: MovementType.LANDED_COST, quantity: 0, costValue: 48 },
    ],
    { costingMethod: CostingMethod.STANDARD, averageCost: 40 },
    40,
  ],
  [
    "a manual cost basis and a REPAIR row are inputs; a RECOMPUTE row is not",
    [
      { type: MovementType.PURCHASE, quantity: 10, unitCost: 2 },
      { type: MovementType.COST_BASIS, quantity: 0, unitCost: 9, reference: "RECOMPUTE:ENDPOINT" },
      { type: MovementType.COST_BASIS, quantity: 0, unitCost: 4, reference: null },
      { type: MovementType.PURCHASE, quantity: 10, unitCost: 6 },
      { type: MovementType.COST_BASIS, quantity: 0, unitCost: 7, reference: "B562:REPAIR:h" },
      { type: MovementType.SALE, quantity: -3 },
    ],
    {},
    7, // the average, worked by hand (Opus #3696 MUST 4: a literal, so a fold mutation goes red)
  ],
  [
    "count +20 uncosted then bill 10 boxes at 37.50 pack 5 (50 pieces @ 7.50) -> 7.5, not 5.3571",
    [
      { type: MovementType.ADJUSTMENT, quantity: 20 },
      { type: MovementType.PURCHASE, quantity: 50, unitCost: 7.5 },
    ],
    {},
    7.5,
  ],
  [
    "void after adopt keeps a non-null average: the revert row leaves the adopted 7.5 on the counted pieces",
    [
      { type: MovementType.ADJUSTMENT, quantity: 20 },
      { type: MovementType.PURCHASE, quantity: 50, unitCost: 7.5 },
      { type: MovementType.PURCHASE, quantity: -50, unitCost: 7.5 },
    ],
    {},
    7.5,
  ],
  [
    "STANDARD carries its frozen average",
    [{ type: MovementType.PURCHASE, quantity: 10, unitCost: 2 }],
    { costingMethod: CostingMethod.STANDARD, averageCost: 1.5 },
    1.5, // the average, worked by hand (Opus #3696 MUST 4: a literal, so a fold mutation goes red)
  ],
];

describe("foldLedger (row 635, SA-902 MUST 3): one fold, the replay's own", () => {
  it.each(CASES)("parity with the live replay: %s", async (_name, r, opts, expected) => {
    const movements = rows(...r);
    const live = await liveReplay(movements, opts);
    const isStandard = opts?.costingMethod === CostingMethod.STANDARD;
    const folded = foldLedger(movements, {
      isStandard,
      averageCost: opts?.averageCost == null ? null : D(opts.averageCost),
    });
    expect(Number(folded.avg)).toBe(expected); // the literal: both sides could not drift together unseen
    expect(live?.newAvgCost).toBe(expected);
    expect(folded.stock.toString()).toBe(
      movements.reduce((s, m) => s.add(m.quantity), D(0)).toString(),
    );
    expect(folded.hasCostfulHistory).toBe(live?.hasCostfulHistory);
  });

  it("W-2014: a costed split row with a stored snapshot marks the history costful (hasCostfulHistory)", () => {
    const r = foldLedger(
      rows({ type: MovementType.ADJUSTMENT, quantity: 100, unitCost: 2, avgCostAfter: 2 }),
      { isStandard: false, averageCost: null },
    );
    expect(r.hasCostfulHistory).toBe(true);
    expect(Number(r.avg)).toBe(2);
  });

  it("the §0 pair folds to the true average; sales-blind folds to 2.0", () => {
    const fold = (r: Row[]) =>
      Number(foldLedger(rows(...r), { isStandard: false, averageCost: null }).avg);
    expect(fold(CASES[0][1])).toBeCloseTo(2.6667, 4);
    expect(fold(CASES[1][1])).toBe(2);
  });

  it("isReplayCorrection needs all three marks (SA-372): a REPAIR row stays an input", () => {
    expect(isReplayCorrection({ type: "COST_BASIS", quantity: 0, reference: "RECOMPUTE:X" })).toBe(
      true,
    );
    expect(
      isReplayCorrection({ type: "COST_BASIS", quantity: 0, reference: "B562:REPAIR:h" }),
    ).toBe(false);
    expect(isReplayCorrection({ type: "COST_BASIS", quantity: 1, reference: "RECOMPUTE:X" })).toBe(
      false,
    );
    expect(isReplayCorrection({ type: "SALE", quantity: 0, reference: "RECOMPUTE:X" })).toBe(false);
  });

  const unplaceable: Array<[string, Row[]]> = [
    ["no stock yet", [{ type: MovementType.LANDED_COST, quantity: 0, costValue: 48 }]],
    [
      "stock exactly 0",
      [
        { type: MovementType.PURCHASE, quantity: 6, unitCost: 50 },
        { type: MovementType.SALE, quantity: -6 },
        { type: MovementType.LANDED_COST, quantity: 0, costValue: 48 },
      ],
    ],
    [
      "negative stock",
      [
        { type: MovementType.PURCHASE, quantity: 6, unitCost: 50 },
        { type: MovementType.SALE, quantity: -8 },
        { type: MovementType.LANDED_COST, quantity: 0, costValue: 48 },
      ],
    ],
    [
      "an unknown (null) average: stock on hand but no cost",
      [
        { type: MovementType.ADJUSTMENT, quantity: 4 },
        { type: MovementType.LANDED_COST, quantity: 0, costValue: 48 },
      ],
    ],
    [
      // T5 (SA-1540 A3 D3): the reversal was floored live at 4 @ 20 = 80.00; a back-dated cost basis of 15 now
      // sits before it, so -80 would take 60.00 below 0. Never floored on replay (cents dropped): the 409.
      "a back-dated replay that would take a reversal below 0",
      [
        { type: MovementType.PURCHASE, quantity: 10, unitCost: 50 },
        { type: MovementType.SALE, quantity: -6 },
        { type: MovementType.COST_BASIS, quantity: 0, unitCost: 15, reference: null },
        { type: MovementType.LANDED_COST, quantity: 0, costValue: -80 },
      ],
    ],
  ];

  it.each(unplaceable)(
    "%s: the fold reports it and keeps the average; the replay flags it as landedCostUnplaceable (never a gap) and writes nothing; the in-tx caller gets the 409",
    async (_n, r) => {
      const folded = foldLedger(rows(...r), { isStandard: false, averageCost: null });
      expect(folded.unplaceableAtStock).not.toBeNull();
      const noLanded = foldLedger(rows(...r.slice(0, -1)), {
        isStandard: false,
        averageCost: null,
      });
      expect(folded.avg).toEqual(noLanded.avg); // the average is unchanged by the refused row
      const live = await liveReplay(rows(...r));
      expect(live).toMatchObject({
        landedCostUnplaceable: true,
        gapDetected: false,
        stockDrift: 0,
        correctionId: null,
      });
      await expect(liveReplay(rows(...r), { throwOnGap: true })).rejects.toMatchObject({
        status: 409,
        response: { code: "LANDED_COST_UNPLACEABLE" },
      });
    },
  );

  it("a placeable replay reports no unplaceable row", async () => {
    const r = CASES.find((c) => c[0].startsWith("W-1483"))![1];
    expect(
      foldLedger(rows(...r), { isStandard: false, averageCost: null }).unplaceableAtStock,
    ).toBeNull();
    expect(await liveReplay(rows(...r))).toMatchObject({ landedCostUnplaceable: false });
  });

  it("a ledger gap shows the gap report, never the charge refusal", async () => {
    const r = unplaceable[0][1]; // fold alone would be unplaceable
    for (const throwOnGap of [false, true]) {
      const call = liveReplay(rows(...r), { counter: 3, throwOnGap });
      if (throwOnGap) {
        await expect(call).rejects.toMatchObject({ response: { code: "INVENTORY_LEDGER_GAP" } });
      } else {
        expect(await call).toMatchObject({
          gapDetected: true,
          landedCostUnplaceable: false,
          stockDrift: 3,
        });
      }
    }
  });
});
