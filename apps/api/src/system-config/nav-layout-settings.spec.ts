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
  writeNavLayout,
} from "./nav-layout-settings";

// The real lock needs a pg pool; this stand-in just runs the critical section.
jest.mock("../common/db-locks", () => ({
  ...jest.requireActual("../common/db-locks"),
  withAdvisoryLock: jest.fn(async (_o: unknown, fn: () => unknown) => ({
    acquired: true,
    value: await fn(),
  })),
}));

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

/** W-1501 P1: the optional `expected` layout on a save (acme placeholders). */
describe("writeNavLayout: expected", () => {
  const actor = { tenantId: "acme", userId: "u1" };
  const stored = { pinned: ["/invoices"], order: [], hidden: ["/reports"], preset: "classic" };
  const setup = (initial: unknown) => {
    const store = { value: JSON.stringify(initial) as string | null };
    const svc = {
      get: jest.fn(async () => store.value),
      set: jest.fn(async (_k: string, v: string) => void (store.value = v)),
    };
    const auditLog = { create: jest.fn(async () => ({})) };
    const deps = { svc, db: { auditLog, user: {} } } as never;
    return { store, svc, auditLog, deps };
  };

  it("a save whose expected layout no longer matches is refused 409 NAV_LAYOUT_CHANGED and stores nothing", async () => {
    const { store, svc, auditLog, deps } = setup(stored);
    const before = store.value;
    const body = {
      pinned: ["/orders"],
      order: [],
      hidden: [],
      expected: { pinned: [], order: [], hidden: [] },
    };
    await expect(writeNavLayout(deps, body, actor)).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ code: "NAV_LAYOUT_CHANGED" }),
    });
    expect(store.value).toBe(before);
    expect(svc.set).not.toHaveBeenCalled();
    expect(auditLog.create).not.toHaveBeenCalled();
  });

  it("an expected layout without preset equals a stored classic layout, and a save without expected behaves as today", async () => {
    const a = setup(stored);
    const expected = { pinned: ["/invoices"], order: [], hidden: ["/reports"] };
    await expect(
      writeNavLayout(a.deps, { pinned: ["/orders"], order: [], hidden: [], expected }, actor),
    ).resolves.toEqual({ pinned: ["/orders"], order: [], hidden: [] });
    expect(a.auditLog.create).toHaveBeenCalledTimes(1);
    // the expected layout is a check, never stored
    expect(a.store.value).toBe(JSON.stringify({ pinned: ["/orders"], order: [], hidden: [] }));

    const b = setup(stored);
    await expect(
      writeNavLayout(b.deps, { pinned: ["/orders"], order: [], hidden: [] }, actor),
    ).resolves.toEqual({ pinned: ["/orders"], order: [], hidden: [] });
  });

  it("an expected value that is not a layout is a 400 and stores nothing", async () => {
    const { svc, deps } = setup(stored);
    await expect(
      writeNavLayout(deps, { pinned: [], order: [], hidden: [], expected: "x" }, actor),
    ).rejects.toThrow(BadRequestException);
    expect(svc.set).not.toHaveBeenCalled();
  });
});
