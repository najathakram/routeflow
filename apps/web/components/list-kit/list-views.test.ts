import {
  LIST_VIEW_MAX,
  LIST_VIEW_NAME_MAX,
  checkListPrefWrite,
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

describe("checkListPrefWrite with views", () => {
  it("accepts 0 to 20 valid views", () => {
    expect(checkListPrefWrite("creditNotes", pref([]))).toBeNull();
    expect(checkListPrefWrite("creditNotes", pref([view("A")]))).toBeNull();
    const twenty = Array.from({ length: LIST_VIEW_MAX }, (_, i) =>
      view(`v${i}`, { hidden: [], params: {} }),
    );
    expect(checkListPrefWrite("creditNotes", pref(twenty))).toBeNull();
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
