import {
  atOwnPack,
  isPlainLine,
  markOwnPack,
  ownPackAt,
  ownPacksOf,
  packRowClock,
  type PackChange,
  recordPackChange,
} from "./pack-history";
import { boxIntrosOf, packIntrosOf } from "./pack-intro-undo";

const day = (n: number) => new Date(Date.UTC(2026, 0, n));
const at = (
  n: number,
  from: number,
  to: number,
  factor = 1,
  linesUntil: Date | null = null,
): PackChange => ({ at: day(n), linesUntil, from, to, factor });

describe("ownPackAt (W-3008)", () => {
  it.each([
    ["no change", [], 5, null],
    ["the change came first: today's pack", [at(3, 1, 24)], 5, null],
    ["singles, then a pack", [at(10, 1, 24)], 5, 1],
    ["a pack, then cleared", [at(10, 24, 1)], 5, 24],
    [
      "two changes after the line: the first one's old pack",
      [at(10, 12, 24), at(11, 24, 1)],
      5,
      12,
    ],
    ["one change before the line, one after", [at(3, 12, 24), at(10, 24, 1)], 5, 24],
    ["a Boxes answer counts the goods in new pieces", [at(10, 1, 24, 24)], 5, 24],
    ["a pack cleared, then a Boxes answer", [at(10, 6, 1), at(11, 1, 10, 10)], 5, 60],
    ["a line on a row's own instant is after it", [at(5, 12, 24)], 5, null],
    ["an unseen change ahead of a row: no answer", [at(3, 1, 24), at(10, 1, 24)], 5, null],
    [
      "an unseen change ahead of a row: the next row answers",
      [at(3, 1, 24), at(10, 1, 24), at(12, 24, 12, 1, day(11))],
      5,
      24,
    ],
    [
      "the same ahead of a row written since: no answer either, so today's pack as before",
      [at(3, 1, 24), at(10, 1, 24, 1, day(9))],
      5,
      null,
    ],
    // Named limit: one row looks the same whether the line was sold singly or in the pack cleared before it.
    ["one row only: what it says it replaced", [at(10, 1, 24)], 5, 1],
  ])("%s", (_name, history, line, want) => {
    expect(ownPackAt(history, day(line))).toBe(want);
  });

  it("two servers: the newest line at the change decides, not the two clocks", () => {
    const history = [at(5, 1, 24, 1, day(6))];
    expect(ownPackAt(history, day(6))).toBe(1);
    expect(ownPackAt(history, new Date(day(6).getTime() + 1))).toBeNull();
  });
});

describe("the reader", () => {
  const row = {
    entityId: "p1",
    createdAt: day(10),
    meta: { from: null, to: 24, reading: "piece" },
  };
  const db = () => ({ auditLog: { findMany: jest.fn().mockResolvedValue([row]) } });
  type Line = Parameters<typeof ownPacksOf>[1][number] & { qty: number };
  const plain: Line = { productId: "p1", qty: 4, createdAt: day(5) };

  it("sizes only stored plain lines, in one query, and stamps nothing on the rest", async () => {
    const boxed = { ...plain, boxes: 1, pieces: 0, unitsPerBox: 12 };
    const fresh: Line = { productId: "p1", qty: 4 };
    const d = db();
    const own = await ownPacksOf(d, [plain, boxed, fresh]);
    expect([...own]).toEqual([[plain, 1]]);
    expect(atOwnPack([plain, boxed, fresh], own)).toEqual([
      { ...plain, unitsPerBox: 1 },
      boxed,
      fresh,
    ]);
    expect(d.auditLog.findMany).toHaveBeenCalledTimes(1);
  });

  it("pays no read when no line can be one", async () => {
    const d = db();
    await ownPacksOf(d, [{ productId: null, createdAt: day(5) }, { productId: "p1" }]);
    expect(d.auditLog.findMany).not.toHaveBeenCalled();
  });

  it("marks a line only when its size is not today's pack", async () => {
    const a = { ...plain };
    await markOwnPack(db(), [a], new Map([["p1", 24]]));
    expect(a).toHaveProperty("ownPack", 1);
    const b = { ...plain };
    await markOwnPack(db(), [b], new Map([["p1", null]]));
    expect(b).not.toHaveProperty("ownPack");
  });

  it("a pack change between the two reads: today's pack first keeps the old size, the other order would not", async () => {
    const line = { ...plain };
    const livePacks = new Map([["p1", null]]); // read before the change to 24 that `row` records
    await markOwnPack(db(), [line], livePacks);
    expect((line as { ownPack?: number }).ownPack ?? 1).toBe(1);
    const before = await ownPacksOf({ auditLog: { findMany: async () => [] } }, [line]);
    expect(before.get(line) ?? 24).toBe(24); // the history read before the change, the pack after it: 4 singles as 4 x 24
  });

  it("a blank unit label is still a plain line", () => {
    expect(isPlainLine({ unitLabel: " " })).toBe(true);
    expect(isPlainLine({ unitLabel: "Case" })).toBe(false);
  });
});

describe("`product.pack_introduced` rows gained `linesUntil`", () => {
  const meta = { from: null, to: 24, reading: "box", stockBefore: 4, stockAfter: 96 };
  const readBoth = async (m: object) => {
    const db: any = {
      auditLog: {
        findMany: async () => [{ id: "a1", entityId: "p1", createdAt: day(10), meta: m }],
      },
    };
    const own = await ownPacksOf(db, [{ productId: "p1", createdAt: day(5) }]);
    return {
      rows: await packIntrosOf(db, "p1"),
      boxes: await boxIntrosOf(db, "p1"),
      own: [...own.values()],
    };
  };

  it("a row from before, without the field, is read as before and still sizes a line by its date", async () => {
    const old = await readBoth(meta);
    expect(old).toEqual({
      rows: [{ id: "a1", at: day(10), reading: "box", to: 24 }],
      boxes: [{ at: day(10), to: 24 }],
      own: [24],
    });
    expect(await readBoth({ ...meta, linesUntil: day(9).toISOString() })).toEqual(old);
  });
});

describe("the writer", () => {
  const txWith = (stored: number | null, last: Date | null = null, newest: Date | null = null) => ({
    $queryRaw: jest.fn().mockResolvedValue([{ at: newest }]),
    $executeRaw: jest.fn(),
    product: { findUnique: jest.fn().mockResolvedValue({ unitsPerBox: stored }) },
    auditLog: {
      findFirst: jest.fn().mockResolvedValue(last && { createdAt: last }),
      create: jest.fn(),
    },
  });

  it("writes from, to and the newest line's date", async () => {
    const tx = txWith(12, null, day(4));
    await recordPackChange(tx, { tenantId: "t1", productId: "p1", to: null, actorId: "u1" });
    expect(tx.auditLog.create.mock.calls[0][0].data).toMatchObject({
      tenantId: "t1",
      userId: "u1",
      action: "product.pack_changed",
      entityId: "p1",
      meta: { from: 12, to: 1, linesUntil: day(4).toISOString() },
    });
  });

  it.each([
    [12, 12],
    [null, 1],
    [1, 0],
  ])("writes nothing when the size does not move (%s to %s)", async (from, to) => {
    const tx = txWith(from);
    await recordPackChange(tx, { tenantId: "t1", productId: "p1", to });
    expect(tx.auditLog.create).not.toHaveBeenCalled();
  });

  it("dates a row after the product's last pack row, even when that one is ahead of this clock", async () => {
    const ahead = new Date(Date.now() + 60_000);
    const { createdAt } = await packRowClock(txWith(1, ahead), "p1");
    expect(createdAt.getTime()).toBe(ahead.getTime() + 1);
  });
});
