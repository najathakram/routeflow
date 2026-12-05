import {
  NAV_LAYOUT_CONFIG_KEY as T_KEY,
  NAV_LAYOUT_MAX_PINNED as T_MAX,
  NAV_PRESET_VALUES as T_PRESETS,
  SETTINGS_REGISTRY,
} from "@routeflow/types";
import { BadRequestException } from "@nestjs/common";
import {
  NAV_LAYOUT_CONFIG_KEY,
  NAV_LAYOUT_MAX_PINNED,
  NAV_PRESET_VALUES,
  parseNavLayoutSettings,
  validateNavLayoutInput,
} from "./nav-layout-settings";

/** L-261: the API keeps its own literals; pinned equal to the shared file here, and the key is a registered setting. */
describe("nav layout constants: api literals === packages/types/api/nav-layout.ts", () => {
  it("the key, the pin limit and the presets are equal", () => {
    expect({ NAV_LAYOUT_CONFIG_KEY, NAV_LAYOUT_MAX_PINNED, NAV_PRESET_VALUES }).toEqual({
      NAV_LAYOUT_CONFIG_KEY: T_KEY,
      NAV_LAYOUT_MAX_PINNED: T_MAX,
      NAV_PRESET_VALUES: T_PRESETS,
    });
  });

  it("the key is registered as one systemConfig setting", () => {
    expect(SETTINGS_REGISTRY.filter((r) => r.key === NAV_LAYOUT_CONFIG_KEY)).toEqual([
      expect.objectContaining({ home: "systemConfig", adminOnly: true }),
    ]);
  });
});

/** W-1500 (item 35): the optional `preset` picks the base grouping; a missing preset is classic. */
describe("nav layout preset", () => {
  const base = { pinned: [], order: [], hidden: [] };

  it("the writer accepts each known preset and keeps it", () => {
    for (const preset of ["classic", "sales-purchasing-finance", "invoice-led"]) {
      expect(validateNavLayoutInput({ ...base, preset })).toEqual({ ...base, preset });
    }
  });

  it("the writer still accepts a layout with no preset, and adds none", () => {
    expect(validateNavLayoutInput(base)).toEqual(base);
  });

  it("an unknown preset is a 400", () => {
    for (const preset of ["bogus", "", 1, null]) {
      expect(() => validateNavLayoutInput({ ...base, preset })).toThrow(BadRequestException);
    }
  });

  it("the reader keeps a known preset and drops an unknown one (never throws)", () => {
    const read = (v: unknown) => parseNavLayoutSettings(JSON.stringify({ ...base, preset: v }));
    expect(read("sales-purchasing-finance")).toEqual({
      ...base,
      preset: "sales-purchasing-finance",
    });
    expect(read("bogus")).toEqual(base);
    expect(parseNavLayoutSettings(JSON.stringify(base))).toEqual(base);
  });
});
