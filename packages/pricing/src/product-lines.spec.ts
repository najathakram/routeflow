import {
  changeProductLines,
  findProductLines,
  flavorGroups,
  flavorInName,
  parseProductLines,
  summarizeByProduct,
  type ProductLine,
} from "./product-lines";

const product = (
  name: string,
  more: { pricePerUnit?: number; unitsPerBox?: number | null; parentProductId?: string } = {},
) => ({ id: name, name, ...more });
const rowsOf = (names: string[], picked: ProductLine[] = []) =>
  summarizeByProduct(
    names.map((name) => ({ qty: 1, unit: "each", unitsPerBox: 1, product: product(name) })),
    (line) => line.product,
    picked,
  ).map((row) => `${row.name.replace(/\u00a0/g, " ")}: ${row.lines}`);
const pod = (...flavors: string[]) => flavors.map((f) => `Acme Pod 30K 5-CT - ${f}`);
const gummy = (...flavors: string[]) => flavors.map((f) => `Acme Gummy 500MG - ${f}`);
const line = (name: string, products: string[]): ProductLine => ({ name, products });
/** What the card offers: the name, a tick or the doubt, and the texts in view. */
const offers = (catalog: Array<ReturnType<typeof product>>, picked: ProductLine[] = []) =>
  findProductLines(catalog, picked).map(
    (l) =>
      `${l.name} [${l.doubts.map((d) => `${d.why}: ${d.odd.join(", ")}`).join("; ") || "tick"}]${l.known ? " known" : ""} ${l.products.map((p) => p.text).join(" · ")}`,
  );
const priced = (names: string[], pricePerUnit = 10, unitsPerBox: number | null = 5) =>
  names.map((n) => product(n, { pricePerUnit, unitsPerBox }));

describe("summarizeByProduct", () => {
  const POD = "Acme Pod 30K 5-CT";
  it("adds up nothing by a name nobody confirmed", () => {
    expect(rowsOf(pod("Mint", "Lime"))).toEqual([]);
    expect(rowsOf(["Acme Farm 5LB - Mango", "Acme Farm 5LB - Lime"])).toEqual([]);
  });

  it("adds up the products of a confirmed line, whatever their words", () => {
    const names = [...pod("Mint", "Moon Mist", "Black"), "Acme Pod 30K Turbo Grape 5-CT"];
    expect(rowsOf(names, [line(POD, names)])).toEqual([`${POD}: 4`]);
  });

  it("knows a confirmed name by its whole text; only case and spaces may differ", () => {
    const picked = [line(POD, pod("Mint", "Lime"))];
    expect(rowsOf(["ACME POD  30K 5-CT - mint ", ...pod("Lime")], picked)).toEqual([`${POD}: 2`]);
    for (const other of ["Mint XL", "Mints", "Mint.", "Mint 6'", "Mint+"])
      expect(rowsOf(pod("Lime", other), picked)).not.toContainEqual(expect.stringMatching(/: 2$/));
  });

  it("keeps a new or renamed product on its own row, and says so", () => {
    const picked = [line(POD, pod("Mint", "Lime"))];
    expect(rowsOf(pod("Mint", "Lime", "Moon Mist"), picked)).toEqual([
      `${POD} (2 of 3 lines): 2`,
      `${POD} - Moon Mist: 1`,
    ]);
    expect(rowsOf(["Acme Pod 50K 5-CT - Mint", ...pod("Lime", "Mint")], picked)).toEqual([
      "Acme Pod 50K 5-CT - Mint: 1",
      `${POD}: 2`,
    ]);
  });

  it("never carries a word from one line to another", () => {
    const picked = [line("Acme Tea 20CT", ["Acme Tea 20CT - Turbo", "Acme Tea 20CT - Mint"])];
    expect(rowsOf([...pod("Turbo", "Mint"), "Acme Tea 20CT - Mint"], picked)).toEqual([]);
  });

  it("hides the list when a product was read without its name", () => {
    const names = [...pod("Mint", "Lime"), undefined as unknown as string];
    expect(rowsOf(names, [line(POD, pod("Mint", "Lime"))])).toEqual([]);
  });

  it("counts exactly the confirmed names: new, renamed, and sizes nobody can read", () => {
    const mintLime = [line(POD, pod("Mint", "Lime"))];
    expect(rowsOf(pod("Mint", "Lime", "Turbo Mint"), mintLime)).toEqual([
      `${POD} (2 of 3 lines): 2`,
      `${POD} - Turbo Mint: 1`,
    ]);
    // Mint was renamed to Mint XL after the yes
    expect(
      rowsOf(pod("Lime", "Kiwi", "Mint XL"), [line(POD, pod("Mint", "Lime", "Kiwi"))]),
    ).toEqual([`${POD}: 2`, `${POD} - Mint XL: 1`]);
    const GUMMY = "Acme Gummy 500MG";
    const sizes = gummy("Mint Lge", "Lime Mdm", "Kiwi Grande");
    expect(rowsOf(sizes)).toEqual([]);
    expect(rowsOf(sizes, [line(GUMMY, sizes)])).toEqual([`${GUMMY}: 3`]);
    const feet = gummy("Mint", "Lime", "Mint 6'", 'Mint 6"');
    expect(rowsOf(feet, [line(GUMMY, gummy("Mint", "Lime"))])).toEqual([
      `${GUMMY}: 2`,
      `${GUMMY} - Mint 6': 1`,
      `${GUMMY} - Mint 6": 1`,
    ]);
  });

  it("adds up on the invoice what the card offered, model by model", () => {
    const names = ["15K", "X", "2"].flatMap((m) =>
      ["Mint", "Lime"].map((f) => `Acme Wave ${m} 5CT - ${f}`),
    );
    const offered = findProductLines(priced(names), []);
    const picked = offered.map((l) =>
      line(
        l.name,
        l.products.map((p) => p.name),
      ),
    );
    expect(rowsOf(names, picked)).toEqual([
      "Acme Wave 15K 5CT: 2",
      "Acme Wave X 5CT: 2",
      "Acme Wave 2 5CT: 2",
    ]);
  });

  it("prepares a saved list once, not on every draw", () => {
    let reads = 0;
    const picked = [{ name: "Acme Mints", products: ["Mint"] }];
    Object.defineProperty(picked[0], "products", { get: () => (reads++, ["Mint"]) });
    for (let draw = 0; draw < 2; draw++)
      expect(rowsOf(["Mint", "Mint"], picked)).toEqual(["Acme Mints: 2"]);
    expect(reads).toBe(1);
  });

  it("lets a real family win", () => {
    const parent = { name: "Acme Shot" };
    const flavor = (id: string) => ({ ...product("Mint"), id, parentProductId: "f", parent });
    const products = [flavor("a"), flavor("b"), product("Mint")];
    const rows = summarizeByProduct(
      products.map((p) => ({ qty: 1, unit: "each", unitsPerBox: 1, product: p })),
      (l) => l.product,
      [line("Acme Mints", ["Mint"])],
    );
    expect(rows.map((r) => `${r.name}: ${r.lines}`)).toEqual(["Acme Shot: 2", "Acme Mints: 1"]);
  });
});

describe("summarizeByProduct with singles: a list of invoices (W-3656)", () => {
  const POD = "Acme Pod 30K 5-CT";
  const picked = [line(POD, pod("Mint", "Grape"))];
  const sale = (name: string | null | undefined, qty: number, more: object = {}) => ({
    qty,
    unit: "each",
    unitsPerBox: 1,
    product: name == null ? (name as null | undefined) : product(name),
    ...more,
  });
  const rows = (lines: Array<ReturnType<typeof sale>>, singles = true) =>
    summarizeByProduct(lines, (l) => l.product, picked, { singles }).map(
      (r) => `${r.name}: ${r.headline}`,
    );
  const invoice = [
    sale(`${POD} - Mint`, 20),
    sale(`${POD} - Grape`, 5),
    sale("Acme Bolt", 3),
    sale(null, 1),
  ];

  it("a product on one line has its own row; lines without a product stay last", () => {
    expect(rows(invoice)).toEqual([`${POD}: 25 pcs`, "Acme Bolt: 3 pcs", "Other lines: 1 line"]);
  });

  it("one line answers one row, under its full name; none without the option", () => {
    expect(rows([sale(`${POD} - Mint`, 20)])).toEqual([`${POD} - Mint: 20 pcs`]);
    expect(rows([sale(`${POD} - Mint`, 20)], false)).toEqual([]);
    const flavor = { id: "m", name: "Mint", parentProductId: "f", parent: { name: "Acme Shot" } };
    const read = { ...flavor, fullName: "Acme Shot - Mint" };
    const one = summarizeByProduct([sale(null, 2)], () => read, [], { singles: true });
    expect(one.map((r) => r.name)).toEqual(["Acme Shot - Mint"]);
  });

  it("only charges, no line, and a product nobody could read", () => {
    expect(rows([sale(null, 1), sale(null, 1)])).toEqual(["Other lines: 2 lines"]);
    expect(rows([])).toEqual([]);
    expect(rows([...invoice, sale(undefined, 1)])).toEqual([]);
  });

  it("an unclear line shows its lines, as on the invoice page", () => {
    const packed = { unitsPerBox: 10 };
    expect(rows([sale("Acme Bolt", 3, packed), sale("Acme Bolt", 2, packed)])).toEqual([
      "Acme Bolt: 2 lines",
    ]);
  });
});

describe("findProductLines", () => {
  it("offers a line with every flavor in view, with or without a dash", () => {
    const names = [
      ...pod("Mint", "Moon Mist"),
      "Acme Pod 30K Blue Ice 5-CT",
      "ACME POD (30K) 5 CTS - S’mores",
    ];
    expect(offers(priced(names))).toEqual([
      "Acme Pod 30K 5-CT [tick] ACME POD (30K) 5 CTS - S’mores · Acme Pod 30K Blue Ice 5-CT · Mint · Moon Mist",
    ]);
  });

  it("reads past the country a product comes from (W-3743)", () => {
    const from = (country: string) => `Acme Bar 15K 5CT ${country}`;
    const names = [
      ...["China - Mint", "CHINA - Lime", "Indo - Kiwi", "(Indonesia) - Plum"].map(from),
      ...["Assorted Indonesian", "INDONASIA Peach", "- Mint", "- Grape"].map(from),
    ];
    expect(offers(priced(names))).toEqual([
      "Acme Bar 15K 5CT [tick] Assorted (Indonesian) · Grape · Kiwi (Indo) · Lime (CHINA) · Mint · Mint (China) · Peach (INDONASIA) · Plum (Indonesia)",
    ]);
    // all of them from there: the title needs no word about it
    expect(offers(priced(["Mint", "Lime", "Kiwi"].map((f) => from(`China - ${f}`))))).toEqual([
      "Acme Bar 15K 5CT [tick] Kiwi (China) · Lime (China) · Mint (China)",
    ]);
  });

  it.each([
    ["- China - @", "China"],
    ["[China] - @", "China"],
    ["(China) - @", "China"],
    ["(Made in China) - @", "China"],
    ["Made in China - @", "China"],
    [", China - @", "China"],
    ["/ China - @", "China"],
    ["China Indonesia - @", "China, Indonesia"],
    ["China/Indo - @", "China, Indo"],
    ["(China/Indo) - @", "China, Indo"],
    ["China - @ (China)", "China"],
    ["China - @ (CHINA)", "CHINA"],
    ["@ – China", "China"],
    ["@ | China", "China"],
    ["- China @", "China"],
    ["- @, China", "China"],
  ])("nothing of the country is left in the name: %s (W-3743)", (written, shown) => {
    const of = (f: string) => `Acme Bar 15K 5CT ${written}`.replace("@", f).replace(" ,", ",");
    const far = ["Mint", "Lime", "Kiwi"].map(of);
    const texts = `Kiwi (${shown}) · Lime (${shown}) · Mint (${shown})`;
    expect(offers(priced(far))).toEqual([`Acme Bar 15K 5CT [tick] ${texts}`]);
    // and the same goods from here are in one line with them
    const all = [...far, "Acme Bar 15K 5CT - Plum"];
    expect(offers(priced(all))).toEqual([`Acme Bar 15K 5CT [tick] ${texts} · Plum`]);
  });

  it("a pack in one bracket with the country stays whole", () => {
    const of = (pack: string) => ["Mint", "Lime", "Kiwi"].map((f) => `Acme Bar 15K ${pack} - ${f}`);
    for (const pack of ["(5CT - China)", "(China - 5CT)", "(5CT, China)", "(China, 5CT)"])
      expect(offers(priced(of(pack)))[0]).toMatch(/^Acme Bar 15K \(5CT\) \[tick\]/);
  });

  it("a line is short only of what the card would offer it (W-3743)", () => {
    const far = ["Mint", "Lime"].map((f) => `Acme Bar 15K 5CT China - ${f}`);
    const near = ["Mint", "Kiwi"].map((f) => `Acme Bar 15K 5CT - ${f}`);
    const plum = "Acme Bar 15K 5CT - Plum";
    const both = [line("Acme Bar China", far), line("Acme Bar", near)];
    expect(rowsOf([...far, ...near, plum], both)).toEqual([
      "Acme Bar China: 2",
      "Acme Bar (2 of 3 lines): 2",
      `${plum}: 1`,
    ]);
    expect(rowsOf([...far, plum], both)).toEqual(["Acme Bar China: 2", `${plum}: 1`]);
    expect(offers(priced([...far, ...near, plum]), both)).toEqual(["Acme Bar [tick] known Plum"]);
    // one line for both countries, short of one from there
    const one = [line("Acme Bar", [far[0], near[0]])];
    expect(rowsOf([far[0], near[0], far[1]], one)).toEqual([
      "Acme Bar (2 of 3 lines): 2",
      `${far[1]}: 1`,
    ]);
    // only the line from there is saved: the card offers it the goods from here, and it says they are missing
    expect(rowsOf([...far, ...near], [both[0]])).toContain("Acme Bar China (2 of 4 lines): 2");
    expect(offers(priced([...far, ...near]), [both[0]])).toEqual([
      "Acme Bar China [tick] known Kiwi · Mint",
    ]);
  });

  it("a brand that has or begins with such a word keeps it", () => {
    const names = ["Mint", "Lime", "Kiwi"].flatMap((f) => [
      `Acme INDOBLEND 10CT - ${f}`,
      `China Acme 15K 5CT - ${f}`,
      `Acme Indo-Blend 5CT - ${f}`,
    ]);
    expect(offers(priced(names)).map((o) => o.split(" [")[0])).toEqual([
      "Acme INDOBLEND 10CT",
      "China Acme 15K 5CT",
      "Acme Indo-Blend 5CT",
    ]);
  });

  it("a saved line stays; what is missing goes to the one without a country", () => {
    const [mint, plum] = ["Acme Bar 15K 5CT - Mint", "Acme Bar 15K 5CT - Plum"];
    const lime = "Acme Bar 15K 5CT China - Lime";
    const saved = [line("Acme Bar China", [lime]), line("Acme Bar", [mint, plum])];
    const names = [lime, mint, plum, "Acme Bar 15K 5CT China - Kiwi"];
    expect(offers(priced(names), saved)).toEqual(["Acme Bar [tick] known Kiwi (China)"]);
    expect(rowsOf(names, [saved[1]])).toContain("Acme Bar (2 of 4 lines): 2");
  });

  it("keeps the sizes, models and kinds it knows in lines of their own", () => {
    const names = ["15K", "X", "2", "Kit", "Pod"].flatMap((model) =>
      ["Mint", "Lime"].map((f) => `Acme Wave 5CT ${model} - ${f}`),
    );
    expect(offers(priced(names))).toHaveLength(5);
    expect(
      offers(priced(gummy("Mint Large", "Lime Large", "Kiwi Large", "Mint XL", "Lime XL"))),
    ).toEqual([
      "Acme Gummy 500MG LARGE [turn: ] Kiwi Large · Lime Large · Mint Large",
      "Acme Gummy 500MG XL [turn: ; two: ] Lime XL · Mint XL",
    ]);
  });

  it("offers names with and without a dash together, and known sizes apart", () => {
    const kits = ["Mint 5-CT", "Lime 5-CT", "- Moon Mist 5ct"].map((f) => `Acme Kit 30K ${f}`);
    expect(offers(priced(kits))).toEqual([
      "Acme Kit 30K 5CT [tick] Lime 5-CT · Mint 5-CT · Moon Mist 5ct",
    ]);
    expect(
      offers(priced(gummy("Mint Larges", "Lime Larges", "Mint Mediums", "Lime Mediums"))),
    ).toEqual([
      "Acme Gummy 500MG LARGES [turn: ; two: ] Lime Larges · Mint Larges",
      "Acme Gummy 500MG MEDIUMS [turn: ; two: ] Lime Mediums · Mint Mediums",
    ]);
  });

  it("shows two sizes it doesn't know before anyone confirms them", () => {
    expect(offers(priced(gummy("Mint Larges", "Lime Mediums")))).toEqual([]); // it knows these two
    expect(offers(priced(gummy("Mint Lge", "Lime Mdm", "Kiwi Grande")))).toEqual([
      "Acme Gummy 500MG [tick] Kiwi Grande · Lime Mdm · Mint Lge",
    ]);
  });

  it("gives no tick when something differs, and names it", () => {
    expect(offers([...priced(gummy("Mint", "Lime")), ...priced(gummy("Kiwi Grande"), 14)])).toEqual(
      ["Acme Gummy 500MG [price: Kiwi Grande] Kiwi Grande · Lime · Mint"],
    );
    expect(offers([...priced(gummy("Mint", "Lime")), ...priced(gummy("Kiwi"), 10, 1)])).toEqual([
      "Acme Gummy 500MG [pack: Kiwi] Kiwi · Lime · Mint",
    ]);
    expect(offers(priced(["Acme Scent - Rose", "Acme Scent - Oud", "Acme Scent - Musk"]))).toEqual([
      "Acme Scent [size: ] Musk · Oud · Rose",
    ]);
    expect(offers(priced(["Acme Cable 12 A-1", "Acme Cable 12 B-1"]))).toEqual([]);
    expect(offers(priced(["Acme Cable 6FT Round", "Acme Cable 6FT Flat"]))).toEqual([
      "Acme Cable 6FT [two: ] Flat · Round",
    ]);
  });

  it("offers a new product for the line it belongs to, and nothing twice", () => {
    const picked = [line("Acme Pod 30K 5-CT", pod("Mint", "Lime"))];
    expect(offers(priced(pod("Mint", "Lime")), picked)).toEqual([]);
    expect(offers(priced(pod("Mint", "Lime", "Moon Mist")), picked)).toEqual([
      "Acme Pod 30K 5-CT [tick] known Moon Mist",
    ]);
  });

  it.each([
    ["more new products than confirmed ones", ["Mint", "Lime"], ["Kiwi", "Plum", "Rose"]],
    ["a tie with the new names first", ["Mint", "Lime"], ["Apple", "Berry"]],
    ["one of each, the new one first", ["Mint"], ["Apple"]],
  ])("measures a saved line by its confirmed products: %s", (_case, old, fresh) => {
    const picked = [line("Acme Pod 30K 5-CT", pod(...old))];
    const offer = (price: number, pack: number) =>
      offers([...priced(pod(...fresh), price, pack), ...priced(pod(...old))], picked);
    const [odd, view] = [fresh.join(", "), fresh.join(" · ")];
    expect(offer(10, 1)).toEqual([`Acme Pod 30K 5-CT [pack: ${odd}] known ${view}`]);
    expect(offer(14, 5)).toEqual([`Acme Pod 30K 5-CT [price: ${odd}] known ${view}`]);
    expect(offer(10, 5)).toEqual([`Acme Pod 30K 5-CT [tick] known ${view}`]);
  });

  it.each([
    ["5G", ".5G"],
    ["5%", "5"],
    ["6'", "6"],
    ["-1.50", "+1.50"],
    ["-1.50", "1.50"],
    ["#2", "2"],
    ["15/Box", "15/Case"],
  ])("%s and %s are two lines, saved or not", (one, two) => {
    const at = (size: string, ...flavors: string[]) =>
      flavors.map((f) => `Acme Gummy ${size} - ${f}`);
    const saved = at(one, "Mint", "Lime", "Kiwi");
    expect(offers(priced([...at(two, "Apple"), ...saved]), [line("Mine", saved)])).toEqual([]);
    const both = [...at(one, "Mint", "Lime"), ...at(two, "Apple"), `Acme Gummy - Berry ${two}`];
    const why = one === "15/Box" ? "turn: ; two: " : "two: "; // Case comes out of "Berry 15/Case"
    expect(offers(priced(both))).toEqual([
      `Acme Gummy ${one} [two: ] Lime · Mint`,
      `Acme Gummy ${two} [${why}] Acme Gummy - Berry ${two} · Apple`,
    ]);
  });

  it.each([
    ["Acme Juice - ", ["Apple 1 gal", "Lime 1 qt", "Kiwi 1 pt"]],
    ["Acme Cable - ", ["Red 6 ft", "Blue 6 in", "Gray 6'", "Pink 6"]],
    ["Acme Rice - ", ["Red 5 kg", "Gold 5 cnt", "Tan 5%", "Blue .5"]],
    ["Acme Lens - ", ["Red -1.50", "Blue +1.50", "Gray 1.50"]],
    ["Acme Milk 2L - ", ["Plain Box", "Mint Case", "Lime Gal"]],
  ])("a size after the flavor keeps products apart too: %s%s", (start, flavors) => {
    expect(offers(priced(flavors.map((f) => start + f)))).toEqual([]);
  });

  const ticked = (names: string[], picked: ProductLine[] = []) =>
    findProductLines(priced(names), picked).filter((l) => !l.doubts.length);

  it.each([
    [["Acme Juice - Apple 1 gallon", "Acme Juice - Lime 1 quart", "Acme Juice - Kiwi 1 pint"]],
    [["Acme Juice 1 Gallon Apple", "Acme Juice 1 Quart Lime", "Acme Juice 1 Pint Kiwi"]],
    [["Acme Cable - Red 6 feet", "Acme Cable - Gray 6 feet", "Acme Cable - Blue 6 inches"]],
    [["Acme Bar - Mint 8 ounce", "Acme Bar - Kiwi 8 ounces", "Acme Bar - Lime 8 pound"]],
    [["Mint 5 Boxes", "Lime 5 Pouches", "Kiwi 5 Cartons"].map((f) => `Acme Pod 30K - ${f}`)],
  ])("never ticks a number with two measures: %s", (names) => {
    expect(ticked(names)).toEqual([]);
  });

  it("names the products with another word after the number, for a saved line too", () => {
    const names = ["Mint 5 Sacks", "Lime 5 Sacks", "Kiwi 5 Crates"].map((f) => `Acme Tea - ${f}`);
    expect(offers(priced(names))).toEqual([
      "Acme Tea 5 [word: Kiwi 5 Crates] Kiwi 5 Crates · Lime 5 Sacks · Mint 5 Sacks",
    ]);
    expect(offers(priced(names), [line("Tea", names.slice(0, 2))])).toEqual([
      "Tea [word: Kiwi 5 Crates] known Kiwi 5 Crates",
    ]);
    expect(ticked(["Mint", "Lime", "Kiwi"].map((f) => `Acme Tea 5 Sacks - ${f}`))).toHaveLength(1);
    expect(ticked(["Mint", "Lime", "Kiwi"].map((f) => `Acme Tea 5 - ${f}`))).toHaveLength(1);
  });

  it("names no product when the word after the number has no usual", () => {
    const nimbus = (...flavors: string[]) => flavors.map((f) => `Nimbus 5000 ${f}`);
    const names = nimbus("Apple", "Berry", "Kiwi");
    expect(offers(priced(names))).toEqual(["Nimbus 5000 [words: ] Apple · Berry · Kiwi"]);
    expect(offers(priced([...names, ...nimbus("Apple Ice", "Lime")]))[0]).toContain("[words: ]");
    expect(offers(priced([...names, ...nimbus("Plum")]), [line("Nimbus 5000", names)])).toEqual([
      "Nimbus 5000 [word: Plum] known Plum",
    ]);
  });

  it("gives no tick when the products share only a brand and a pack count", () => {
    const goods = (brand: string) =>
      ["Cones", "Grinder", "Papers"].map((g) => `${brand} - ${g} 32pk`);
    expect(offers(priced(goods("Kappa")))).toEqual([
      "Kappa 32PK [brand: ] Cones 32pk · Grinder 32pk · Papers 32pk",
    ]);
    const flavors = ["Mint", "Lime", "Kiwi"];
    expect(offers(priced(flavors.map((f) => `Kappa 32pk 12/Case - ${f}`)))[0]).toContain("[brand");
    expect(ticked(goods("Kappa Wrap"))).toHaveLength(1);
    expect(ticked(flavors.map((f) => `Nimbus 5000 - ${f}`))).toHaveLength(1);
  });

  it("keeps nicotine in words apart", () => {
    const names = ["Mint Ice", "Lime Ice", "Kiwi Ice", "Zero Nicotine Mint", "Zero Nicotine Lime"];
    expect(offers(priced(names.map((f) => `Nimbus 5000 - ${f}`)))).toEqual([
      "Nimbus 5000 [turn: ] Kiwi Ice · Lime Ice · Mint Ice", // the name leaves out Ice
      "Nimbus 5000 ZERO NICOTINE [turn: ; two: ] Zero Nicotine Lime · Zero Nicotine Mint",
    ]);
    // without a dash the flavor may be a measure, so a person looks first
    expect(offers(priced(names.map((f) => `Nimbus 5000 ${f}`)))[0]).toBe(
      "Nimbus 5000 [words: ; turn: ] Kiwi Ice · Lime Ice · Mint Ice",
    );
  });

  it.each([
    ["Zero Nicotine *", "ZERO NICOTINE"],
    ["ZERO NICOTINE *", "ZERO NICOTINE"],
    ["* Nicotine Free", "NICOTINE FREE"],
    ["* (Nicotine-Free)", "NICOTINE FREE"],
    ["* Non-Nicotine", "NON NICOTINE"],
    ["* Without Nicotine Kit", "WITHOUT NICOTINE KIT"],
    ["* Mini Less Nicotine", "MINI LESS NICOTINE"],
    ["* 0 mg Nicotine 5ct", "0MG NICOTINE 5CT"],
    ["0 Nicotine * 5ct", "0 NICOTINE 5CT"],
    ["* Kit 0% Nicotine", "KIT 0% NICOTINE"],
    ["* No Battery", "NO BATTERY"],
    ["* No Case", "NO CASE"],
    ["* 5.0 Nicotine", "NICOTINE 5.0"],
  ])("a title keeps the word that turns another: %s", (flavor, title) => {
    for (const start of ["Nimbus 5000 - ", "Nimbus 5000 "]) {
      const all = ["Mint", "Lime", "Kiwi"].map((f) => start + flavor.replace("*", f));
      const normal = ["Mint", "Lime"].map((f) => `${start}${f} Nicotine`);
      const named = (names: string[]) => findProductLines(priced(names), []).map((l) => l.name);
      expect(named(all)).toEqual([`Nimbus 5000 ${title}`]);
      expect(named([...normal, ...all])).toEqual([`Nimbus 5000 ${title}`, "Nimbus 5000 NICOTINE"]);
    }
  });

  it.each([
    ["Zero Nicotine *", "ZERO NICOTINE"],
    ["ZERO NICOTINE *", "ZERO NICOTINE"],
    ["* Nicotine Free", "NICOTINE FREE"],
    ["* Nicotine Free Base", "NICOTINE FREE"],
    ["* Nicotine", "NICOTINE"],
    ["* 0-Nicotine", "0-NICOTINE"],
    ["Never Zero Nicotine *", "ZERO NICOTINE"],
    ["Reduced Nicotine *", "NICOTINE"],
    ["Nicotine and Tobacco Free *", "NICOTINE"],
    ["* Without Battery", "WITHOUT BATTERY"],
    ["* Battery Excluded", "BATTERY"],
    ["* Batteries Excluded", "BATTERIES"],
    ["* Charger Sold Separately", "CHARGER"],
    ["* Kit", "KIT"],
    ["* Jar Excluded", "JAR"],
    ["* Box Damaged", "BOX"],
    ["* Large", "LARGE"],
  ])("a word of the flavor in the title gives no tick: %s", (flavor, title) => {
    for (const start of ["Nimbus 5000 - ", "Nimbus 5000 "]) {
      const all = ["Mint", "Lime", "Kiwi", "Plum"].map((f) => start + flavor.replace("*", f));
      const [found] = findProductLines(priced(all), []);
      expect(found.name).toBe(`Nimbus 5000 ${title}`);
      expect(found.doubts).toContainEqual({ why: "turn", odd: [] });
      const [plum] = findProductLines(priced(all), [line("Mine", all.slice(0, 3))]);
      expect(plum.doubts).toContainEqual({ why: "turn", odd: [flavor.replace("*", "Plum")] });
    }
  });

  it.each([
    "* 2Batteries Not Included",
    "* 3mg/Nicotine Free Base",
    "* Reduced 3mg/Nicotine",
    "* 2Pods Excluded",
    "* 1/Charger Sold Separately",
    "* Nicotine.3mg",
    "* 0, Case",
    "* 15/Box",
    "* 5/Jar",
  ])("a word written onto a number gives no tick either: %s", (flavor) => {
    const all = ["Mint", "Lime", "Kiwi"].map((f) => `Nimbus 5000 - ${flavor.replace("*", f)}`);
    expect(offers(priced(all))).toEqual([expect.stringContaining("[turn: ]")]);
  });

  it.each(["* 6", "* 1.5", "* 5%", "* 5-CT", "* 3 mg"])(
    "a number or a measure keeps its tick: %s",
    (flavor) => {
      const all = ["Mint", "Lime", "Kiwi"].map((f) => `Nimbus 5000 - ${flavor.replace("*", f)}`);
      expect(ticked(all)).toHaveLength(1);
    },
  );

  it("a title has its words in the order of every product, a ticked one none from a flavor", () => {
    let seed = 7;
    const pick = (from: string[]) => from[(seed = (seed * 48271) % 2147483647) % from.length];
    const from = ["zero", "no", "low", "less", "free", "nicotine", "kit", "ice", "5ct", "case"];
    let ticks = 0;
    for (let set = 0; set < 2000; set++) {
      const words = [1, 2, 3, 4].slice(set % 4).map(() => pick(from));
      const all = ["Mint", "Lime", "Kiwi"].map((f) => `Nimbus 5000 - ${f} ${words.join(" ")}`);
      const names = [...all, "Nimbus 5000 - Plum 5ct"]; // ice is not in every product
      const [found] = findProductLines(priced(names), []);
      const title = found.name.toLowerCase().split(" ").slice(2);
      const said = title.filter((w) => w !== "5ct");
      let at = 0;
      const isInOrder = said.every((w) => (at = words.indexOf(w, at) + 1) > 0);
      expect([names[0], isInOrder]).toEqual([names[0], true]);
      if (found.doubts.length) continue;
      expect([names[0], said]).toEqual([names[0], []]);
      ticks++;
    }
    expect(ticks).toBeGreaterThan(100);
  });

  it.each([
    ["as typed", (n: string) => n],
    ["in capitals", (n: string) => n.toUpperCase()],
  ])("a unit before or after the flavor gives one offer, not two of one name: %s", (_case, put) => {
    const flavors = ["Mint", "Lime", "Kiwi"];
    const after = flavors.map((f) => put(`Acme Wave 2 - ${f} Case`));
    const before = flavors.map((f) => put(`Acme Wave 2 Case - ${f}`));
    const found = findProductLines([...priced(after, 100), ...priced(before, 190)], []);
    expect(found.map((l) => l.name)).toEqual([put("Acme Wave 2") + " CASE"]);
    expect(found[0].doubts).toEqual([
      { why: "price", odd: before },
      { why: "turn", odd: [] }, // CASE comes out of "Mint Case"
    ]);
    expect(found[0].products).toHaveLength(6);
  });

  it("two offers never have the same name, whatever the capitals", () => {
    let seed = 7; // the same made-up names on every run
    const pick = (from: string[]) => from[(seed = (seed * 48271) % 2147483647) % from.length];
    for (let set = 0; set < 2000; set++) {
      const names = [1, 2, 3].flatMap(() => {
        const size = pick(["2", "2 Case", "5 kg", "5", "12ct Box", "Kit 2"]);
        const end = pick(["", " Case", " kg", " Box", " 2", " Kit"]);
        return ["Mint", "Lime"].map((f) => `Acme Wave ${size} - ${f}${end}`);
      });
      const found = findProductLines(priced(names), []).map((l) => l.name.toLowerCase());
      expect([names, found]).toEqual([names, [...new Set(found)]]);
    }
  });

  it("writes a line the way most of its products do", () => {
    const names = ["ACME BAR 15K - Apple", "Acme Bar 15K - Lime", "Acme Bar 15K - Mint"];
    expect(ticked(names).map((l) => l.name)).toEqual(["Acme Bar 15K"]);
  });

  it("a number with two different words is never one ticked line", () => {
    const words =
      "gallon quart ounces pound foot feet inch liters Boxes pouch sack yard blip".split(" ");
    let tried = 0;
    for (const n of ["1", "2.5", "1/2", "#12"])
      for (const one of words)
        for (const two of words.filter((w) => w !== one))
          for (const put of [
            (f: string, w: string) => `Acme Tea - ${f} ${n} ${w}`,
            (f: string, w: string) => `Acme Tea ${n} ${w} ${f}`,
            (f: string, w: string) => `Acme Tea - ${f} ${n}-${w}`,
          ]) {
            const saved = [put("Mint", one), put("Lime", one)];
            const names = [put("Kiwi", two), ...saved];
            const mixed = [...ticked(names), ...ticked(names, [line("Tea", saved)])];
            expect([names, mixed]).toEqual([names, []]);
            tried++;
          }
    expect(tried).toBe(4 * 13 * 12 * 3);
  });

  it("one character of difference in a line's beginning is never ticked together", () => {
    const starts = [
      "Acme Gummy .5G 30%",
      "Acme Cable #2 6'",
      "Acme Lens -1.50",
      "Acme Pod 30K 5-CT",
    ];
    // capitals, spaces and the dash inside "5-CT" are no difference
    const plain = (t: string) => t.toLowerCase().replace(/(?<=\d)-(?=[a-z])|\s/g, "");
    let tried = 0;
    for (const start of starts)
      for (let i = 0; i < start.length; i++)
        for (const c of ["", ..."x7.%'+-/#"]) {
          const other = start.slice(0, i) + c + start.slice(i + 1);
          if (plain(other) === plain(start)) continue;
          tried++;
          const saved = ["Mint", "Lime", "Kiwi"].map((f) => `${start} - ${f}`);
          const catalog = priced([`${other} - Apple`, ...saved]);
          const mixed = [
            ...findProductLines(catalog, [line("Mine", saved)]),
            ...findProductLines(catalog, []).filter((l) => l.products.length > 3),
          ].filter((l) => !l.doubts.length);
          expect([other, mixed]).toEqual([other, []]);
        }
    expect(tried).toBeGreaterThan(500);
  });

  it("shows the whole name of a new product whose line is written another way", () => {
    const names = ["ACME POD (30K) 5 CTS - Apple", ...pod("Mint", "Lime")];
    expect(offers(priced(names), [line("Mine", pod("Mint", "Lime"))])).toEqual([
      "Mine [tick] known ACME POD (30K) 5 CTS - Apple",
    ]);
  });

  it("shows the whole name of what isn't written like the title, first in the list or not", () => {
    const pods = (start: string, ...flavors: string[]) => flavors.map((f) => `${start} - ${f}`);
    const odd = pods("Acme Pod (30K)", "Apple", "Berry");
    const usual = pods("Acme Pod 30K", "Mint", "Lime", "Kiwi");
    expect(offers(priced([...odd, ...usual]))).toEqual([
      `Acme Pod 30K [tick] ${odd.join(" · ")} · Kiwi · Lime · Mint`,
    ]);
    const one = usual.slice(0, 1);
    expect(offers(priced([...odd, ...one]), [line("Acme Pod 30K", one)])).toEqual([
      `Acme Pod 30K [tick] known ${odd.join(" · ")}`,
    ]);
  });

  it("leaves out linked products, parents, barcodes and names with nothing to go by", () => {
    const linked = [
      product("Acme Shot 12ct - Mint"),
      { ...product("Lime"), parentProductId: "Acme Shot 12ct - Mint" },
    ];
    expect(offers([...linked, ...priced(["Mint", "Lime", "12 Mint", "5 Lime"])])).toEqual([]);
    expect(
      offers(priced(["Acme Bar 20K Mint 5-CT UPC: 812345678901", "Acme Bar 20K Lime 5-CT UPC:-"])),
    ).toEqual(["Acme Bar 20K 5CT [two: ] Lime 5-CT · Mint 5-CT"]);
  });
});

describe("the stored list", () => {
  it("adds, moves and takes off by product, and keeps what others saved", () => {
    let raw = changeProductLines(null, [line("A", ["a1", "a2"]), line("B", ["b1"])], []);
    raw = changeProductLines(raw, [line("A", ["a3", "b1"])], ["b1"]); // taken out of B by hand
    expect(parseProductLines(raw)).toEqual([line("A", ["a1", "a2", "a3", "b1"])]);
    raw = changeProductLines(raw, [], ["a3", "b1"]);
    expect(parseProductLines(raw)).toEqual([line("A", ["a1", "a2"])]);
    // a name in other capitals is the same product: it is never in two lines
    raw = changeProductLines(raw, [line("B", ["A2"])], ["a2"]);
    expect(parseProductLines(raw)).toEqual([line("A", ["a1"]), line("B", ["A2"])]);
    expect(parseProductLines(changeProductLines(raw, [], ["a1", "a2"]))).toEqual([]);
  });

  it("an offer never takes a product out of a line somebody saved", () => {
    const raw = changeProductLines(null, [line("My name", ["a1", "a2"])], []);
    const offer = (...products: string[]) =>
      parseProductLines(changeProductLines(raw, [line("A", products)], []));
    expect(offer("a1", " A2 ")).toEqual([line("My name", ["a1", "a2"])]); // no line without a product
    expect(offer("a1", "a3")).toEqual([line("My name", ["a1", "a2"]), line("A", ["a3"])]);
    const two = changeProductLines(null, [line("A", ["a1", "A1"]), line("B", ["a1", "b1"])], []);
    expect(parseProductLines(two)).toEqual([line("A", ["a1"]), line("B", ["b1"])]);
  });

  it("a line with another name keeps its products and its place", () => {
    const raw = JSON.stringify([line("A", ["a1", "a2"]), line("B", ["b1"])]);
    const rename = (to: string, products: string[]) =>
      parseProductLines(changeProductLines(raw, [line(to, products)], products));
    expect(rename("My A", ["a1", "a2"])).toEqual([line("My A", ["a1", "a2"]), line("B", ["b1"])]);
    expect(rename("a", ["a1", "a2"])).toEqual([line("a", ["a1", "a2"]), line("B", ["b1"])]);
    // a product somebody added to the old line since stays there
    expect(rename("My A", ["a1"])).toEqual([
      line("A", ["a2"]),
      line("B", ["b1"]),
      line("My A", ["a1"]),
    ]);
  });

  it.each([
    ["Rook 300 2Batteries Not Included *", false],
    ["Rook 300 No Battery *", false],
    ["Rook 300 - *", true],
    ["Rook 300 - * Ice", false],
  ])("a word all products share and the name leaves out: %s ticked %s", (name, isTicked) => {
    const names = ["Mint", "Mango", "Grape"].map((f) => name.replace("*", f));
    expect(offers(priced(names))).toEqual([
      expect.stringContaining(isTicked ? "[tick]" : "[turn: ]"),
    ]);
  });

  it("keeps two spellings of one name as one line, as the sum does", () => {
    const [mint, lime, kiwi] = pod("Mint", "Lime", "Kiwi");
    for (const other of ["acme pod", "Acme  Pod", " ACME POD "]) {
      const once = changeProductLines(null, [line("Acme Pod", [mint]), line(other, [lime])], []);
      expect(parseProductLines(once)).toEqual([line("Acme Pod", [mint, lime])]);
      const later = parseProductLines(changeProductLines(once, [line(other, [kiwi])], []));
      expect(later).toEqual([line("Acme Pod", [mint, lime, kiwi])]);
      expect(rowsOf([mint, lime, kiwi], later)).toEqual(["Acme Pod: 3"]);
      // a list saved before is put right with the next change
      const old = JSON.stringify([line("Acme Pod", [mint]), line(other, [lime])]);
      expect(parseProductLines(changeProductLines(old, [], []))).toHaveLength(1);
      // the whole line taken off and added under a new spelling: the new one counts
      const all = parseProductLines(
        changeProductLines(once, [line(other, [mint, lime])], [mint, lime]),
      );
      expect(all).toEqual([line(other, [mint, lime])]);
    }
  });

  it.each([null, "", "{", "7", '["Acme"]', '[{"name":1,"products":[]}]'])(
    "reads %s as none",
    (raw) => expect(parseProductLines(raw)).toEqual([]),
  );
});

describe("flavorGroups (W-3657)", () => {
  const groupsOf = (...names: string[]) => [...flavorGroups(names.map((n) => product(n))).values()];

  const bars = (flavors: string) => flavors.split(", ").map((f) => `Acme Bar 15K 5CT - ${f}`);

  it("never groups another model, size, count or strength", () => {
    const others =
      "Acme Pulse 2 5CT - Mint, Acme Bar X 5CT - Mint, Acme Bar 25K 5CT - Mint, Acme Bar 15K 10CT - Mint, Acme Bar 15K 5CT China - Mint, Acme Kit 15K 5CT - Mint";
    const flavors =
      "Lime, Mint 6mg, Slim, King Size, King Red, Light, Lite Mint, III Mint, Mint IV, Regular Strength Red, Double Strength Red, Double Wide, Regular Light, Coils, Tank, Tips, Tray, Mint Display, Sample, Tablets, Single, Double, Triple, Bowl, Electric, Infused, Shot, Prime Lime";
    expect(groupsOf(...bars(flavors), ...others.split(", "))).toEqual([]); // no two of them
    expect(groupsOf("Acme 32PK - Cones", "Acme 32PK - Grinder")).toEqual([]);
    expect(groupsOf("Acme - Cola", "Acme - Chips")).toEqual([]);
  });

  it("asks nothing across countries: goods from elsewhere can have a price of their own (W-3743)", () => {
    const bar = (rest: string) => `Acme Bar 15K 5CT${rest}`;
    const all = [" China - Mint", " China - Lime", " - Mint", " - Kiwi"].map(bar);
    expect(groupsOf(...all).map((g) => `${g.name}: ${g.flavor}`)).toEqual([
      "Acme Bar 15K 5CT China: Mint",
      "Acme Bar 15K 5CT China: Lime",
      "Acme Bar 15K 5CT: Mint",
      "Acme Bar 15K 5CT: Kiwi",
    ]);
  });

  it("takes the same words for a flavor where they are one", () => {
    const flavors =
      "Mint, Double Apple, Double Mint, Triple Berry, Light Blue Razz, Lights Out, Northern Lights, Mango King, King Cake, King of Mint, Regular, Ivy Berry, Vivid Lime, Electric Lemonade, Fruit Bowl, Espresso Shot, Single Malt, Honey Infused";
    expect(groupsOf(...bars(flavors)).map((g) => g.flavor)).toEqual(flavors.split(", "));
  });

  it("groups the ways people type it", () => {
    const names = "Acme Kit 30K Mint 5-CT, Acme Kit 30K - Moon Mist 5ct, ACME KIT 30K LIME 5 CT";
    const found = groupsOf(...names.split(", "));
    expect(new Set(found.map((g) => g.key)).size).toBe(1);
    expect(found.map((g) => g.name)).toEqual(Array(3).fill("Acme Kit 30K 5CT"));
  });

  it("leaves out a linked flavor, a parent and one product on two lines", () => {
    const [mint, lime] = bars("Mint, Lime").map((n) => product(n));
    expect(flavorGroups([mint, mint]).size).toBe(0);
    expect(flavorGroups([mint, { ...lime, parentProductId: "fam" }]).size).toBe(0);
    const child = product("Acme Cola", { parentProductId: mint.id });
    expect(flavorGroups([mint, lime, child]).size).toBe(0);
    // the price question sends an unlinked product with its own name as the parent's: still one group
    const alone = [mint, lime].map((p) => ({
      ...p,
      parentProductId: null,
      parent: { name: p.name },
    }));
    expect(flavorGroups(alone)).toEqual(flavorGroups([mint, lime]));
    expect(flavorGroups(alone).size).toBe(2);
  });
});

describe("findProductLines with families (W-3743)", () => {
  const FAMILY = "Acme Bar 15K 5CT";
  const inFamily = (name: string, id = "fam", family = FAMILY) => ({
    ...product(name, { parentProductId: id, pricePerUnit: 10, unitsPerBox: 5 }),
    parent: { name: family },
    nameIsWhole: true,
  });
  const three = ["Mint", "Lime", "Kiwi"].map((f) => inFamily(`${FAMILY} - ${f}`));
  const grape = priced([`${FAMILY} - Grape`]);
  const find = (catalog: Parameters<typeof findProductLines>[0]) =>
    findProductLines(catalog, [], { families: true });

  it.each([
    ["another product of a brand with a number is not offered its family", "Acme 7 Broom", []],
    ["a flavor of such a brand is", "Acme 7 Cola Lime", ["Acme 7 Cola"]],
  ])("%s", (_c, name, families) => {
    const colas = ["Zero", "Cherry"].map((f) => inFamily(`Acme 7 Cola ${f}`, "c", "Acme 7 Cola"));
    const found = find([...colas, ...priced([name])]);
    expect(found.flatMap((l) => l.families.map((f) => f.name))).toEqual(families);
  });

  it("a family a person gave a longer name than its flavors have still gets new ones", () => {
    const old = ["Mint", "Lime"].map((f) =>
      inFamily(`Acme 5000 - ${f}`, "p", "Acme 5000 Puff Bars"),
    );
    expect(find([...old, ...priced(["Acme 5000 - Grape"])])[0].families).toHaveLength(1);
  });

  it.each([
    ["Acme 7 Tea", ["- Tea Mint", "- Tea Lime"], "Acme 7 - Steak Knife"],
    ["Acme 7 Cola", ["- Cola Zero", "- Cola Cherry"], "Acme 7 - Chocolate"],
  ])("a part of a word is not the family's word: %s", (family, old, name) => {
    const known = old.map((f) => inFamily(`Acme 7 ${f}`, "f", family));
    expect(find([...known, ...priced([name])])).toEqual([]);
  });

  it("a family with only the brand's name, or most of whose flavors begin another way, is offered with a doubt", () => {
    const why = (old: string[], family: string, name: string) =>
      find([...old.map((f) => inFamily(f, "f", family)), ...priced([name])]).map((l) => [
        l.families.length,
        l.doubts.map((d) => d.why),
      ]);
    const brand = ["Acme - Mint", "Acme - Lime", "Acme - Kiwi"];
    expect(why(brand, "Acme", "Acme - Lighter")).toEqual([[1, ["brand"]]]);
    const mints = ["Acme Bar 15K - Mint", "Zed 9 - Mint"];
    expect(why(mints, "All Mints", "Acme Bar 15K - Grape")).toEqual([[1, ["few"]]]);
    expect(why(mints, "All Mints", "Zed 9 - Lemon")).toEqual([[1, ["few"]]]);
    const most = [...mints, "Acme Bar 15K - Lime"];
    expect(why(most, "All Mints", "Acme Bar 15K - Grape")).toEqual([[1, []]]);
  });

  it("offers a new flavor to the family its line is in, by id", () => {
    const [found, ...more] = find([...three, ...grape]);
    expect(more).toEqual([]);
    expect(found).toEqual({
      name: FAMILY,
      known: true,
      families: [{ id: "fam", name: FAMILY }],
      products: [{ id: `${FAMILY} - Grape`, name: `${FAMILY} - Grape`, text: "Grape" }],
      doubts: [],
    });
    // a page that didn't ask gets no offer it can't save: as before
    expect(findProductLines([...three, ...grape], [])).toEqual([]);
  });

  it("knows an old short row by its family, and never offers a heading or a full family", () => {
    const short = { ...inFamily("Mint"), nameIsWhole: false };
    expect(find([short, ...grape])[0].families).toEqual([{ id: "fam", name: FAMILY }]);
    expect(find(three)).toEqual([]);
    const heading = { ...product(FAMILY), kind: "FAMILY" };
    expect(find([heading, ...grape])).toEqual([]);
  });

  it("measures by the family, and doubts when two fit", () => {
    const dear = priced([`${FAMILY} - Grape`, `${FAMILY} - Plum`, `${FAMILY} - Rose`], 12);
    expect(find([three[0], ...dear])[0].doubts).toEqual([
      { why: "price", odd: ["Grape", "Plum", "Rose"] },
    ]);
    const other = inFamily(`${FAMILY} China - Mint`, "cn", `${FAMILY} China`);
    const [found] = find([other, ...three, ...grape]);
    expect(found.families.map((f) => f.id)).toEqual(["fam", "cn"]);
    expect(found.doubts).toEqual([{ why: "families", odd: [FAMILY, `${FAMILY} China`] }]);
  });
});

describe("findProductLines: a country alone, and a bracket", () => {
  it.each([
    [["Acme 30K 5-CT China Assorted", "Acme 30K 5-CT Indonesia Assorted"], 0],
    [["Acme 30K 5-CT - Assorted (China)", "Acme 30K 5-CT - Assorted (Indo)"], 0],
    [["Acme 30K 5-CT INDONASIA Mint", "Acme 30K 5-CT Indonesia Mint"], 0],
    [["Mint (China)", "Mint (Indo)", "Grape (China)"].map((f) => `Acme 30K 5-CT - ${f}`), 3],
  ])("a country never makes a family: %j", (names, offered) => {
    expect(findProductLines(priced(names), []).flatMap((l) => l.products)).toHaveLength(offered);
  });

  it.each([
    ["Acme Premium 2CT (25 unit) @", "Acme Premium 2CT (25 unit)"],
    ["Acme Cones ( 60 PK 4 CT) @", "Acme Cones ( 60 PK 4 CT)"],
    ["Acme Bar 15K (@ Ice 5)", "Acme Bar 15K 5"],
    ["Acme Bar 15K (5 @)", "Acme Bar 15K 5"],
  ])("a name is never cut inside a bracket: %s", (name, line) => {
    const names = ["Assorted", "Brown", "Mint"].map((f) => name.replace("@", f));
    expect(findProductLines(priced(names), []).map((l) => l.name)).toEqual([line]);
  });
});

describe("a pack behind the flavor (W-4027)", () => {
  it.each([
    [["Acme 50K - Mint - 5ct", "Acme 50K - Grape - 5cts"], ["Acme 50K 5CT"]],
    [["Acme 50K - Mint - 5 ct", "Acme 50K - Grape - (5-CT)"], ["Acme 50K 5CT"]],
    [["Acme 50K - Mint - 5ct", "Acme 50K - Grape Mint 5ct"], ["Acme 50K 5CT"]],
    [["Acme 50K 5CT - Mint", "Acme 50K - Grape - 5ct"], ["Acme 50K 5CT"]],
    [["Acme 50K - Mint - 10/Box", "Acme 50K - Grape - 10/Box"], ["Acme 50K 10/BOX"]],
    // another pack, or none, is another line
    [["Acme 50K - Mint - 5ct", "Acme 50K - Grape - 10ct"], []],
    [["Acme 50K - Mint - 5ct", "Acme 50K - Grape"], []],
    [["Acme 50K - Mint - 5ct", "Acme 50K - Mint - 10ct"], []],
    // one flavor typed twice is no family
    [["Acme 50K - Mint - 5ct", "Acme 50K - Mint - 5 cts"], []],
    // no flavor in front of the pack, or a model or kind of goods
    [["Acme Bar - 5ct", "Acme Wrap - 5ct"], []],
    [["Acme - 15K - 5ct", "Acme - 30K - 5ct"], []],
    [["Acme 50K - Battery - 5ct", "Acme 50K - Mint - 5ct"], []],
    // the pack in the middle: as before
    [["Acme Bar - 5ct - Mint", "Acme Bar - 5ct - Grape"], ["Acme Bar - 5ct"]],
    [["Acme Bar 5ct - Mint", "Acme Bar 5ct - Grape"], ["Acme Bar 5ct"]],
    // a size is no pack
    [["Acme 50K - Mint - 30ml", "Acme 50K - Grape - 30ml"], []],
  ])("%j: %j", (names, lines) => {
    expect(findProductLines(priced(names), []).map((l) => l.name)).toEqual(lines);
  });

  it("the card shows each flavor with its pack", () => {
    const names = ["Mint", "Grape", "Peach"].map((f) => `Acme 50K - ${f} - 5ct`);
    expect(offers(priced(names))).toEqual([
      "Acme 50K 5CT [tick] Grape - 5ct · Mint - 5ct · Peach - 5ct",
    ]);
    expect(names.map(flavorInName)).toEqual(["Mint - 5ct", "Grape - 5ct", "Peach - 5ct"]);
    // a model in front of the pack is no flavor
    expect(flavorInName("Acme Wave - 15K - 5ct")).toBe("5ct");
  });

  it("the sum stays; only the hint now counts a flavor the card would offer", () => {
    const names = ["Mint", "Lime", "Grape"].map((f) => `Acme 50K - ${f} - 5ct`);
    expect(rowsOf(names, [line("Acme 50K 5CT", names.slice(0, 2))])).toEqual([
      "Acme 50K 5CT (2 of 3 lines): 2",
      "Acme 50K - Grape - 5ct: 1",
    ]);
  });
});
