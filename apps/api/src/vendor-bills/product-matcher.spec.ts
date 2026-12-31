import {
  buildTokenWeights,
  composedProductName,
  matchLine,
  type MatchProduct,
} from "./product-matcher";

const product = (overrides: Partial<MatchProduct> = {}): MatchProduct => ({
  id: "p-1",
  name: "Widget",
  sku: null,
  barcode: null,
  unitSku: null,
  parentProductId: null,
  parent: null,
  nameIsWhole: false,
  kind: "STANDARD",
  isActive: true,
  ...overrides,
});

describe("composedProductName", () => {
  it("returns the bare name for a standalone product (no parent)", () => {
    expect(composedProductName(product({ name: "Big Red Chewing Gum" }))).toBe(
      "Big Red Chewing Gum",
    );
  });

  it("prefixes the parent name for a variant row", () => {
    const variant = product({
      name: "Cinnamon",
      parentProductId: "parent-1",
      parent: { name: "Big Red Chewing Gum" },
    });
    expect(composedProductName(variant)).toBe("Big Red Chewing Gum - Cinnamon");
  });

  it("falls back to the bare name when parentProductId is set but parent isn't loaded", () => {
    const variant = product({ name: "Cinnamon", parentProductId: "parent-1", parent: null });
    expect(composedProductName(variant)).toBe("Cinnamon");
  });

  it("doesn't double-prefix a legacy variant name that already carries the parent prefix", () => {
    const variant = product({
      name: "Big Red Chewing Gum Cinnamon",
      parentProductId: "parent-1",
      parent: { name: "Big Red Chewing Gum" },
    });
    expect(composedProductName(variant)).toBe("Big Red Chewing Gum Cinnamon");
  });

  it("keeps a marked product's whole name after its family was renamed (W-3743)", () => {
    const variant = product({
      name: "Acme Bar 15K - Mint",
      variantName: "Mint",
      nameIsWhole: true,
      parentProductId: "fam-1",
      parent: { name: "Acme Bar 20K" },
    });
    expect(composedProductName(variant)).toBe("Acme Bar 15K - Mint");
  });
});

describe("matchLine: one flavor name in two families (W-3743)", () => {
  const flavor = (id: string, family: string, sku: string | null = null) =>
    product({
      id,
      name: "Mint",
      variantName: "Mint",
      sku,
      parentProductId: `fam-${id}`,
      parent: { name: family },
    });
  const two = [flavor("b", "Acme Pod", "POD-1"), flavor("a", "Acme Bar")];
  const match = (raw: string, sku: string | null, products: MatchProduct[]) =>
    matchLine(raw, sku, products, buildTokenWeights(products));

  it("offers both and picks neither", () => {
    expect(match("Mint", null, two)).toEqual({
      matchedProductId: null,
      matchedProductName: null,
      confidence: "low",
      candidates: [
        { productId: "a", name: "Acme Bar - Mint", sku: null, score: 1 },
        { productId: "b", name: "Acme Pod - Mint", sku: "POD-1", score: 1 },
      ],
    });
  });

  it("stays sure of the one active product when an archived one has the same name", () => {
    const products = [{ ...two[0], isActive: false }, two[1]];
    expect(match("Mint", null, products)).toMatchObject({
      matchedProductId: "a",
      confidence: "high",
    });
  });

  it("picks the first when all of them are archived, as before", () => {
    const products = two.map((p) => ({ ...p, isActive: false }));
    expect(match("Mint", null, products)).toMatchObject({
      matchedProductId: "b",
      confidence: "high",
    });
  });

  it.each([
    ["the only product named so", "Mint", null, two.slice(1), "a"],
    ["the whole name", "acme pod - mint", null, two, "b"],
    ["the item code", "Mint", "POD-1", two, "b"],
  ])("stays sure with %s", (_label, raw, sku, products, id) => {
    expect(match(raw, sku, products)).toMatchObject({ matchedProductId: id, confidence: "high" });
  });

  const heading = (name: string) => product({ id: "heading", name, kind: "FAMILY", sku: "HEAD-1" });
  const inFamily = (name: string, family: string) => ({ ...flavor("own", family), name });
  const bothOrders = (list: MatchProduct[]) => [list, [...list].reverse()];

  it.each([
    [
      "a heading and a flavor",
      "Cool Mint",
      heading("Cool Mint"),
      inFamily("Cool Mint", "Acme Bar"),
    ],
    [
      "a heading and its flavor",
      "Acme Cola",
      heading("Acme Cola"),
      inFamily("Acme Cola", "Acme Cola"),
    ],
    [
      "a plain product and a flavor",
      "Cola",
      inFamily("Cola", "Acme Gum"),
      product({ id: "own", name: "Cola" }),
    ],
  ])("%s of one name: the right one is sure, in both read orders", (_label, raw, other, own) => {
    for (const products of bothOrders([{ ...other, id: "other" }, own]))
      expect(match(raw, null, products)).toMatchObject({
        matchedProductId: "own",
        confidence: "high",
      });
  });

  it("a line that names only the family offers its flavors, never the heading, and picks none", () => {
    const list = [heading("Acme Cola Gum"), inFamily("Red", "Acme Cola Gum")];
    for (const products of bothOrders(list)) {
      const byName = match("Acme Cola Gum", null, products);
      expect(byName).toMatchObject({ matchedProductId: null, confidence: "low" });
      expect(byName.candidates?.map((c) => c.productId)).toEqual(["own"]);
      expect(match("Unknown", "HEAD-1", products).matchedProductId).toBeNull();
    }
  });
});

describe("matchLine: a complete name in a renamed family (W-3743)", () => {
  const row = (id: string, name: string, flavor: string, nameIsWhole: boolean) =>
    product({
      id,
      name,
      variantName: flavor,
      nameIsWhole,
      parentProductId: "fam",
      parent: { name: "Acme Bar 20K" },
    });
  const mint = row("mint", "Acme Bar 15K - Mint", "Mint", true);
  const list = [
    product({ id: "fam", name: "Acme Bar 20K", kind: "FAMILY" }),
    row("cherry", "Cherry", "Cherry", false),
    row("grape", "Grape", "Grape", false),
    mint,
  ];
  const match = (raw: string, products = list) =>
    matchLine(raw, null, products, buildTokenWeights(products));

  it.each(["Acme Bar 20K - Mint", "Acme Bar 15K - Mint", "ACME BAR 20K MINT"])(
    "%s finds the marked product, under its own name",
    (raw) => {
      expect(match(raw)).toMatchObject({
        matchedProductId: "mint",
        matchedProductName: "Acme Bar 15K - Mint",
        confidence: "high",
      });
    },
  );

  it("a line with only the family's name offers all three alike and picks none", () => {
    const found = match("Acme Bar 20K");
    expect(found.matchedProductId).toBeNull();
    expect(found.candidates?.map((c) => c.name).sort()).toEqual([
      "Acme Bar 15K - Mint",
      "Acme Bar 20K - Cherry",
      "Acme Bar 20K - Grape",
    ]);
    expect(new Set(found.candidates?.map((c) => c.score)).size).toBe(1);
  });

  const own = (id: string, name: string, extra = {}) => ({
    ...row(id, name, "Mint", true),
    ...extra,
  });
  const plain = own("plain", "Acme Bar 20K - Mint");
  const china = own("china", "Acme Bar 20K - China - Mint");

  it.each(["Acme Bar 20K Mint", "Acme Bar 20K, Mint", "Mint  Acme Bar 20K", "Acme Bar 20K - Mint"])(
    "%s is the plain product, never the China one of the same flavor",
    (raw) => {
      for (const products of [
        [china, plain],
        [china, row("short", "Mint", "Mint", false)],
      ])
        expect(match(raw, products)).toMatchObject({
          matchedProductId: products[1].id,
          confidence: "high",
        });
      expect(match(raw, [{ ...china, isActive: false }, plain]).matchedProductId).toBe("plain");
    },
  );

  it.each([
    ["the plain one off", false, true],
    ["the China one off", true, false],
    ["both active", true, true],
  ])("an extra word on the line, %s: still the plain product", (_case, plainOn, chinaOn) => {
    const pair = [
      { ...china, isActive: chinaOn },
      { ...plain, isActive: plainOn },
    ];
    expect(match("Acme Bar 20K Mint 5ct", pair).matchedProductId).toBe("plain");
  });

  it("two found only by family and flavor: none is picked, both are offered; an archived one doesn't count", () => {
    const old = own("old", "Acme Bar 15K - Mint");
    const inside = own("inside", "Acme Bar 20K China - Mint");
    for (const raw of ["Acme Bar 20K - Mint", "Acme Bar 20K Mint"]) {
      const found = match(raw, [old, inside]);
      expect(found).toMatchObject({ matchedProductId: null, confidence: "low" });
      expect(found.candidates).toHaveLength(2);
      expect(match(raw, [{ ...old, isActive: false }, inside]).matchedProductId).toBe("inside");
    }
  });

  it("an item code decides before a flavor does", () => {
    const pod = product({ id: "globex", name: "Globex Pod - Mint", sku: "GLX-1" });
    const products = [plain, pod];
    const weights = buildTokenWeights(products);
    expect(matchLine("Mint", "GLX-1", products, weights).matchedProductId).toBe("globex");
    expect(matchLine("Mint", null, products, weights).matchedProductId).toBeNull();
    expect(matchLine("Acme Bar 20K - Mint", "GLX-1", [mint, pod], weights).matchedProductId).toBe(
      "globex",
    );
  });

  it("a line with only a flavor finds a short product, and two are no sure match", () => {
    const short = row("short", "Mint", "Mint", false);
    expect(match("Mint", [...list, short]).matchedProductId).toBe("short");
    const pod = product({
      id: "pod",
      name: "Mint",
      variantName: "Mint",
      parentProductId: "fam-2",
      parent: { name: "Acme Pod" },
    });
    expect(match("Mint", [short, pod])).toMatchObject({
      matchedProductId: null,
      confidence: "low",
    });
  });

  it("a product really named so wins over the family-and-flavor reading", () => {
    const real = product({ id: "real", name: "Acme Bar 20K - Mint" });
    expect(match("Acme Bar 20K - Mint", [...list, real]).matchedProductId).toBe("real");
  });
});

describe("matchLine — exact matches", () => {
  it("matches an exact BARE name case-insensitively → high confidence", () => {
    const products = [product({ id: "p1", name: "Flour 25lb" })];
    const weights = buildTokenWeights(products);
    const result = matchLine("FLOUR 25LB", null, products, weights);
    expect(result).toMatchObject({
      matchedProductId: "p1",
      matchedProductName: "Flour 25lb",
      confidence: "high",
    });
  });

  it("matches an exact COMPOSED name (parent + variant) case-insensitively → high confidence", () => {
    const variant = product({
      id: "p2",
      name: "Cinnamon",
      parentProductId: "parent-1",
      parent: { name: "Big Red Chewing Gum" },
    });
    const products = [variant];
    const weights = buildTokenWeights(products);
    const result = matchLine("big red chewing gum - cinnamon", null, products, weights);
    expect(result).toMatchObject({
      matchedProductId: "p2",
      matchedProductName: "Big Red Chewing Gum - Cinnamon",
      confidence: "high",
    });
  });

  it("matches an exact scanned SKU (case-insensitive) → high confidence, even against unrelated raw text", () => {
    const products = [product({ id: "p3", name: "Widget", sku: "ABC-123" })];
    const weights = buildTokenWeights(products);
    const result = matchLine("Totally unrelated description", "abc-123", products, weights);
    expect(result).toMatchObject({
      matchedProductId: "p3",
      matchedProductName: "Widget",
      confidence: "high",
    });
  });

  it("matches an exact barcode against the raw text → high confidence", () => {
    const products = [product({ id: "p4", name: "Widget", barcode: "0123456789012" })];
    const weights = buildTokenWeights(products);
    const result = matchLine("0123456789012", null, products, weights);
    expect(result).toMatchObject({
      matchedProductId: "p4",
      matchedProductName: "Widget",
      confidence: "high",
    });
  });

  it("matches an exact unit code (case-insensitive) against the raw text → high confidence", () => {
    const products = [product({ id: "p5", name: "Widget", unitSku: "UNIT-555" })];
    const weights = buildTokenWeights(products);
    const result = matchLine("unit-555", null, products, weights);
    expect(result).toMatchObject({
      matchedProductId: "p5",
      matchedProductName: "Widget",
      confidence: "high",
    });
  });

  it("matches an exact scanned unit code (case-insensitive) → high confidence, even against unrelated raw text", () => {
    const products = [product({ id: "p6", name: "Widget", unitSku: "UNIT-777" })];
    const weights = buildTokenWeights(products);
    const result = matchLine("Totally unrelated description", "unit-777", products, weights);
    expect(result).toMatchObject({
      matchedProductId: "p6",
      matchedProductName: "Widget",
      confidence: "high",
    });
  });
});

describe("matchLine — the canonical variant trap", () => {
  it("resolves 'Big Red Cinnamon Gum' to the VARIANT (high, ~0.81), ranking the bare standalone 2nd (~0.70)", () => {
    const standalone = product({ id: "p-std", name: "Big Red Chewing Gum" });
    const variant = product({
      id: "p-var",
      name: "Cinnamon",
      parentProductId: "parent-1",
      parent: { name: "Big Red Chewing Gum" },
    });
    const products = [standalone, variant];
    const weights = buildTokenWeights(products);

    const result = matchLine("Big Red Cinnamon Gum", null, products, weights);

    expect(result.matchedProductId).toBe("p-var");
    expect(result.matchedProductName).toBe("Big Red Chewing Gum - Cinnamon");
    expect(result.confidence).toBe("high");
    expect(result.candidates).toHaveLength(2);
    expect(result.candidates?.[0]).toMatchObject({ productId: "p-var", score: 0.81 });
    expect(result.candidates?.[1]).toMatchObject({
      productId: "p-std",
      name: "Big Red Chewing Gum",
      score: 0.7,
    });
  });
});

describe("matchLine — confidence thresholds (fuzzy path)", () => {
  it("score >= 0.8 → auto-assigned, confidence high", () => {
    // Word-order-scrambled full match — not an exact string match, so this
    // exercises the fuzzy path, not the exact-name shortcut.
    const products = [product({ id: "p1", name: "Fresh Orange Juice" })];
    const weights = buildTokenWeights(products);
    const result = matchLine("Juice Orange Fresh", null, products, weights);
    expect(result.matchedProductId).toBe("p1");
    expect(result.confidence).toBe("high");
  });

  it("0.6 <= score < 0.8 → auto-assigned, confidence medium", () => {
    const products = [product({ id: "p1", name: "Fresh Orange Juice" })];
    const weights = buildTokenWeights(products);
    const result = matchLine("Orange Juice", null, products, weights);
    expect(result.matchedProductId).toBe("p1");
    expect(result.confidence).toBe("medium");
    expect(result.candidates?.[0]).toMatchObject({ productId: "p1", score: 0.67 });
  });

  it("0.35 <= score < 0.6 → NOT auto-assigned: null id, confidence low, non-empty candidates", () => {
    const products = [product({ id: "p1", name: "Wheat Bread" })];
    const weights = buildTokenWeights(products);
    const result = matchLine("Wheat Bread Multigrain Extra", null, products, weights);
    expect(result.matchedProductId).toBeNull();
    expect(result.matchedProductName).toBeNull();
    expect(result.confidence).toBe("low");
    expect(result.candidates).toEqual([
      expect.objectContaining({ productId: "p1", name: "Wheat Bread", score: 0.39 }),
    ]);
  });

  it("score < 0.35 → confidence none, null id, but weak candidates still surfaced (score >= 0.25)", () => {
    // "item" must be a COMMON token for a single shared token to score below the
    // 0.35 floor: six "Item …" rows push its document frequency to 6 (weight
    // 1/log2(8) ≈ 0.333), so "Item" vs "Item Alpha" scores ≈0.346 — under 0.35,
    // so NOT matched (confidence "none"), yet still rounds to a 0.35 candidate chip.
    const names = [
      "Item Alpha",
      "Item Bravo",
      "Item Charlie",
      "Item Delta",
      "Item Echo",
      "Item Foxtrot",
    ];
    const products = names.map((name, i) => product({ id: `p${i}`, name }));
    const weights = buildTokenWeights(products);
    const result = matchLine("Item", null, products, weights);
    expect(result.matchedProductId).toBeNull();
    expect(result.confidence).toBe("none");
    expect(result.candidates?.[0]).toMatchObject({ score: 0.35 });
  });

  it("no overlap at all → confidence none, no candidates", () => {
    const products = [product({ id: "p1", name: "Wheat Bread" })];
    const weights = buildTokenWeights(products);
    const result = matchLine("Completely Unrelated Thing", null, products, weights);
    expect(result).toEqual({
      matchedProductId: null,
      matchedProductName: null,
      confidence: "none",
    });
  });

  it("empty raw and no scanned sku → confidence none immediately", () => {
    const products = [product({ id: "p1", name: "Wheat Bread" })];
    const weights = buildTokenWeights(products);
    const result = matchLine("   ", null, products, weights);
    expect(result).toEqual({
      matchedProductId: null,
      matchedProductName: null,
      confidence: "none",
    });
  });
});

describe("matchLine — deterministic tie-breaks", () => {
  it("equal score → higher raw hit count wins", () => {
    // "Zzz" (1 matched token) and "Mmm Nnn" (2 matched tokens) are engineered
    // via document-frequency weights (df=1 vs df=7 tokens) to tie exactly at
    // score 0.5 — hit count must be the tiebreaker. The 6 "junk" fillers only
    // exist to push mmm/nnn's df to 7; their own score (0.25, diluted by 3
    // extra unique tokens each) is deliberately lower so they don't interfere
    // with the score-0.5 tie between the two products under test.
    const names = [
      "Zzz",
      "Mmm Nnn",
      "Mmm Nnn Junk1a Junk1b Junk1c",
      "Mmm Nnn Junk2a Junk2b Junk2c",
      "Mmm Nnn Junk3a Junk3b Junk3c",
      "Mmm Nnn Junk4a Junk4b Junk4c",
      "Mmm Nnn Junk5a Junk5b Junk5c",
      "Mmm Nnn Junk6a Junk6b Junk6c",
    ];
    const products = names.map((name, i) => product({ id: `p${i}`, name }));
    const weights = buildTokenWeights(products);

    const result = matchLine("Zzz Mmm Nnn", null, products, weights);

    expect(result.candidates?.[0]).toMatchObject({ name: "Mmm Nnn", score: 0.5 });
    expect(result.candidates?.[1]).toMatchObject({ name: "Zzz", score: 0.5 });
  });

  it("equal score AND hit count → exact-prefix match wins", () => {
    // Both catalog names share the exact same token set {wheat, bread}, so
    // score and hit count tie identically — only the prefix flag differs.
    const products = [
      product({ id: "p-wb", name: "Wheat Bread" }),
      product({ id: "p-bw", name: "Bread Wheat" }),
    ];
    const weights = buildTokenWeights(products);

    const result = matchLine("Wheat Bread Rye", null, products, weights);

    expect(result.candidates?.[0]).toMatchObject({ productId: "p-wb", score: 0.5 });
    expect(result.candidates?.[1]).toMatchObject({ productId: "p-bw", score: 0.5 });
  });

  it("equal score, hit count AND prefix → falls back to name ascending", () => {
    const products = [
      product({ id: "p-beta", name: "Beta Widget" }),
      product({ id: "p-alpha", name: "Alpha Widget" }),
    ];
    const weights = buildTokenWeights(products);

    const result = matchLine("Widget", null, products, weights);

    expect(result.candidates?.[0]).toMatchObject({ productId: "p-alpha", name: "Alpha Widget" });
    expect(result.candidates?.[1]).toMatchObject({ productId: "p-beta", name: "Beta Widget" });
  });
});

describe("matchLine — candidates list shape", () => {
  it("caps candidates at 5, sorted best-first, with scores rounded to 2dp", () => {
    const names = [
      "Item Alpha",
      "Item Bravo",
      "Item Charlie",
      "Item Delta",
      "Item Echo",
      "Item Foxtrot",
    ];
    const products = names.map((name, i) => product({ id: `p${i}`, name }));
    const weights = buildTokenWeights(products);

    const result = matchLine("Item", null, products, weights);

    expect(result.candidates).toHaveLength(5);
    // Deterministic tie-break (all tie on score/hits/prefix) → name ascending.
    expect(result.candidates?.map((c) => c.name)).toEqual([
      "Item Alpha",
      "Item Bravo",
      "Item Charlie",
      "Item Delta",
      "Item Echo",
    ]);
    for (const c of result.candidates ?? []) {
      expect(c.score).toBe(0.35);
    }
  });
});
