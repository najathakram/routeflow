import {
  changeProductLines,
  findProductLines,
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

  it("keeps the sizes, models and kinds it knows in lines of their own", () => {
    const names = ["15K", "X", "2", "X China", "Kit", "Pod"].flatMap((model) =>
      ["Mint", "Lime"].map((f) => `Acme Wave 5CT ${model} - ${f}`),
    );
    expect(offers(priced(names))).toHaveLength(6);
    expect(
      offers(priced(gummy("Mint Large", "Lime Large", "Kiwi Large", "Mint XL", "Lime XL"))),
    ).toEqual([
      "Acme Gummy 500MG LARGE [tick] Kiwi Large · Lime Large · Mint Large",
      "Acme Gummy 500MG XL [two: ] Lime XL · Mint XL",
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
      "Acme Gummy 500MG LARGES [two: ] Lime Larges · Mint Larges",
      "Acme Gummy 500MG MEDIUMS [two: ] Lime Mediums · Mint Mediums",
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
    raw = changeProductLines(raw, [line("A", ["a3", "b1"])], []);
    expect(parseProductLines(raw)).toEqual([line("A", ["a1", "a2", "a3", "b1"])]);
    raw = changeProductLines(raw, [], ["a3", "b1"]);
    expect(parseProductLines(raw)).toEqual([line("A", ["a1", "a2"])]);
    // a name in other capitals is the same product: it moves, it is never in two lines
    raw = changeProductLines(raw, [line("B", ["A2"])], []);
    expect(parseProductLines(raw)).toEqual([line("A", ["a1"]), line("B", ["A2"])]);
    expect(parseProductLines(changeProductLines(raw, [], ["a1", "a2"]))).toEqual([]);
  });
  it.each([null, "", "{", "7", '["Acme"]', '[{"name":1,"products":[]}]'])(
    "reads %s as none",
    (raw) => expect(parseProductLines(raw)).toEqual([]),
  );
});
