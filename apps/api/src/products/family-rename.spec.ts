import { planFamilyRename, wholeNamed, type Flavor } from "./family-rename";
import { followFamily } from "./product-variant-name";

const FROM = "Acme Bar 15K";
const TO = "Acme Bar 20K";
const flavor = (name: string, more: Partial<Flavor> = {}): Flavor => ({
  id: name,
  name,
  variantName: name.split(" - ").pop() as string,
  nameIsWhole: true,
  isActive: true,
  ...more,
});
const plan = (flavors: Flavor[], from = FROM, to = TO) => {
  const { changed, kept } = planFamilyRename(flavors, { familyId: "fam", from, to });
  return { changed: changed.map((c) => c.name), kept: kept.map((k) => k.name) };
};

describe("followFamily (W-3743)", () => {
  it.each([
    ["Acme Bar 15K - Mint", FROM, TO, "Acme Bar 20K - Mint"],
    ["Acme Bar 15K 5CT China - Mint", FROM, TO, "Acme Bar 20K 5CT China - Mint"],
    ["ACME  bar 15k - Mint", FROM, TO, "Acme Bar 20K - Mint"],
    ["Acme Bar 15K", FROM, TO, "Acme Bar 20K"],
    ["Acme Barrel - Mint", "Acme Bar", "Acme Stick", null],
    ["Acme 1.5 - Mint", "Acme 1", "Acme 2", null],
    ["Mint Acme Bar 15K", FROM, TO, null],
    ["Acme (Bar) - Mint", "Acme (Bar)", "Acme $& Bar", "Acme $& Bar - Mint"],
    // it says the longer new name already
    ["Acme Bar 20K - Mint", "Acme Bar", TO, "Acme Bar 20K - Mint"],
    ["Acme Bar - Mint", "Acme Bar", TO, "Acme Bar 20K - Mint"],
    ["Acme Bar 20K - Mint", TO, "Acme Bar", "Acme Bar - Mint"],
    ["ACME BAR - Mint", "ACME BAR", "Acme Bar", "Acme Bar - Mint"],
  ])("%s: %s becomes %s", (name, from, to, expected) => {
    expect(followFamily(name, from, to)).toBe(expected);
  });
});

describe("planFamilyRename (W-3743)", () => {
  it("12 complete names change their beginning", () => {
    const twelve = Array.from({ length: 12 }, (_, i) => flavor(`${FROM} - F${i}`));
    expect(plan(twelve)).toEqual({ changed: twelve.map((_, i) => `${TO} - F${i}`), kept: [] });
  });

  it("another beginning stays and is listed; an archived one isn't listed", () => {
    const rows = [
      flavor("Acme Barrel - Mint"),
      flavor("Other - Lime", { isActive: false }),
      flavor(`${FROM} - Kiwi`, { isActive: false }),
    ];
    expect(plan(rows)).toEqual({ changed: [`${TO} - Kiwi`], kept: ["Acme Barrel - Mint"] });
  });

  it("an old short row, and a name that is only the flavor, follow by themselves", () => {
    const rows = [flavor("Mint", { nameIsWhole: false }), flavor("Lime")];
    expect(wholeNamed(rows)).toEqual([]);
    expect(plan(rows)).toEqual({ changed: [], kept: [] });
  });

  it("a taken name keeps the flavor: held as stored, as an old short row shows it, not by an archived one", () => {
    const mint = flavor(`${FROM} - Mint`);
    const held = { changed: [], kept: [mint.name] };
    expect(plan([mint, flavor(`${TO} - mint`)])).toEqual({
      changed: [],
      kept: [mint.name, `${TO} - mint`],
    });
    // shown as "<new> - Mint" once the family has its new name
    expect(plan([mint, flavor("Mint", { id: "short", nameIsWhole: false })])).toEqual(held);
    expect(plan([mint, flavor(`${TO} - Mint`, { isActive: false })]).changed).toEqual([
      `${TO} - Mint`,
    ]);
  });
});
