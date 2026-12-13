import {
  LIST_VIEW_MAX,
  LIST_PREF_MAX_BYTES,
  LIST_VIEW_MAX_PARAMS,
  LIST_VIEW_MAX_VALUE,
  LIST_VIEW_NAME_MAX,
  checkListPrefWrite,
  listPrefFits,
  readListPrefViews,
  type ListView,
} from "@routeflow/types";

// W-1993 c1: saved views in the stored shape. The writer refuses a bad shape; the reader drops what
// the screen no longer knows and never throws.

const view = (name: string, over: Partial<ListView> = {}): ListView => ({
  id: `id-${name}`,
  name,
  hidden: ["customer"],
  sort: { key: "amount", dir: "desc" },
  search: "acme",
  params: { status: "OPEN" },
  ...over,
});
const pref = (views: unknown[]) => ({ v: 1, hidden: [], views });
const manyParams = (n: number) =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${i}`, "x"]));

describe("checkListPrefWrite with views", () => {
  it("accepts 0 to 20 valid views", () => {
    expect(checkListPrefWrite("creditNotes", pref([]))).toBeNull();
    expect(checkListPrefWrite("creditNotes", pref([view("A")]))).toBeNull();
    const twenty = Array.from({ length: LIST_VIEW_MAX }, (_, i) =>
      view(`v${i}`, { hidden: [], params: {} }),
    );
    expect(checkListPrefWrite("creditNotes", pref(twenty))).toBeNull();
  });

  it("accepts the edges: 12 params, a 200-character search and value, a plain-character key", () => {
    const edge = view("A", {
      params: {
        ...manyParams(LIST_VIEW_MAX_PARAMS - 1),
        "a.b_c-1": "v".repeat(LIST_VIEW_MAX_VALUE),
      },
      search: "s".repeat(LIST_VIEW_MAX_VALUE),
    });
    expect(checkListPrefWrite("creditNotes", pref([edge]))).toBeNull();
  });

  it.each([
    [
      "21 views",
      Array.from({ length: LIST_VIEW_MAX + 1 }, (_, i) => view(`v${i}`, { hidden: [] })),
    ],
    ["an empty name", [view("")]],
    ["a blank name", [view("   ")]],
    ["a 41-character name", [view("x".repeat(LIST_VIEW_NAME_MAX + 1))]],
    ["an untrimmed name", [view(" A")]],
    ["a case-insensitive duplicate", [view("Mine"), view("mINE", { id: "other" })]],
    ["the reserved name", [view("default")]],
    ["the reserved name in capitals", [view("DEFAULT")]],
    ["a bad sort direction", [view("A", { sort: { key: "amount", dir: "up" as "asc" } })]],
    ["a non-string param", [view("A", { params: { status: 3 as unknown as string } })]],
    ["an extra field", [{ ...view("A"), extra: 1 }]],
    ["an extra key inside sort", [view("A", { sort: { key: "a", dir: "asc", x: 1 } as never })]],
    ["a repeated id", [view("A"), view("B", { id: view("A").id })]],
    ["13 params", [view("A", { params: manyParams(LIST_VIEW_MAX_PARAMS + 1) })]],
    ["a 201-character search", [view("A", { search: "s".repeat(LIST_VIEW_MAX_VALUE + 1) })]],
    [
      "a 201-character param value",
      [view("A", { params: { a: "v".repeat(LIST_VIEW_MAX_VALUE + 1) } })],
    ],
    ["a param key with a space", [view("A", { params: { "a b": "x" } })]],
    ["a param key with a slash", [view("A", { params: { "a/b": "x" } })]],
    ["a non-object view", ["A"]],
  ])("refuses %s", (_label, views) => {
    expect(checkListPrefWrite("creditNotes", pref(views))).toBe("bad-views");
  });
});

describe("readListPrefViews (reader drops, never throws)", () => {
  const scope = {
    columns: [
      { id: "number", hideable: false },
      { id: "customer", hideable: true },
    ],
    sortKeys: ["amount", "createdAt"],
    paramKeys: ["status"],
    defaultSort: { key: "createdAt", dir: "desc" as const },
  };

  it("keeps a clean view as it is", () => {
    expect(readListPrefViews(pref([view("A")]), scope)).toEqual([view("A")]);
    expect(readListPrefViews(JSON.stringify(pref([view("A")])), scope)).toEqual([view("A")]);
  });

  it("drops an unknown column, sort key and param and keeps the rest", () => {
    const stored = view("A", {
      hidden: ["gone", "customer", "number"],
      sort: { key: "removedKey", dir: "asc" },
      params: { status: "OPEN", oldFilter: "x" },
    });
    expect(readListPrefViews(pref([stored]), scope)).toEqual([
      view("A", {
        hidden: ["customer"],
        sort: { key: "createdAt", dir: "desc" },
        params: { status: "OPEN" },
      }),
    ]);
  });

  it("gives nothing for old values and junk, and skips a broken or reserved view", () => {
    expect(readListPrefViews({ v: 1, hidden: [], views: [] }, scope)).toEqual([]);
    expect(readListPrefViews("not json", scope)).toEqual([]);
    expect(readListPrefViews({ v: 1, hidden: [], views: "x" }, scope)).toEqual([]);
    expect(readListPrefViews(undefined, scope)).toEqual([]);
    const mixed = pref([null, 4, { name: 3 }, view("Default"), view("B"), view("b", { id: "z" })]);
    expect(readListPrefViews(mixed, scope).map((v) => v.name)).toEqual(["B"]);
  });
});

describe("readListPrefViews rules", () => {
  const scope = {
    columns: [{ id: "customer", hideable: true }],
    sortKeys: ["amount"],
    paramKeys: Array.from({ length: 14 }, (_, i) => `p${i}`).concat(["a b"]),
    defaultSort: { key: "amount", dir: "desc" as const },
  };

  it("trims a name", () => {
    expect(readListPrefViews(pref([view("  A  ")]), scope).map((v) => v.name)).toEqual(["A"]);
  });

  it("drops a view that repeats an id", () => {
    const twin = view("B", { id: view("A").id });
    expect(readListPrefViews(pref([view("A"), twin]), scope).map((v) => v.name)).toEqual(["A"]);
  });

  it("cuts a search to 200 characters", () => {
    const long = view("A", { search: "s".repeat(LIST_VIEW_MAX_VALUE + 50) });
    expect(readListPrefViews(pref([long]), scope)[0].search).toHaveLength(LIST_VIEW_MAX_VALUE);
  });

  it("caps params so what it returns always passes the writer", () => {
    const wide = view("A", { params: manyParams(14) });
    const out = readListPrefViews(pref([wide]), scope);
    expect(Object.keys(out[0].params)).toHaveLength(LIST_VIEW_MAX_PARAMS);
    expect(checkListPrefWrite("creditNotes", { v: 1, hidden: [], views: out })).toBeNull();
  });

  it("drops a param key with other than plain characters", () => {
    const odd = view("A", { params: { "a b": "x", p1: "y" } });
    expect(readListPrefViews(pref([odd]), scope)[0].params).toEqual({ p1: "y" });
  });
});

describe("listPrefFits", () => {
  const base = JSON.stringify({ v: 1, hidden: [""], views: [] }).length;
  const sized = (bytes: number) => ({
    v: 1 as const,
    hidden: ["x".repeat(bytes - base)],
    views: [],
  });

  it("is true at exactly the byte cap and false one byte over, like the writer's too-large", () => {
    expect(listPrefFits(sized(LIST_PREF_MAX_BYTES))).toBe(true);
    expect(listPrefFits(sized(LIST_PREF_MAX_BYTES + 1))).toBe(false);
    expect(checkListPrefWrite("creditNotes", sized(LIST_PREF_MAX_BYTES + 1))).toBe("too-large");
    expect(checkListPrefWrite("creditNotes", sized(LIST_PREF_MAX_BYTES))).not.toBe("too-large");
  });
});
