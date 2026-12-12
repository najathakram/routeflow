import { FEATURE_REGISTRY } from "./feature-registry";
import { toFeatureRegistryRow } from "./feature-registry-row";

/**
 * W-1954 A1d (G12): every registry feature carries one plain "if you turn it off" sentence, and every
 * feature that can show "needs setup" (a config feature that falls back to "unset") names the setting
 * it points to. Read as raw strings so a missing field fails here, not only at compile time.
 */
type Copy = { key: string; ifOff?: unknown; setupSetting?: unknown; unset: boolean };

const rows: Copy[] = FEATURE_REGISTRY.map((f) => ({
  key: f.key,
  ifOff: (f as unknown as Record<string, unknown>).ifOff,
  setupSetting: (f as unknown as Record<string, unknown>).setupSetting,
  unset: f.config?.fallbackMode === "unset",
}));

const JARGON =
  /\b(sku|api|ledger|entitle\w*|tenant|flag|addon|add-on|override|resolver|gate|enum|dto|webhook|rbac|json)\b/i;

describe("feature registry copy (W-1954 A1d)", () => {
  it("covers every registry key with an ifOff sentence", () => {
    expect(rows.length).toBeGreaterThan(0);
    expect(
      rows.filter((r) => typeof r.ifOff !== "string" || !r.ifOff.trim()).map((r) => r.key),
    ).toEqual([]);
  });

  it.each(rows)("$key: ifOff is one plain sentence", ({ ifOff }) => {
    if (typeof ifOff !== "string") return; // reported by the coverage test above
    expect(ifOff.endsWith(".")).toBe(true);
    expect(ifOff.slice(0, -1)).not.toMatch(/[.!?]/); // exactly one sentence
    expect(ifOff.split(/\s+/).length).toBeLessThanOrEqual(25);
    expect(ifOff).not.toMatch(JARGON);
  });

  it("names a setting for every feature that can need setup, and for no other", () => {
    const missing = rows.filter(
      (r) => r.unset && (typeof r.setupSetting !== "string" || !r.setupSetting.trim()),
    );
    const stray = rows.filter((r) => !r.unset && r.setupSetting !== undefined);
    expect(missing.map((r) => r.key)).toEqual([]);
    expect(stray.map((r) => r.key)).toEqual([]);
  });

  it("the registry wire row carries ifOff and setupSetting, so the Setup screen prints them (A2b)", () => {
    for (const f of FEATURE_REGISTRY) {
      const wire = toFeatureRegistryRow(f);
      expect(wire.ifOff).toBe(f.ifOff);
      expect(wire.setupSetting).toBe(f.setupSetting);
    }
  });
});
