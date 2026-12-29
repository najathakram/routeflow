import type { CountableLine } from "./line-counts";
import { findProductLines, nestProductLines, summarizeByProduct } from "./product-name-groups";
import { parseProductLineNames, type FamilyProduct } from "./product-totals";

type Sold = FamilyProduct & { isActive?: boolean; pricePerUnit?: string };
type L = CountableLine & { p: Sold };
const product = (name: string, over: Partial<Sold> = {}): Sold => ({
  id: name,
  name,
  parentProductId: null,
  parent: null,
  isActive: true,
  pricePerUnit: "10.00",
  ...over,
});
/** "row name: how many lines" for one line of each product, one piece each; [] = no list. */
const rows = (picked: string[], ...products: Array<string | Sold>) =>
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

describe("findProductLines (W-2719)", () => {
  const find = (names: Array<string | Sold>, picked: string[] = []) =>
    findProductLines(
      names.map((n) => (typeof n === "string" ? product(n) : n)),
      picked,
    ).map((l) => ({ names: l.names, products: l.products.length, sure: l.sure }));
  const kits = ["Mango", "Lime", "Blue Ice", "Grape"].map((f) => `Acme Kit 30K ${f} 5-CT`);

  it("finds names that start the same way, sure when they have one price and a number", () => {
    expect(find(kits)).toEqual([{ names: ["Acme Kit 30K"], products: 4, sure: true }]);
    const dearer = product(kits[3], { pricePerUnit: "12.00" });
    expect(find([...kits.slice(0, 3), dearer])).toEqual([
      { names: ["Acme Kit 30K"], products: 4, sure: false },
    ]);
    const same = product(kits[3], { pricePerUnit: "10" }); // the same amount typed another way
    expect(find([...kits.slice(0, 3), same])[0].sure).toBe(true);
    expect(find(["Rose", "Oud", "Musk"].map((f) => `Acme Scent - ${f}`))).toEqual([
      { names: ["Acme Scent"], products: 3, sure: false },
    ]);
  });

  it("each size has its own price: two rows of one price each are still sure", () => {
    const tens = ["Mango", "Lime", "Grape"].map((f) =>
      product(`Acme Kit 30K ${f} 10-CT`, { pricePerUnit: "18.00" }),
    );
    expect(find([...kits, ...tens])).toEqual([
      { names: ["Acme Kit 30K"], products: 7, sure: true },
    ]);
  });

  it("adds the words they all share, and a pack at the end is not a size to cut at", () => {
    const drops = ["Mint", "Lime", "Grape"].map((f) => `Acme Drops 100MG-10CT JAR ${f}`);
    expect(find(drops)).toEqual([
      { names: ["Acme Drops 100MG-10CT JAR"], products: 3, sure: true },
    ]);
    const boxed = ["Mint", "Lime", "Grape"].map((f) => `Acme Gum 2g ${f} 15/Box`);
    expect(find(boxed)).toEqual([{ names: ["Acme Gum 2g"], products: 3, sure: true }]);
    const cased = boxed.map((n) => `${n} (10/Case)`);
    expect(find(cased)).toEqual([{ names: ["Acme Gum 2g"], products: 3, sure: true }]);
    const between = ["Mint", "Lime", "Grape"].map((f) => `Acme Gum 2g 30/Box ${f}`);
    expect(find(between)).toEqual([{ names: ["Acme Gum 2g 30/Box"], products: 3, sure: true }]);
  });

  it("a barcode's dash is no flavor dash, and a joined number keeps its unit", () => {
    const tabs = ["Mint", "Lime", "Grape"].map(
      (f, i) => `Acme Tab 5MG X 5 TABLET ${f} UPC:- 85008092569${i}`,
    );
    expect(find(tabs)).toEqual([{ names: ["Acme Tab 5MG X 5 TABLET"], products: 3, sure: true }]);
    const rolls = ["- 20 CTS Mint", "- 20 CTS Lime", "-20 CTS Grape"].map(
      (f) => `Acme Fruit Roll 2G ${f}`,
    );
    rolls[2] = rolls[2].replace(" -20", "-20");
    expect(find(rolls)).toEqual([
      { names: ["Acme Fruit Roll 2G-20 CTS"], products: 3, sure: true },
    ]);
  });

  it("one stray joins a group that is there already", () => {
    const pods = ["- Mango", "- Lime", "Assorted"].map((f) => `Acme Fruit Pod 30K ${f}`);
    expect(find(pods)).toEqual([{ names: ["Acme Fruit Pod 30K"], products: 3, sure: true }]);
  });

  it("one line holds a beginning and the longer one inside it, so the two never mix", () => {
    expect(find(jars)).toEqual([
      { names: ["Acme Jar 30ct 2g", "Acme Jar 30ct 2g Twin Roll"], products: 6, sure: true },
    ]);
    // the longer one is grouped already: its name still comes along, its products don't change
    expect(find(jars.slice(0, 5))).toEqual([
      { names: ["Acme Jar 30ct 2g", "Acme Jar 30ct 2g Twin Roll"], products: 3, sure: true },
    ]);
  });

  it("a sure line is not hidden inside a whole brand", () => {
    const scents = ["Rose", "Oud", "Musk"].map((f) => `Acme - ${f}`);
    expect(find([...scents, ...kits])).toEqual([
      { names: ["Acme", "Acme Kit 30K"], products: 7, sure: false },
      { names: ["Acme Kit 30K"], products: 4, sure: true },
    ]);
  });

  it("offers inches and feet, or a lamp and its kit, with their own rows", () => {
    const flavors = ["Zinc", "Brass", "Black"];
    const chains = ['"', "'"].flatMap((mark) =>
      flavors.map((f) => `Acme Steel Chain 6 ${mark} ${f}`),
    );
    const both = ['Acme Steel Chain 6 "', "Acme Steel Chain 6 '"];
    expect(find(chains)).toEqual(both.map((n) => ({ names: [n], products: 3, sure: true })));
    expect(rows(both, ...chains)).toEqual(['Acme Steel Chain 6 ": 3', "Acme Steel Chain 6 ': 3"]);
    const lamps = ["Lime", "Mint", "Grape", "- Kit Blue Ice"].map((f) => `Acme Lamp 30K ${f}`);
    expect(find(lamps)).toEqual([{ names: ["Acme Lamp 30K"], products: 3, sure: true }]);
    // the kit's size stands last: it is no flavor of the lamp, and no third name for it
    const sized = ["5-CT Mint", "5-CT Lime", "5-CT Mango", "- Kit Ice 5-CT"];
    const catalog = sized.map((f) => `Acme Lamp 30K ${f}`);
    expect(find(catalog)).toEqual([{ names: ["Acme Lamp 30K 5-CT"], products: 3, sure: true }]);
    expect(find(catalog.slice(1))).toEqual([]);
    // a dashed name counted under a pick is no beginning of its own
    const ice = ["Lime", "Mango - Ice", "Mango Grape"].map((f) => `Acme Kit 30K ${f}`);
    expect(find(ice, ["Acme Kit 30K"])).toEqual([]);
  });

  it.each<[string, Array<string | Sold>]>([
    ["two names", kits.slice(0, 2)],
    ["one name typed three ways", [kits[0], "ACME KIT 30K MANGO 5CT", "Acme Kit 30k Mango 5 ct"]],
    ["names whose numbers all differ", ["3", "5", "10"].map((n) => `Acme Kit 30K Mango ${n}-CT`)],
    ["inactive products", kits.map((n) => product(n, { isActive: false }))],
    [
      "products in a real family",
      kits.map((n) => product(n, { parentProductId: "fam", parent: { name: "Acme Jar" } })),
    ],
    ["products that group by their dash", kits.map((n) => n.replace("30K ", "30K 5-CT - "))],
    ["names that start with the number", ["5 Star Pad", "5 Alarm Sauce", "5 Point Tape"]],
    [
      "products with no name, or only a barcode for one",
      [undefined, "", "012345678905 Mint", "998877665544", "***"].map((name, i) =>
        product(`x${i}`, { name: name as string }),
      ),
    ],
    ["nothing", []],
  ])("finds nothing in %s", (_case, products) => {
    expect(find(products)).toEqual([]);
  });

  it("shows what the invoice will show, and nothing new once it is picked", () => {
    const catalog = [...kits, ...jars, "Acme Tray", "Acme Lighter Red"].map((n) => product(n));
    const lines = findProductLines(catalog, []);
    const names = lines.flatMap((l) => l.names);
    for (const line of lines) {
      const counted = rows(names, ...line.products).map((r) => Number(r.split(": ")[1]));
      expect(counted.reduce((a, b) => a + b, 0)).toBe(line.products.length);
      expect(Math.min(...counted)).toBeGreaterThan(1);
    }
    expect(findProductLines(catalog, names)).toEqual([]);
  });

  it("reads 10,000 products in a moment", () => {
    const catalog = Array.from({ length: 10_000 }, (_, i) =>
      product(`Acme Model${i % 700} Kit 30K Flavor${String.fromCharCode(97 + (i % 26))} ${i} 5-CT`),
    );
    const start = Date.now();
    findProductLines(catalog, []);
    expect(Date.now() - start).toBeLessThan(10_000);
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

  it("lists a beginning with the longer ones inside it", () => {
    const stored = [
      "Acme Jar 2g Twin",
      "Acme Pod 5K",
      "Acme Jar 2g",
      "Acme Jar 2gs",
      "ACME JAR 2G",
    ];
    expect(nestProductLines(stored)).toEqual([
      { names: ["Acme Jar 2g", "ACME JAR 2G"], inside: ["Acme Jar 2g Twin"] },
      { names: ["Acme Jar 2gs"], inside: [] },
      { names: ["Acme Pod 5K"], inside: [] },
    ]);
  });
});
