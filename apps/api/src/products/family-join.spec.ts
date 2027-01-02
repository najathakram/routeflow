import { FamilyJoinService } from "./family-join.service";
import { ProductsController } from "./products.controller";
import { ProductsModule } from "./products.module";

/** W-3743 (N6): a new product joins the one family its name fits, after it is saved. The database half: family-link.db.spec.ts. */
type Row = Record<string, unknown> & { id: string; name: string };
const actor = { actorId: "u1", actorName: "Ann" };
const BAR = "Acme Bar 15K 5CT";
const heading = {
  bar: BAR,
  twin: "Acme Bars 15K 5CT",
  num: "Acme Nimbus 5000",
  cola: "Acme 7 Cola",
  tea: "Acme 7 Tea",
  brand: "Acme",
  mints: "All Mints",
  snacks: "Acme 7 Snacks",
  plain: "Acme Snacks",
  starter: "Acme Starter Set",
  set: "Starter Set",
  golden: "Golden Acme",
  fifty: "Acme 50K",
  mint50: "Acme 50K - Mint",
  acme15: "Acme 15K",
  bar5: "Acme Bar 5ct",
};
let n = 0;
const flavor = (
  family: keyof typeof heading,
  name: string,
  unitsPerBox: number | null = 5,
): Row => ({
  id: `old-${(n += 1)}`,
  name,
  nameIsWhole: true,
  kind: "VARIANT",
  unitsPerBox,
  parentProductId: family,
  parent: { name: heading[family] },
});
const fresh = (id: string, name: string, over: object = {}): Row => ({
  id,
  name,
  nameIsWhole: false,
  kind: "STANDARD",
  unitsPerBox: 5,
  parentProductId: null,
  parent: null,
  ...over,
});
const three = () => ["Mint", "Lime", "Kiwi"].map((f) => flavor("bar", `${BAR} - ${f}`));

function setup(rows: Row[], link = jest.fn()) {
  const findMany = jest.fn(async ({ select }: { select: object }) =>
    rows.map((r) => Object.fromEntries(Object.keys(select).map((k) => [k, r[k]]))),
  );
  if (!link.getMockImplementation()) {
    link.mockImplementation(async (_family: unknown, all: Row[]) => all.map((p) => p.id));
  }
  const products = { emitCatalogBulkChanged: jest.fn(), failureReason: jest.fn() };
  const join = new FamilyJoinService(
    ...([
      { forTenant: () => ({ product: { findMany } }) },
      { joinNew: link },
      products,
    ] as unknown as [never, never, never]),
  );
  const run = (...ids: string[]) => join.join(ids, actor);
  return { join, run, link, findMany, products };
}
const BAR_REF = { id: "bar", name: BAR };

describe("W-3743: a new flavor joins its family by itself", () => {
  it("one family fits: joins it, flavor beside the name, under one Undo", async () => {
    const { run, link, findMany, products } = setup([...three(), fresh("n", `${BAR} - Grape`)]);
    const out = await run("n");
    expect(out).toEqual({
      linkId: expect.any(String),
      joined: [{ id: "n", name: `${BAR} - Grape`, family: BAR_REF }],
      unsure: [],
    });
    expect(link.mock.calls).toEqual([
      [
        BAR_REF,
        [{ id: "n", name: `${BAR} - Grape`, flavor: "Grape", families: [BAR_REF] }],
        out!.linkId,
        "u1",
        undefined,
      ],
    ]);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(products.emitCatalogBulkChanged).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a country is read past", `${BAR} China - Grape`, {}, "Grape"],
    ["another price is its own business", `${BAR} - Grape`, { pricePerUnit: "99.00" }, "Grape"],
  ])("%s", async (_c, name, over, said) => {
    const { run, link } = setup([...three(), fresh("n", name, over)]);
    expect((await run("n"))?.joined).toEqual([{ id: "n", name, family: BAR_REF }]);
    expect(link.mock.calls[0][1][0].flavor).toBe(said);
  });

  it("two families fit: alone, both offered", async () => {
    const rows = [...three(), flavor("twin", `${BAR} - Plum`), fresh("n", `${BAR} - Grape`)];
    const { run, link } = setup(rows);
    expect(await run("n")).toMatchObject({
      joined: [],
      unsure: [
        {
          id: "n",
          name: `${BAR} - Grape`,
          flavor: "Grape",
          why: "families",
          families: [BAR_REF, { id: "twin", name: heading.twin }],
        },
      ],
    });
    expect(link).not.toHaveBeenCalled();
  });

  it.each([
    ["a box of 10 where the family has 5", `${BAR} - Grape`, { unitsPerBox: 10 }, "pack"],
    ["no box size where the family has 5", `${BAR} - Grape`, { unitsPerBox: null }, "box"],
  ])("%s: alone, and says why", async (_c, name, over, why) => {
    const { run, link } = setup([...three(), fresh("n", name, over)]);
    expect((await run("n"))?.unsure).toMatchObject([{ id: "n", why, families: [BAR_REF] }]);
    expect(link).not.toHaveBeenCalled();
  });

  it("every mix: it joins only with one family, its box size and a flavor; else it says why; no family or no flavor, no word", async () => {
    const names = { flavor: `${BAR} - Grape`, country: `${BAR} China - Grape`, bare: BAR };
    const said: Record<string, string> = {};
    const want: Record<string, string> = {};
    for (const families of [0, 1, 2]) {
      const old = [
        ...(families ? three() : []),
        ...(families > 1 ? [flavor("twin", `${BAR} - Plum`)] : []),
      ];
      for (const [kind, name] of Object.entries(names)) {
        for (const box of [5, 10, null]) {
          const mix = `${families} ${kind} ${box}`;
          // eslint-disable-next-line no-await-in-loop
          const out = await setup([...old, fresh("n", name, { unitsPerBox: box })]).run("n");
          said[mix] = out?.joined.length ? "joined" : (out?.unsure[0].why ?? "nothing");
          want[mix] =
            ((!families || kind === "bare") && "nothing") ||
            (families > 1 && "families") ||
            (box !== 5 && (box ? "pack" : "box")) ||
            "joined";
        }
      }
    }
    expect(said).toEqual(want);
  });

  it("a word after the number that the family doesn't have: alone, and says why", async () => {
    const old = ["Mint", "Kiwi"].map((f) => flavor("num", `${heading.num} - ${f}`));
    const { run, link } = setup([...old, fresh("n", `${heading.num} Zero Lime`)]);
    expect((await run("n"))?.unsure).toMatchObject([{ flavor: "Zero Lime", why: "name" }]);
    expect(link).not.toHaveBeenCalled();
  });

  it("the same beginning isn't the same family: a cola is offered the cola family, a broom is not", async () => {
    const old = ["Zero", "Cherry"].map((f) => flavor("cola", `${heading.cola} ${f}`));
    const colas = [fresh("n", "Acme 7 Broom"), fresh("m", `${heading.cola} Lime`)];
    const { run } = setup([...old, ...colas]);
    expect(await run("n", "m")).toMatchObject({ joined: [], unsure: [{ id: "m" }] });
  });

  it.each<[string, keyof typeof heading, string[], string, string]>([
    [
      "part of a word",
      "tea",
      ["Acme 7 - Tea Mint", "Acme 7 - Tea Lime"],
      "Acme 7 - Steak Knife",
      "",
    ],
    [
      "part of a word",
      "cola",
      ["Acme 7 - Cola Zero", "Acme 7 - Cola Cherry"],
      "Acme 7 - Chocolate",
      "",
    ],
    [
      "the brand alone",
      "brand",
      ["Acme - Mint", "Acme - Lime", "Acme - Kiwi"],
      "Acme - Lighter",
      "name",
    ],
    [
      "one of two",
      "mints",
      ["Acme Bar 15K - Mint", "Zed 9 - Mint"],
      "Acme Bar 15K - Grape",
      "name",
    ],
    ["one of two", "mints", ["Acme Bar 15K - Mint", "Zed 9 - Mint"], "Zed 9 - Lemon", "name"],
    [
      "the whole beginning",
      "tea",
      ["Acme 7 Tea - Mint", "Acme 7 Tea - Lime"],
      "Acme 7 Tea - Peach",
      "joined",
    ],
    [
      "a word is missing",
      "snacks",
      ["Acme 7 - Chips", "Acme 7 - Nuts", "Acme 7 - Candy"],
      "Acme 7 - Broom",
      "name",
    ],
    [
      "a word is missing",
      "plain",
      ["Acme - Chips", "Acme - Nuts", "Acme - Candy"],
      "Acme - Broom",
      "name",
    ],
    [
      "words are missing",
      "starter",
      ["Acme - Blue", "Acme - Green", "Acme - Red"],
      "Acme - Lighter",
      "name",
    ],
    [
      "no number",
      "golden",
      ["Golden Acme - Mint", "Golden Acme - Lime", "Golden Acme - Kiwi"],
      "Golden Acme - Lighter",
      "name",
    ],
    [
      "no number",
      "set",
      ["Starter Set - Blue", "Starter Set - Red"],
      "Starter Set - Green",
      "name",
    ],
    [
      "a flavor that can't be kept",
      "bar",
      [`${BAR} - Mint`, `${BAR} - Lime`],
      `${BAR} - @Ice`,
      "name",
    ],
  ])("only when sure, %s: %s %j, new %s", async (_c, family, old, name, want) => {
    const { run } = setup([...old.map((o) => flavor(family, o)), fresh("n", name)]);
    const out = await run("n");
    expect(out?.joined.length ? "joined" : (out?.unsure[0].why ?? "")).toBe(want);
  });

  // W-4027: the card reads past a pack at the end; here nobody is asked, so such a name joins nothing by itself
  it.each<[string, keyof typeof heading, string[], string, string]>([
    ["a new flavor", "fifty", ["Mint - 5ct", "Kiwi - 5ct"], "Acme 50K - Grape - 5ct", ""],
    ["5cts", "fifty", ["Mint - 5ct", "Kiwi - 5ct"], "Acme 50K - Grape - 5cts", ""],
    ["5 ct", "fifty", ["Mint - 5ct", "Kiwi - 5ct"], "Acme 50K - Grape - 5 ct", ""],
    ["there already", "fifty", ["Mint - 5ct", "Kiwi - 5ct"], "Acme 50K - Mint - 5 cts", ""],
    ["another pack", "fifty", ["Mint - 5ct", "Kiwi - 5ct"], "Acme 50K - Grape - 10ct", ""],
    ["no pack", "fifty", ["Mint - 5ct", "Kiwi - 5ct"], "Acme 50K - Grape", ""],
    ["one flavor only", "fifty", ["Mint - 5ct"], "Acme 50K - Grape - 5ct", ""],
    ["no dash in the new one", "fifty", ["Mint - 5ct", "Kiwi - 5ct"], "Acme 50K - Grape 5ct", ""],
    ["no dash in the family", "fifty", ["Mint 5ct", "Kiwi 5ct"], "Acme 50K - Grape - 5ct", ""],
    ["no dash at all", "fifty", ["Mint 5ct", "Kiwi 5ct"], "Acme 50K - Grape 5ct", "joined"],
    ["pack in the middle", "bar5", ["=Acme Bar 5ct - Mint"], "Acme Bar 5ct - Grape", "joined"],
    // read past the pack, these three would join a family they don't belong to
    ["a family of packs", "mint50", ["Mint - 5ct"], "Acme 50K - Mint Ice - 5ct", ""],
    ["a family of packs", "mint50", ["Mint - 5ct"], "Acme 50K - Mint Ice 5ct", ""],
    ["another product", "acme15", ["=Acme 15K - Mint - 5ct"], "Acme - Wrap 15K 5ct", ""],
  ])("a pack at the end, %s: %s %j, new %s: %j", async (_c, family, old, name, want) => {
    const whole = (o: string) => (o.startsWith("=") ? o.slice(1) : `Acme 50K - ${o}`);
    const { run } = setup([...old.map((o) => flavor(family, whole(o))), fresh("n", name)]);
    const out = await run("n");
    expect(out?.joined.length ? "joined" : (out?.unsure[0].why ?? "")).toBe(want);
  });

  it("a brand with a number and the flavor behind a dash: joins", async () => {
    const old = ["Zero", "Cherry"].map((f) => flavor("cola", `${heading.cola} - ${f}`));
    const { run } = setup([...old, fresh("n", `${heading.cola} - Lime`)]);
    expect(await run("n")).toMatchObject({ joined: [{ id: "n" }], unsure: [] });
  });

  it("no family fits, only loose flavors: nothing is said", async () => {
    const { run } = setup([fresh("n", `${BAR} - Grape`), fresh("m", `${BAR} - Plum`)]);
    expect(await run("n", "m")).toBeUndefined();
  });

  it("each of many is judged on its own: most of them odd doesn't hold back the one that fits", async () => {
    const odd = Array.from({ length: 9 }, (_, i) =>
      fresh(`o${i}`, `${BAR} - Odd ${"abcdefghj"[i]}x`, { unitsPerBox: 10 }),
    );
    const { run } = setup([...three(), ...odd, fresh("n", `${BAR} - Grape`)]);
    const out = await run("n", ...odd.map((o) => o.id));
    expect([out?.joined.map((j) => j.id), out?.unsure.length]).toEqual([["n"], 9]);
  });

  it("more than 200 go in parts, under one Undo", async () => {
    const many = Array.from({ length: 201 }, (_, i) =>
      fresh(`n${i}`, `${BAR} - ${String.fromCharCode(97 + (i % 26), 97 + Math.floor(i / 26))}q`),
    );
    const { run, link } = setup([...three(), ...many]);
    expect((await run(...many.map((m) => m.id)))?.joined).toHaveLength(201);
    expect(link.mock.calls.map(([, all]) => all.length)).toEqual([200, 1]);
    expect(new Set(link.mock.calls.map(([, , linkId]) => linkId)).size).toBe(1);
  });

  it.each([
    ["is refused", jest.fn().mockResolvedValue([])],
    ["throws", jest.fn().mockRejectedValue(new Error("db"))],
  ])("a link that %s: saved all the same, offered again", async (_c, link) => {
    const { run } = setup([...three(), fresh("n", `${BAR} - Grape`)], link);
    expect(await run("n")).toMatchObject({
      joined: [],
      unsure: [{ id: "n", flavor: "Grape", why: "failed", families: [BAR_REF] }],
    });
  });

  it.each([
    ["in other capitals", `${BAR} - MINT`, {}],
    ["with another box size", `${BAR} - Mint`, { unitsPerBox: 10 }],
    ["as an old short row", `${BAR} - Plum`, {}],
  ])("the family has that name already, %s: says so and tries nothing", async (_c, name, over) => {
    const short = { ...flavor("bar", "Plum"), nameIsWhole: false };
    const { run, link } = setup([...three(), short, fresh("n", name, over)]);
    expect((await run("n"))?.unsure).toMatchObject([
      { id: "n", why: "taken", families: [BAR_REF] },
    ]);
    expect(link).not.toHaveBeenCalled();
  });

  it("a catalog that can't be read never fails the save", async () => {
    const { run, findMany } = setup([]);
    findMany.mockRejectedValue(new Error("db"));
    expect(await run("n")).toBeUndefined();
  });

  describe("the doors", () => {
    const user = { sub: "u1", username: "Ann" } as never;
    const door = (familyJoin: unknown) => {
      const service = {
        create: jest.fn().mockResolvedValue({ id: "n", name: `${BAR} - Grape` }),
        costVisibleFor: jest.fn().mockResolvedValue(true),
      };
      const join = jest.fn().mockResolvedValue(familyJoin);
      const c = new ProductsController(
        service as never,
        {} as never,
        {} as never,
        { join } as never,
      );
      return { c, join };
    };

    it("create carries the result; a family picked by hand is left alone", async () => {
      const { c, join } = door({ linkId: "l" });
      expect(await c.create({} as never, user)).toEqual({
        id: "n",
        name: `${BAR} - Grape`,
        familyJoin: { linkId: "l" },
      });
      expect(join.mock.calls).toEqual([[["n"], { actorId: "u1" }, "auto"]]);
      expect(await c.create({ parentProductId: "p" } as never, user)).not.toHaveProperty(
        "familyJoin",
      );
      expect(join).toHaveBeenCalledTimes(1);
    });

    it("the module gives it to its own controller and to the import", () => {
      for (const key of ["providers", "exports"]) {
        expect(Reflect.getMetadata(key, ProductsModule)).toContain(FamilyJoinService);
      }
    });
  });
});
