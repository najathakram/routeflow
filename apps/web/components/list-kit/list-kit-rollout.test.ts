import {
  LIST_KIT_ROLLOUT_CONFIG_KEY,
  LIST_SCREEN_IDS,
  listKitEntryFor,
  parseListKitRollout,
} from "@routeflow/types";

// W-1374 P-61d: the business's `settings.listKitRollout` map. ONE parser (here); the api returns the raw
// stored string and never parses it.

const allEntries = (raw: string | null | undefined) =>
  LIST_SCREEN_IDS.map((id) => listKitEntryFor(parseListKitRollout(raw), id));

describe("parseListKitRollout / listKitEntryFor", () => {
  it("names the SystemConfig key", () => {
    expect(LIST_KIT_ROLLOUT_CONFIG_KEY).toBe("settings.listKitRollout");
  });

  it.each([null, undefined])("no stored value (%s) reads missing for every screen", (raw) => {
    expect(allEntries(raw)).toEqual(LIST_SCREEN_IDS.map(() => "missing"));
  });

  it.each(["{not json", "", "   ", "[]", '["invoices"]', "5", '"on"', "true", "null"])(
    "bad JSON or a non-object (%p) reads unreadable for every screen",
    (raw) => {
      expect(allEntries(raw)).toEqual(LIST_SCREEN_IDS.map(() => "unreadable"));
    },
  );

  it("reads on and off per screen", () => {
    const parsed = parseListKitRollout(JSON.stringify({ invoices: "on", customers: "off" }));
    expect(listKitEntryFor(parsed, "invoices")).toBe("on");
    expect(listKitEntryFor(parsed, "customers")).toBe("off");
  });

  it("a known screen absent from the object is missing", () => {
    const parsed = parseListKitRollout(JSON.stringify({ invoices: "on" }));
    expect(listKitEntryFor(parsed, "creditNotes")).toBe("missing");
  });

  it.each([["ON"], [true], [1], [""], [null], [["on"]], [{}]])(
    "a known screen with %p reads unreadable",
    (value) => {
      const parsed = parseListKitRollout(JSON.stringify({ invoices: value }));
      expect(listKitEntryFor(parsed, "invoices")).toBe("unreadable");
      expect(listKitEntryFor(parsed, "customers")).toBe("missing");
    },
  );

  it("unknown screen ids are dropped", () => {
    const parsed = parseListKitRollout(JSON.stringify({ nope: "on", invoices: "on" }));
    expect(Object.keys(parsed.entries)).toEqual(["invoices"]);
    expect(listKitEntryFor(parsed, "nope" as never)).toBe("missing");
  });
});
