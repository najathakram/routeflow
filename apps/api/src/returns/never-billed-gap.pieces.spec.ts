/**
 * #4943 R-1357 MAJOR: the INLINE take works in pieces end to end. Before this, `takeNeverBilledPieces` handed `freezeNeverBilled`
 * a fraction of a box, the freeze rounded it to three places in BOXES, and on some packs a whole-piece request froze a fraction of
 * a piece as never billed (pack 48: 4 pieces froze 3.984; pack 60: 2 pieces froze 1.98), so the rest of that piece got credited.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { DeliveredBasis } from "../invoices/delivered-basis-by-line";
import {
  freezeFromGap,
  plainGapOf,
  readNeverBilledGap,
  takeNeverBilledPieces,
  type NeverBilledGap,
} from "./never-billed-gap";

const basis = (rows: Record<string, number>): DeliveredBasis => ({
  hasMutations: Object.keys(rows).length > 0,
  byLineId: new Map(Object.entries(rows)),
});

/** One boxed line of `pack` pieces a box: 2 boxes left, 1 delivered and 1 invoiced, so 1 box (`pack` pieces) was never billed. */
function gapFor(pack: number): NeverBilledGap {
  return {
    lines: [{ id: "L", productId: "P", qty: 2, status: "DELIVERED" }],
    basis: basis({ L: 1 }),
    others: [],
    invoiced: { byLine: new Map([["L", 1]]), unattributed: new Map() },
    offLine: new Map(),
    packBases: new Map([["P", { factor: pack }]]),
    shelfFactor: new Map(),
    standardFrozen: [],
    inlinePieces: new Map(),
    gone: new Set(),
    priorOnLine: new Map(),
  };
}

describe("#4943 R-1357: never-billed pieces stay whole on every pack", () => {
  it("pack 48: a 4-piece request freezes 4 whole pieces, none credited", () => {
    const taken = takeNeverBilledPieces(gapFor(48), "P", 4);
    expect(taken).toBe(4); // head before the fix: 3.984
    expect(4 - taken).toBe(0); // credit drift: the pieces past the take are credited
  });

  it("pack 60: a 2-piece request freezes 2 whole pieces, none credited", () => {
    const taken = takeNeverBilledPieces(gapFor(60), "P", 2);
    expect(taken).toBe(2); // head before the fix: 1.98
    expect(2 - taken).toBe(0);
  });

  it("pack 60: a 20-piece request freezes 20 whole pieces", () => {
    expect(takeNeverBilledPieces(gapFor(60), "P", 20)).toBe(20); // head before the fix: 19.98
  });

  it("pack 48: after a take of 4, a request of 50 takes exactly the 44 left", () => {
    const gap = gapFor(48);
    expect(takeNeverBilledPieces(gap, "P", 4)).toBe(4);
    expect(takeNeverBilledPieces(gap, "P", 50)).toBe(44); // head before the fix: 44.016
    expect(gap.inlinePieces.get("P")).toBe(48);
  });

  for (const pack of [48, 60]) {
    it(`pack ${pack}: every k from 1 to ${pack - 1} freezes exactly k, and the rest of the box exactly ${pack} - k`, () => {
      const wrong: string[] = [];
      for (let k = 1; k < pack; k++) {
        const gap = gapFor(pack);
        const first = takeNeverBilledPieces(gap, "P", k);
        const second = takeNeverBilledPieces(gap, "P", pack); // asks for more than is left
        const third = takeNeverBilledPieces(gap, "P", 1); // the box is used up
        if (!Number.isInteger(first) || first !== k) wrong.push(`k=${k} first=${first}`);
        if (!Number.isInteger(second) || second !== pack - k) wrong.push(`k=${k} second=${second}`);
        if (third !== 0) wrong.push(`k=${k} third=${third}`);
        const stored = gap.inlinePieces.get("P");
        if (stored !== pack) wrong.push(`k=${k} stored=${stored}`);
      }
      expect(wrong).toEqual([]);
    });
  }

  it("packs 12, 24 and 100 stay clean (pins)", () => {
    for (const pack of [12, 24, 100]) {
      for (let k = 1; k < pack; k++) expect(takeNeverBilledPieces(gapFor(pack), "P", k)).toBe(k);
    }
  });

  it("never takes more than the gap holds, in whole pieces", () => {
    expect(takeNeverBilledPieces(gapFor(48), "P", 50)).toBe(48);
  });
});

/**
 * REG-F8R3 (SA plan-w1475 round-3 spec, 2026-12-03): every pool input is counted in PIECES, read through the real reader
 * (`readNeverBilledGap`) over a fake client, so the shelf gap and the stored STANDARD splits reach the take in the shape the
 * database gives them. The head (b0e6130e13) rounded both to three places in BOXES before the take, so a whole never-billed
 * piece could be dropped and credited, on packs 12 and 24 too.
 */
type FrozenRow = { nb: number; kind: "STANDARD" | "INLINE" };
function fakeTx(o: {
  pack: number;
  bookedOutPieces: number;
  frozen?: FrozenRow[];
  /** other live returns' items that NAME the line (R-920 MINOR 1): qty as stored (STANDARD line unit, INLINE pieces) */
  named?: Array<{ qty: number; kind: "STANDARD" | "INLINE" }>;
}) {
  const line = {
    id: "L",
    productId: "P",
    qty: 1,
    deliveredQty: 1,
    status: "DELIVERED",
    position: 0,
    boxes: null, // a box-count line (qty in boxes): its pack comes from its own 1:1 invoice item
    pieces: null,
    unitsPerBox: o.pack,
    unitLabel: null,
    product: { unitsPerBox: o.pack },
  };
  return {
    orderItem: { findMany: async () => [line] },
    deliveryMutation: { findMany: async () => [] },
    returnItem: {
      findMany: async (args?: any) =>
        args?.where?.sourceOrderItemId
          ? (o.named ?? []).map((r) => ({
              productId: "P",
              qty: r.qty,
              sourceOrderItemId: "L",
              return: { kind: r.kind },
            }))
          : (o.frozen ?? []).map((r) => ({
              productId: "P",
              neverBilledQty: r.nb,
              sourceOrderItemId: null,
              return: { kind: r.kind },
            })),
    },
    order: { findUnique: async () => ({ id: "O", invoices: [], lineItems: [line] }) },
    stockMovement: { findMany: async () => [{ productId: "P", quantity: -o.bookedOutPieces }] },
    invoiceItem: {
      findMany: async () => [
        { orderItemId: "L", qty: o.pack, boxes: 1, pieces: 0, unitsPerBox: o.pack },
      ],
    },
  };
}
/** A shelf gap of `gapPieces` beyond the one-box line (the line itself is fully billed: no line gap). */
const shelfGap = (pack: number, gapPieces: number, frozen: FrozenRow[] = []) =>
  readNeverBilledGap(fakeTx({ pack, bookedOutPieces: pack + gapPieces, frozen }), "O");
const r3 = (n: number) => Math.round(n * 1000) / 1000;

describe("REG-F8R3 never-billed pools are counted in pieces end to end", () => {
  for (const pack of [12, 24]) {
    it(`REG-F8R3 gap-only, pack ${pack}: a shelf gap of k pieces and a request of k takes exactly k, every k`, async () => {
      const wrong: string[] = [];
      for (let k = 1; k < pack; k++) {
        const taken = takeNeverBilledPieces(await shelfGap(pack, k), "P", k);
        if (taken !== k) wrong.push(`k=${k} took ${taken}`);
      }
      expect(wrong).toEqual([]);
    });

    it(`REG-F8R3 after a STANDARD split, pack ${pack}: a box gap, STANDARD froze j (stored r3(j/f)), INLINE takes the rest, every j`, async () => {
      const wrong: string[] = [];
      for (let j = 1; j < pack; j++) {
        const gap = await shelfGap(pack, pack, [{ nb: r3(j / pack), kind: "STANDARD" }]);
        const taken = takeNeverBilledPieces(gap, "P", pack - j);
        if (taken !== pack - j) wrong.push(`j=${j} took ${taken} of ${pack - j}`);
      }
      expect(wrong).toEqual([]);
    });
  }

  it("REG-F8R3 STANDARD after INLINE (pack 12): the rest of the box freezes r3((f-k)/f) and the pools close at 0 pieces", async () => {
    const pack = 12;
    for (let k = 1; k < pack; k++) {
      const gap = await shelfGap(pack, pack, [{ nb: k, kind: "INLINE" }]);
      const qty = r3((pack - k) / pack); // the STANDARD row's qty as stored (line unit, three places)
      const frozen = freezeFromGap(gap, [{ id: "t", productId: "P", qty }]).get("t");
      expect(frozen).toBe(r3((pack - k) / pack));
      const after = await shelfGap(pack, pack, [
        { nb: k, kind: "INLINE" },
        { nb: frozen ?? 0, kind: "STANDARD" },
      ]);
      expect(takeNeverBilledPieces(after, "P", 1)).toBe(0);
    }
  });

  it("REG-F8R3 float hygiene: a line gap of 0.29 line units at f = 100 is 29 pieces, not 28", () => {
    const gap = gapFor(100);
    gap.lines = [{ id: "L", productId: "P", qty: 0.29, status: "DELIVERED" }];
    gap.basis = basis({ L: 0 });
    gap.invoiced = { byLine: new Map(), unattributed: new Map() };
    expect(takeNeverBilledPieces(gap, "P", 40)).toBe(29);
  });

  it("REG-F8R3 f = 1 (kg) keeps fractional takes unchanged (pin)", () => {
    const gap = gapFor(1);
    gap.lines = [{ id: "L", productId: "P", qty: 2.5, status: "DELIVERED" }];
    gap.basis = basis({ L: 0 });
    gap.invoiced = { byLine: new Map(), unattributed: new Map() };
    expect(takeNeverBilledPieces(gap, "P", 1.25)).toBe(1.25);
    expect(takeNeverBilledPieces(gap, "P", 5)).toBe(1.25);
  });

  it("REG-F8R3 an unresolved pack takes 0 (pin, kept), and f = 1001 takes 0 (pin)", () => {
    const unknown = gapFor(12);
    unknown.packBases = new Map([["P", { unknown: true, reason: "test", singleUnit: false }]]);
    expect(takeNeverBilledPieces(unknown, "P", 4)).toBe(0);
    expect(takeNeverBilledPieces(gapFor(1001), "P", 500)).toBe(0);
  });
  it("REG-F8R3 9 a single-unit unknown pack: a STANDARD truck return of 4 freezes 4 in line units; the INLINE take stays 0", () => {
    // Every live line of the product is unresolvable (`singleUnit`): create admits it in line-unit mode and the refund door
    // lets it through, so the STANDARD pool is counted in line units (factor 1). Head 41429a0f23 froze 0 (SA amendment 04:55Z).
    const gap = gapFor(12);
    gap.lines = [{ id: "L", productId: "P", qty: 10, status: "DELIVERED" }];
    gap.basis = basis({ L: 6 }); // 10 left the shelf, the evidence and the invoice say 6: 4 never charged
    gap.invoiced = { byLine: new Map([["L", 6]]), unattributed: new Map() };
    gap.packBases = new Map([["P", { unknown: true, reason: "test", singleUnit: true }]]);
    expect(freezeFromGap(gap, [{ id: "t", productId: "P", qty: 4 }]).get("t")).toBe(4);
    expect(takeNeverBilledPieces(gap, "P", 4)).toBe(0);
    // a resolvable-beside-unresolvable product (not singleUnit) is still never guessed
    gap.packBases = new Map([["P", { unknown: true, reason: "test", singleUnit: false }]]);
    expect(freezeFromGap(gap, [{ id: "t", productId: "P", qty: 4 }]).get("t")).toBe(0);
  });

  // Spot cases: the first wrong k / j per pack at the head, observed by a probe run at b0e6130e13 (the head's value in the comment).
  it.each([
    [12, 1], // head took 0
    [48, 4], // head took 3
    [60, 2], // head took 1
  ])(
    "REG-F8R3 spot, gap-only, pack %i: a shelf gap of %i pieces takes them all",
    async (pack, k) => {
      expect(takeNeverBilledPieces(await shelfGap(pack, k), "P", k)).toBe(k);
    },
  );
  it.each([
    [12, 2], // head took 9 of 10
    [48, 1], // head took 46 of 47
    [60, 1], // head took 58 of 59
  ])(
    "REG-F8R3 spot, after a STANDARD split, pack %i: STANDARD froze %i, INLINE takes the rest of the box",
    async (pack, j) => {
      const gap = await shelfGap(pack, pack, [{ nb: r3(j / pack), kind: "STANDARD" }]);
      expect(takeNeverBilledPieces(gap, "P", pack - j)).toBe(pack - j);
    },
  );
});

describe("REG-F8R3 structural pin (G4 class: boxes rounded upstream of a pieces decision)", () => {
  /** Each `r3(...)` call's argument in code (comments stripped), parentheses balanced. */
  function r3Args(source: string): string[] {
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    const out: string[] = [];
    for (let i = code.indexOf("r3("); i !== -1; i = code.indexOf("r3(", i + 3)) {
      if (/[\w$.]/.test(code[i - 1] ?? "")) continue; // `xr3(` / `.r3(` are other names
      let depth = 0;
      let j = i + 2;
      for (; j < code.length; j++) {
        if (code[j] === "(") depth++;
        else if (code[j] === ")" && --depth === 0) break;
      }
      out.push(code.slice(i + 3, j));
    }
    return out;
  }

  it("never-billed-gap.ts has no r3( that divides (a pieces count is never rounded in the line's unit)", () => {
    const src = fs.readFileSync(path.join(__dirname, "never-billed-gap.ts"), "utf8");
    expect(r3Args(src).filter((a) => a.includes("/"))).toEqual([]);
  });

  it("the pin sees a dividing r3( (positive control)", () => {
    expect(r3Args("const x = r3(g.pieces / g.factor); // r3(a / b)").length).toBe(1);
    expect(r3Args("const x = r3(g.pieces / g.factor);")[0]).toContain("/");
  });
});

/**
 * #4943 (SA ruling 2026-12-05, master text first): the pool rules master gained (R-920 MINOR 1, B1531b) run in PIECES through
 * the one reader. Each expectation below was a wrong value before this commit (recorded beside it).
 */
describe("#4943 master's R-920 MINOR 1 and B1531b rules, in pieces", () => {
  const twoLines = (): NeverBilledGap => ({
    lines: [
      { id: "L1", productId: "P", qty: 2, deliveredQty: 2, status: "DELIVERED" },
      { id: "L2", productId: "P", qty: 2, deliveredQty: 2, status: "DELIVERED" },
    ],
    basis: basis({ L1: 2, L2: 2 }),
    others: [],
    invoiced: {
      byLine: new Map([
        ["L1", 2],
        ["L2", 2],
      ]),
      unattributed: new Map(),
    },
    offLine: new Map([["P", 12]]), // a shelf gap of one box (12 pieces), on no line
    packBases: new Map([["P", { factor: 12 }]]),
    shelfFactor: new Map([["P", 12]]),
    standardFrozen: [],
    inlinePieces: new Map(),
    gone: new Set(),
    priorOnLine: new Map(),
  });

  it("MINOR 1: with two live lines, a fully billed line takes none of the product's shelf gap", () => {
    const frozen = freezeFromGap(twoLines(), [
      { id: "t", productId: "P", qty: 1, sourceOrderItemId: "L1" },
    ]);
    expect(frozen.get("t")).toBe(0); // before: 1 (the whole shelf gap was frozen against a billed line)
  });

  it("MINOR 1: pieces past the named line's own shipped figure do take the gap", () => {
    const frozen = freezeFromGap(twoLines(), [
      { id: "t", productId: "P", qty: 3, sourceOrderItemId: "L1" },
    ]);
    expect(frozen.get("t")).toBe(1); // 3 boxes named on a 2-box line: the box past it is the shelf gap
  });

  it("an INLINE return naming a line counts in priorOnLine, in the pieces it stores", async () => {
    const gap = await readNeverBilledGap(
      fakeTx({ pack: 12, bookedOutPieces: 12, named: [{ qty: 5, kind: "INLINE" }] }),
      "O",
    );
    expect(gap.priorOnLine.get("L")).toBe(5); // before: undefined (only STANDARD rows were read)
  });

  it("a STANDARD return naming a line counts in priorOnLine as qty x pack, whole pieces", async () => {
    const gap = await readNeverBilledGap(
      fakeTx({ pack: 12, bookedOutPieces: 12, named: [{ qty: 0.5, kind: "STANDARD" }] }),
      "O",
    );
    expect(gap.priorOnLine.get("L")).toBe(6);
  });

  it("B1531b: a product with no live line has what every creditable item charges taken off its pool once", () => {
    const gap: NeverBilledGap = {
      lines: [{ id: "L", productId: "P", qty: 2, status: "CANCELLED" }],
      basis: basis({}),
      others: [],
      // 4 pieces charged by an item that names the cancelled line: in `byLine` (a dead line) AND in `chargedByProduct`
      invoiced: {
        byLine: new Map([["L", 4]]),
        unattributed: new Map(),
        chargedByProduct: new Map([["P", 4]]),
      },
      offLine: new Map([["P", 10]]),
      packBases: new Map(),
      shelfFactor: new Map([["P", 1]]),
      standardFrozen: [],
      inlinePieces: new Map(),
      gone: new Set(["P"]),
      priorOnLine: new Map(),
    };
    expect(takeNeverBilledPieces(gap, "P", 100)).toBe(6); // before: 10 (what the invoice charged was never taken off)
  });
});

describe("W-3361: what was handed over and never billed, in pieces, only when it is certain", () => {
  const line = (over: object = {}) => ({
    productId: "P",
    qty: 6,
    deliveredQty: 40,
    status: "DELIVERED",
    boxes: null,
    ...over,
  });
  const bill = (over: object = {}, status = "SENT") => ({
    status,
    items: [{ productId: "P", qty: 6, boxes: null, unitsPerBox: null, ...over }],
  });
  const count = (o: { factor?: number; lines?: any[]; bills?: any[]; booked?: number } = {}) =>
    plainGapOf(
      {
        packBases: new Map([["P", { factor: "factor" in o ? o.factor : 1 }]]) as any,
        shelfFactor: new Map(),
      },
      o.lines ?? [line()],
      o.bills ?? [bill()],
      new Map([["P", o.booked ?? 40]]),
    ).get("P");

  it.each([
    ["40 handed over, 6 billed", {}, 34],
    ["more billed than handed over is none", { lines: [line({ deliveredQty: 0 })], booked: 6 }, 0],
    ["the only bill is voided: nothing is billed", { bills: [bill({}, "VOID")] }, 40],
    [
      "5 packs of 12 with 2 billed",
      {
        factor: 12,
        lines: [line({ qty: 2, deliveredQty: 5 })],
        bills: [bill({ qty: 24, boxes: 2, unitsPerBox: 12 })],
        booked: 60,
      },
      36,
    ],
  ])("%s", (_name, given, pieces) => {
    expect(count(given as any)).toBe(pieces);
  });

  it.each([
    ["the stock book says 38", { booked: 38 }],
    ["the bill says 5, the line 6", { bills: [bill({ qty: 5 })] }],
    ["no known pack", { factor: undefined }],
    ["no live line", { lines: [line({ status: "CANCELLED" })] }],
    ["not on any bill", { bills: [{ status: "SENT", items: [] }] }],
    [
      "off the bill and put back with 6",
      {
        lines: [line({ status: "CANCELLED", qty: 0 }), line({ deliveredQty: 6 })],
      },
    ],
  ])("not certain, no entry: %s", (_name, given) => {
    expect(count(given as any)).toBeUndefined();
  });
});
