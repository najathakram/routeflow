import type { CountableLine } from "./line-counts";
import { summarizeByProduct } from "./product-name-groups";
import { parseProductLineNames, type FamilyProduct } from "./product-totals";

type L = CountableLine & { p: FamilyProduct };
const product = (name: string, over: Partial<FamilyProduct> = {}): FamilyProduct => ({
  id: name,
  name,
  parentProductId: null,
  parent: null,
  ...over,
});
/** "row name: how many lines" for one line of each product, one piece each; [] = no list. */
const rows = (picked: string[], ...products: Array<string | FamilyProduct>) =>
  summarizeByProduct(
    products.map((p): L => ({
      qty: 1,
      unit: "each",
      product: { unit: "each", unitsPerBox: null },
      p: typeof p === "string" ? product(p) : p,
    })),
    (l) => l.p,
    picked,
  ).map((r) => `${r.name}: ${r.lines}`);
const alone = (...names: string[]) => names.map((n) => `${n}: 1`);

const JARS = [
  "- Grape",
  "- Lime",
  "Mint",
  "Twin Roll - Grape",
  "Twin Roll - Lime",
  "Twin Roll Mint",
];
const jars = JARS.map((f) => `Acme Jar 30ct 2g ${f}`);

describe("summarizeByProduct (W-2719): a beginning the business picked", () => {
  it("adds up names without a dash, and none of them when nothing is picked", () => {
    const kits = ["Acme Kit 30K Mango 5-CT", "Acme Kit 30K Blue Ice 5-CT"];
    expect(rows([], ...kits)).toEqual([]);
    expect(rows(["Acme Kit 30K"], ...kits)).toEqual(["Acme Kit 30K 5CT: 2"]);
    expect(rows([" acme  KIT 30k "], ...kits)).toEqual(["Acme Kit 30K 5CT: 2"]);
  });

  it("keeps sizes, versions and kinds behind the beginning apart", () => {
    const kits = ["Mango 5-CT", "China Grape 5-CT", "Indo Grape 5-CT", "Grape 10-CT"];
    expect(rows(["Acme Kit 30K"], ...kits.map((f) => `Acme Kit 30K ${f}`))).toEqual([]);
    const wave = ["15K Mango", "X Mango", "2 Mango", "X Grape"].map((f) => `Acme Wave ${f}`);
    expect(rows(["Acme Wave"], ...wave)).toEqual([
      "Acme Wave 15K Mango: 1",
      "Acme Wave X: 2",
      "Acme Wave 2 Mango: 1",
    ]);
    const bars = ["Kit Mango", "Kit Grape", "Pod Mango"].map((f) => `Acme Bar 20K ${f}`);
    expect(rows(["Acme Bar 20K"], ...bars)).toEqual([
      "Acme Bar 20K KIT: 2",
      "Acme Bar 20K Pod Mango: 1",
    ]);
  });

  it("keeps a unit apart from its number when the beginning ends at the number", () => {
    const oil = ["qt Mint", "gal Mint", "qt Lime"].map((f) => `Acme Oil 5 ${f}`);
    expect(rows(["Acme Oil 5"], ...oil)).toEqual(["Acme Oil 5 QT: 2", "Acme Oil 5 gal Mint: 1"]);
    // "5 CT" is one word: a beginning never ends inside it
    const cups = ["Acme Cup 5 CT Red", "Acme Cup 5 CT Blue"];
    expect(rows(["Acme Cup 5"], ...cups)).toEqual([]);
  });

  it.each<[string, string, string[], string[]]>([
    [
      "inches and feet",
      "Acme Steel Chain 6",
      ['6 " Zinc', '6 " Brass', "6 ' Zinc"],
      ['Acme Steel Chain 6 ": 2', "Acme Steel Chain 6 ' Zinc: 1"],
    ],
    ["a percent", "Acme Alcohol 70", ["70 % Mint", "70 Mint"], []],
    [
      "ounces and pounds",
      "Acme Candy 5",
      ["5 ounce Mint", "5 ounce Lime", "5 pound Mint"],
      ["Acme Candy 5 OUNCE: 2", "Acme Candy 5 pound Mint: 1"],
    ],
    ["other units in words", "Acme Wire 5", ["5 meter Red", "5 kilo Red", "5 gram Red"], []],
  ])("keeps %s behind a picked number apart", (_case, picked, sizes, shown) => {
    const brand = picked.replace(/ \d+$/, "");
    expect(rows([picked], ...sizes.map((size) => `${brand} ${size}`))).toEqual(shown);
  });

  it.each<[string, string[], string[]]>([
    [
      "sizes in words and letters",
      ["Blue Small", "Blue Large", "- Black large", "Blue XL", "Blue XXL", "Blue L-Long"],
      ["Blue Small: 1", "LARGE: 2", "Blue XL: 1", "Blue XXL: 1", "Blue L-Long: 1"],
    ],
    [
      "sizes in two words",
      ["Large Blue", "- Red Large", "Extra Large Blue", "Red XX-Large", "Blue XX-Large"],
      ["LARGE: 2", "Extra Large Blue: 1", "XXLARGE: 2"],
    ],
    ["a minus", ["Red -2.00", "- Blue (–2.00)", "Red 2.00"], ["-2.00: 2", "Red 2.00: 1"]],
    [
      "a minus against a word, typed long or short",
      ["Red SPH-2.00", "- Blue SPH–2.00", "Red SPH 2.00"],
      ["-2.00: 2", "Red SPH 2.00: 1"],
    ],
    ["an X joined to a word", ["X-Mango", "- X-Lime", "Mango"], ["X: 2", "Mango: 1"]],
    ["Indonesia", ["Mango", "Lime", "Indonesia Mango"], [": 2", "Indonesia Mango: 1"]],
    ["a joined letter that is no model", ["Strawberry Z-Pop", "- Blue Z-Pop", "Lime"], [": 3"]],
  ])("holds the rules of the names with a dash: %s", (_case, flavors, shown) => {
    expect(rows(["Acme Glove 8mil"], ...flavors.map((f) => `Acme Glove 8mil ${f}`))).toEqual(
      shown.map((row) => `Acme Glove 8mil ${row}`.replace(" :", ":")),
    );
  });

  it("Extra Large never counts under a picked Large", () => {
    const gloves = ["Large Blue", "Large Red", "Extra Large Blue", "X-Large Red"];
    const names = gloves.map((f) => `Acme Glove ${f}`);
    const shown = ["Acme Glove Large: 2", ...alone(...names.slice(2))];
    expect(rows(["Acme Glove Large"], ...names)).toEqual(shown);
    // one extra size is one row, however it is typed
    const both = ["Acme Glove Large: 2", "Acme Glove XLARGE: 2"];
    expect(rows(["Acme Glove Large", "Acme Glove"], ...names)).toEqual(both);
  });

  it("reads a kind word behind a dash too, in any order of the lines", () => {
    const sold = ["- Kit Mango", "Mango", "Kit Lime"].map((f) => `Acme Bar 20K ${f}`);
    const shown = ["Acme Bar 20K KIT: 2", "Acme Bar 20K Mango: 1"];
    expect(rows(["Acme Bar 20K"], ...sold)).toEqual(shown);
    expect(rows(["Acme Bar 20K"], ...[...sold].reverse()).sort()).toEqual(shown);
    expect(rows(["Acme Bar 20K"], ...sold.slice(0, 2))).toEqual([]);
    expect(rows(["Acme Bar 20K"], ...sold.slice(0, 2).reverse())).toEqual([]);
    const ice = ["Acme Kit 30K Mango - Ice", "Acme Kit 30K Lime"];
    expect(rows(["Acme Kit 30K"], ...ice)).toEqual(["Acme Kit 30K: 2"]);
  });

  it("two kits that group by their dash keep their row, and no bar joins it", () => {
    const kits = ["Acme Bar 20K - Kit Mango", "Acme Bar 20K - Kit Lime"];
    const bars = ["Acme Bar 20K Mango", "Acme Bar 20K Lime"];
    expect(rows(["Acme Bar 20K"], ...kits, ...bars)).toEqual([
      "Acme Bar 20K: 2",
      ...alone(...bars),
    ]);
  });

  it.each(["Kit Ice 5-CT", "Battery 5-CT", "Ice Kit 5-CT"])(
    "a dash row that hides a kind takes no picked name in, its size last: %s",
    (kind) => {
      const lamps = ["Acme Lamp 30K 5-CT Mint", "Acme Lamp 30K 5-CT Lime"];
      const kits = [`Acme Lamp 30K - ${kind}`, `Acme Lamp 30K - Red ${kind}`];
      const one = "Acme Lamp 30K 5-CT: 2";
      expect(rows(["Acme Lamp 30K 5-CT"], ...lamps, kits[0])).toEqual([one, ...alone(kits[0])]);
      expect(rows(["Acme Lamp 30K 5-CT"], kits[0], ...lamps)).toEqual([...alone(kits[0]), one]);
      const today = "Acme Lamp 30K 5CT: 2";
      expect(rows([], ...lamps, ...kits)).toEqual([...alone(...lamps), today]);
      expect(rows(["Acme Lamp 30K 5-CT"], ...lamps, ...kits)).toEqual([...alone(...lamps), today]);
    },
  );

  it("a unit behind the dash is hidden too, when the number stands before it", () => {
    const oil = ["Acme Motor Oil 5 - qt Red 2-CT", "Acme Motor Oil 5 2-CT Mint"];
    expect(rows(["Acme Motor Oil 5 2-CT"], ...oil, "Acme Motor Oil 5 2-CT Lime")).toEqual([
      ...alone(oil[0]),
      "Acme Motor Oil 5 2-CT: 2",
    ]);
  });

  it("counts a name under the longest beginning it starts with", () => {
    const picked = ["Acme Jar 30ct 2g", "Acme Jar 30ct 2g Twin Roll"];
    const two = ["Acme Jar 30ct 2g: 3", "Acme Jar 30ct 2g Twin Roll: 3"];
    expect(rows(picked, ...jars)).toEqual(two);
    expect(rows([...picked].reverse(), ...jars)).toEqual(two);
  });

  it("takes a dash after a beginning the dash rule leaves alone, and whole words only", () => {
    const shots = ["Acme Shot 12ct - Grape", "Acme Shot 12ct Lemon", "Acme Shotgun 12ct Lemon"];
    expect(rows(["Acme Shot 12ct"], ...shots)).toEqual([
      "Acme Shot 12ct: 2",
      "Acme Shotgun 12ct Lemon: 1",
    ]);
  });

  it("a name that groups by its own dash keeps its row after any pick", () => {
    const pods = ["Acme Kit 30K - Mango", "Acme Kit 30K - Lime"];
    expect(rows(["Acme Kit"], ...pods)).toEqual(["Acme Kit 30K: 2"]);
    const turbo = "Acme Pod 30K Turbo 5CT";
    const sold = [`${turbo} - Mint`, `${turbo} - Ice`, turbo];
    expect(rows([], ...sold)).toEqual([`${turbo}: 3`]);
    expect(rows(["Acme Pod 30K"], ...sold)).toEqual([`${turbo}: 3`]);
  });

  it("the product without a flavor counts under its own name when that is picked", () => {
    expect(rows(["Acme Kit 30K"], "Acme Kit 30K", "Acme Kit 30K Mango")).toEqual([
      "Acme Kit 30K: 2",
    ]);
  });

  it("a product read without its name still hides the list", () => {
    const nameless = product("x", { name: undefined as unknown as string });
    const kits = ["Acme Kit 30K Mango", "Acme Kit 30K Lime"];
    expect(rows(["Acme Kit 30K"], ...kits, nameless)).toEqual([]);
  });

  it("a product whose name was cleared keeps its own blank row, whatever is picked", () => {
    const blanks = ["x", "y"].map((id) => product(id, { name: "" }));
    const kits = ["Acme Kit 30K Mango", "Acme Kit 30K Lime"];
    for (const picked of [["Acme Kit 30K"], ["Acme Kit 30K", "***"], ["Acme Kit 30K", ""]])
      expect(rows(picked, ...kits, ...blanks)).toEqual(["Acme Kit 30K: 2", ": 1", ": 1"]);
  });

  it("a picked beginning with no plain word adds nothing up", () => {
    const names = ["5CT 012345678905", "5CT Lime", "5CT Mint"];
    for (const picked of ["012345678905", "---", "5CT"])
      expect(rows([picked], ...names)).toEqual([]);
  });

  it("a real family wins over a picked beginning", () => {
    const linked = (name: string) =>
      product(name, { parentProductId: "fam", parent: { name: "Acme Jar" } });
    const kits = [linked("Acme Kit 30K Mango"), linked("Acme Kit 30K Lime")];
    expect(rows(["Acme Kit 30K"], ...kits, "Acme Kit 30K Grape")).toEqual([
      "Acme Jar: 2",
      "Acme Kit 30K Grape: 1",
    ]);
  });
});

describe("the picked beginnings as they are stored (W-2719)", () => {
  it("never saved or unreadable is none; texts are trimmed, blanks and repeats dropped", () => {
    for (const raw of [null, undefined, "", "{", "{}", '"Acme"'])
      expect(parseProductLineNames(raw)).toEqual([]);
    expect(parseProductLineNames('[" Acme Kit 30K ","Acme Kit 30K",""," ",3,null]')).toEqual([
      "Acme Kit 30K",
    ]);
  });
});
