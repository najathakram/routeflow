import {
  LIST_PREF_MAX_BYTES,
  LIST_PREF_MAX_HIDDEN,
  LIST_PREF_MAX_ID_LENGTH,
  LIST_SCREEN_IDS,
  LIST_SCREENS,
  checkListPrefWrite,
  isListScreenId,
  listPrefKey,
  readListPrefHidden,
} from "@routeflow/types";

// SA-1300 K7 (registry pin) and K8 (stored shape: writer strict, reader tolerant).

describe("LIST_SCREENS registry (K7)", () => {
  it("has exactly one row per screen id", () => {
    expect(Object.keys(LIST_SCREENS).sort()).toEqual([...LIST_SCREEN_IDS].sort());
  });

  it("keeps every row off with allRows false until the off path and its pins exist", () => {
    // A row that leaves "off" must ship in its own flip PR that adds an off-path test row and a
    // sort-key pin for that screen (SA-1300 (b) and K7). Until then this pin stays red on a flip.
    for (const id of LIST_SCREEN_IDS) {
      expect(LIST_SCREENS[id]).toEqual({ kit: "off", allRows: false });
    }
  });

  it("knows its own ids and nothing else", () => {
    expect(isListScreenId("creditNotes")).toBe(true);
    expect(isListScreenId("nope")).toBe(false);
    expect(isListScreenId("toString")).toBe(false);
    expect(isListScreenId(undefined)).toBe(false);
    expect(listPrefKey("invoices")).toBe("list.invoices");
  });
});

describe("checkListPrefWrite (K8 writer)", () => {
  const ok = { v: 1, hidden: [], views: [] };

  it("accepts the empty v1 shape and a short hidden list", () => {
    expect(checkListPrefWrite("creditNotes", ok)).toBeNull();
    expect(checkListPrefWrite("creditNotes", { ...ok, hidden: ["source", "status"] })).toBeNull();
  });

  it.each([
    ["an unknown screen id", "nope", ok, "unknown-screen"],
    ["a non-object", "creditNotes", "x", "not-object"],
    ["an array", "creditNotes", [], "not-object"],
    ["a wrong v", "creditNotes", { ...ok, v: 2 }, "bad-version"],
    ["an unknown field", "creditNotes", { ...ok, extra: true }, "unknown-field"],
    ["a missing hidden", "creditNotes", { v: 1, views: [] }, "bad-hidden"],
    [
      "41 ids",
      "creditNotes",
      { ...ok, hidden: Array.from({ length: LIST_PREF_MAX_HIDDEN + 1 }, (_, i) => `c${i}`) },
      "bad-hidden",
    ],
    [
      "a 65-character id",
      "creditNotes",
      { ...ok, hidden: ["x".repeat(LIST_PREF_MAX_ID_LENGTH + 1)] },
      "bad-hidden",
    ],
    ["an empty id", "creditNotes", { ...ok, hidden: [""] }, "bad-hidden"],
    ["a non-string id", "creditNotes", { ...ok, hidden: [3] }, "bad-hidden"],
    ["a non-empty views", "creditNotes", { ...ok, views: [{ id: "a" }] }, "bad-views"],
    ["a missing views", "creditNotes", { v: 1, hidden: [] }, "bad-views"],
  ])("refuses %s", (_label, screen, value, code) => {
    expect(checkListPrefWrite(screen, value)).toBe(code);
  });

  it("refuses a value over the byte cap, counted in UTF-8 bytes", () => {
    // Ids are capped at 64 characters, so only escaped characters can pass the byte cap:
    // JSON writes U+0001 as six bytes, so 40 ids of 64 of them is over 15,000 bytes.
    const bigIds = Array.from({ length: LIST_PREF_MAX_HIDDEN }, () => "\u0001".repeat(64));
    const big = { v: 1, hidden: bigIds, views: [] };
    expect(Buffer.byteLength(JSON.stringify(big), "utf8")).toBeGreaterThan(LIST_PREF_MAX_BYTES);
    expect(checkListPrefWrite("creditNotes", big)).toBe("too-large");
  });
});

describe("readListPrefHidden (K8 reader)", () => {
  const cols = [
    { id: "number", hideable: false },
    { id: "customer", hideable: true },
    { id: "source", hideable: true },
    { id: "status", hideable: true },
  ];

  it("reads a good value, from an object or a JSON string", () => {
    expect(readListPrefHidden({ v: 1, hidden: ["source"], views: [] }, cols)).toEqual(["source"]);
    expect(readListPrefHidden('{"v":1,"hidden":["status"],"views":[]}', cols)).toEqual(["status"]);
  });

  it.each([
    ["bad JSON", "{not json"],
    ["null", null],
    ["a wrong version", { v: 2, hidden: ["source"], views: [] }],
    ["a hidden that is not a list", { v: 1, hidden: "source", views: [] }],
    ["an oversize string", JSON.stringify({ v: 1, hidden: ["source"], pad: "x".repeat(9000) })],
  ])("gives the default columns for %s, without throwing", (_label, raw) => {
    expect(readListPrefHidden(raw, cols)).toEqual([]);
  });

  it("drops an unknown or removed id and keeps the rest", () => {
    expect(readListPrefHidden({ v: 1, hidden: ["gone", "source"], views: [] }, cols)).toEqual([
      "source",
    ]);
  });

  it("never hides a column marked not hideable", () => {
    expect(readListPrefHidden({ v: 1, hidden: ["number", "status"], views: [] }, cols)).toEqual([
      "status",
    ]);
  });

  it("shows a column added later, because the value lists hidden ids only", () => {
    const later = [...cols, { id: "createdBy", hideable: true }];
    expect(readListPrefHidden({ v: 1, hidden: ["source"], views: [] }, later)).toEqual(["source"]);
  });

  it("drops duplicates and non-string ids", () => {
    expect(
      readListPrefHidden({ v: 1, hidden: ["source", "source", 4, null], views: [] }, cols),
    ).toEqual(["source"]);
  });
});
