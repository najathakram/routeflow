import { legacyImportMode } from "./legacy-import-switch";

/** REG-IF3B PR6 (ruling 8): `LEGACY_IMPORT_MODE` picks how far an import may go; anything unknown is off. */
describe("REG-IF3B PR6 LEGACY_IMPORT_MODE", () => {
  it("reads the four modes; anything else, case included, is off", () => {
    expect(legacyImportMode({})).toBe("off");
    for (const m of ["off", "history", "posting_dry_run", "posting"] as const) {
      expect(legacyImportMode({ LEGACY_IMPORT_MODE: m })).toBe(m);
    }
    expect(legacyImportMode({ LEGACY_IMPORT_MODE: "POSTING" })).toBe("off");
    expect(legacyImportMode({ LEGACY_IMPORT_MODE: "yes" })).toBe("off");
  });
});
