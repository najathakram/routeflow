/**
 * W-3902: an old cost of a product's History in today's pieces. The oracle is the pack save's own arithmetic
 * (`packIntroChanges`, `packCostPin`) run on the old figure, never the factor the code under test works out.
 * The same rows through the real services and real Postgres: `cost-put-back.db.spec.ts`.
 */
import { oldCostToday, putBackCost } from "./cost-put-back";
import { packCostPin, packIntroChanges, type PackReading } from "./pack-intro";
import type { PackIntroRow } from "./pack-intro-undo";

const T0 = Date.parse("2026-12-20T10:00:00.000Z");
const HOUR = 3_600_000;
const at = (ms: number) => new Date(T0 + ms);

type Method = "AVCO" | "FIFO" | "LAST_COST" | "STANDARD";
type Field = "averageCost" | "standardCost";
const fieldOf = (m: Method): Field => (m === "STANDARD" ? "standardCost" : "averageCost");

interface Answer {
  to: number;
  reading: PackReading;
  costAnswer?: PackReading;
}
const intro = (ms: number, a: Partial<Answer>, marked = true): PackIntroRow => ({
  id: `i${ms}`,
  productId: "p1",
  at: at(ms),
  reading: a.reading ?? "box",
  to: a.to ?? 10,
  costAnswer: a.costAnswer,
  marksCost: marked,
});
const line = (ms: number, field: Field, before: unknown, after: unknown, extra?: object) => ({
  entityId: "p1",
  createdAt: at(ms),
  meta: { v: 1, before: { [field]: before }, after: { [field]: after }, ...(extra && { extra }) },
});
const PACK_SAVE = { packSave: true };

/** What the pack save itself leaves of a cost `c` on a product of this method. */
function afterSave(c: number, method: Method, a: Answer): number {
  const held = { unitsPerBox: null, costingMethod: method, [fieldOf(method)]: c };
  return (
    packCostPin(held, a.to, a.reading, a.costAnswer) ??
    packIntroChanges(held, a.to, a.reading)?.product[fieldOf(method)] ??
    c
  );
}

const METHODS: Method[] = ["AVCO", "FIFO", "LAST_COST", "STANDARD"];
const READINGS: PackReading[] = ["box", "piece"];
const COST_ANSWERS = [undefined, "box", "piece"] as const;
const TABLE = METHODS.flatMap((method) =>
  READINGS.flatMap((reading) =>
    COST_ANSWERS.flatMap((costAnswer) =>
      [0, 1, 2].flatMap((packs) =>
        Array.from({ length: packs + 1 }, (_, place) => ({
          method,
          reading,
          costAnswer,
          packs,
          place,
        })),
      ),
    ),
  ),
);

describe("the table: method x stock answer x cost answer x packs x where the line stands", () => {
  it("holds 144 mixes", () => expect(TABLE).toHaveLength(144));

  it.each(TABLE)(
    "$method, stock $reading, cost $costAnswer, $packs packs, line after $place of them",
    ({ method, reading, costAnswer, packs, place }) => {
      // the second answer is always the other stock answer, so a mix-up of the two can't pass
      const answers: Answer[] = [
        { to: 10, reading, costAnswer },
        { to: 4, reading: reading === "box" ? "piece" : "box", costAnswer },
      ].slice(0, packs) as Answer[];
      const intros = answers.map((a, i) => intro((i + 1) * HOUR, a));
      const since = answers.slice(place);
      const today = since.reduce((c, a) => afterSave(c, method, a), 20);
      const old = line(place * HOUR + 1000, fieldOf(method), 20, 24);
      expect(oldCostToday(old, intros)).toEqual({ perPiece: today === 20, putBack: today });
    },
  );
});

describe("the line a pack save writes", () => {
  it("has no Put back: marked, whatever the clock says", () => {
    for (const ms of [HOUR - 5, HOUR, HOUR + 5])
      expect(oldCostToday(line(ms, "standardCost", 3, 0.3, PACK_SAVE), [intro(HOUR, {})])).toEqual({
        perPiece: false,
        putBack: null,
      });
  });

  it.each([
    ["the scaled cost, just after a Boxes answer", 40, { reading: "box" }],
    ["just after it, at the longest a save may run", 60_000, { reading: "box" }],
    [
      "the customer's own cost answer, just before the row",
      -3,
      { reading: "piece", costAnswer: "box" },
    ],
    ["the same, in the very same millisecond", 0, { reading: "piece", costAnswer: "box" }],
  ])("older rows carry no mark: %s", (_n, ms, answer) => {
    const own = line(HOUR + (ms as number), "standardCost", 3, 0.3);
    const intros = [intro(HOUR, answer as Partial<Answer>, false)];
    expect(oldCostToday(own, intros)).toEqual({ perPiece: false, putBack: null });
  });

  it.each([
    [
      "a hand-made change right after a marked save",
      1,
      "standardCost",
      { reading: "box" },
      true,
      0.3,
    ],
    ["an older save, a minute later", 60_001, "standardCost", { reading: "box" }, false, 0.3],
    [
      "an older save that moved no cost (Pieces)",
      1,
      "standardCost",
      { reading: "piece" },
      false,
      0.3,
    ],
    [
      "an average, which a pack save never writes",
      1,
      "averageCost",
      { reading: "box" },
      false,
      0.3,
    ],
  ])("a person's own change keeps its Put back: %s", (_n, ms, field, answer, marked, before) => {
    const own = line(HOUR + (ms as number), field as Field, before, 0.5);
    const intros = [intro(HOUR, answer as Partial<Answer>, marked as boolean)];
    expect(oldCostToday(own, intros)).toEqual({ perPiece: true, putBack: before });
  });

  it("the same millisecond as a cost that was per box: nobody can tell, so none", () => {
    const own = line(HOUR, "averageCost", 20, 24);
    expect(oldCostToday(own, [intro(HOUR, {})])).toEqual({ perPiece: false, putBack: null });
    expect(oldCostToday(own, [intro(HOUR, { reading: "piece" })]).putBack).toBe(20);
  });
});

describe("figures", () => {
  it.each([
    [null, null],
    [undefined, null],
    [0, 0],
    [0.0125, 0.0013],
    [20, 2],
  ])("old cost %s, a pack of 10 since: %s", (before, putBack) => {
    expect(oldCostToday(line(1, "averageCost", before, 1), [intro(HOUR, {})]).putBack).toBe(
      putBack,
    );
  });

  it("a line with no old cost still says whether its new one is per piece", () => {
    const none = line(1, "averageCost", null, 24);
    expect(oldCostToday(none, []).perPiece).toBe(true);
    expect(oldCostToday(none, [intro(HOUR, {})]).perPiece).toBe(false);
  });
});

describe("putBackCost reads the line again inside the save", () => {
  const product = (costingMethod: string) => ({ id: "p1", costingMethod }) as never;
  const stored = {
    ...line(0, "averageCost", 20, 24),
    id: "line-1",
    tenantId: "t1",
    entityType: "Product",
    entityId: "p1",
    action: "product.cost-changed",
  };
  const PACK = {
    id: "i1",
    entityId: "p1",
    createdAt: at(HOUR),
    meta: { reading: "box", to: 10, marksCost: true },
  };
  /** Answers only a where that names exactly what is stored. */
  const tx = (row: object = stored, intros: object[] = [PACK]) =>
    ({
      auditLog: {
        findFirst: async ({ where }: { where: Record<string, unknown> }) =>
          Object.entries(where).every(([k, v]) => (row as Record<string, unknown>)[k] === v)
            ? row
            : null,
        findMany: async () => intros,
      },
    }) as never;
  const ask = (t: never, method = "AVCO") =>
    putBackCost(t, "t1", product(method), { putBackOf: "line-1" });

  it("gives today's per-piece cost", async () => {
    await expect(ask(tx())).resolves.toBe(2);
  });

  it.each([
    ["another product's line", { ...stored, entityId: "p2" }, "AVCO"],
    ["another business's line", { ...stored, tenantId: "t2" }, "AVCO"],
    ["another kind of line", { ...stored, action: "product.price-changed" }, "AVCO"],
    ["another record type", { ...stored, entityType: "invoice" }, "AVCO"],
    ["no such line", { ...stored, id: "line-2" }, "AVCO"],
    ["a line without an old cost", { ...stored, ...line(0, "averageCost", null, 24) }, "AVCO"],
    ["an average on a STANDARD product", stored, "STANDARD"],
    [
      "a standard cost on an average product",
      { ...stored, ...line(0, "standardCost", 3, 4) },
      "AVCO",
    ],
    [
      "the pack save's own line",
      { ...stored, ...line(0, "standardCost", 3, 0.3, PACK_SAVE) },
      "STANDARD",
    ],
    ["a row with no figures", { ...stored, meta: null }, "AVCO"],
  ])("refuses %s", async (_n, row, method) => {
    await expect(ask(tx(row), method)).rejects.toMatchObject({
      status: 409,
      response: { code: "PRODUCT_CHANGED_CONCURRENTLY" },
    });
  });
});
