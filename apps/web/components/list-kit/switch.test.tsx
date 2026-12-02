import * as React from "react";
import { renderHook } from "@testing-library/react";
import { resolveListKitView, useListKitEnabled } from "./switch";

// SA-1300 K6: the three-state switch table in section (b). The per-business map arrives with P-61d;
// until then the hook reads the business entry as "missing" and every registry row is "off" (K7).

describe("resolveListKitView (K6, every row of SA-1300 (b))", () => {
  it.each([
    ["off", "on", false, "legacy"],
    ["off", "off", false, "legacy"],
    ["off", "missing", false, "legacy"],
    ["off", "unreadable", false, "legacy"],
    ["off", "missing", true, "legacy"],
    ["preview", "on", false, "kit"],
    ["preview", "missing", false, "legacy"],
    ["preview", "off", false, "legacy"],
    ["preview", "unreadable", false, "legacy"],
    ["on", "off", false, "legacy"],
    ["on", "unreadable", false, "legacy"],
    ["on", "missing", false, "kit"],
    ["on", "on", false, "kit"],
    ["preview", "on", true, "loading"],
    ["on", "missing", true, "loading"],
  ] as const)("registry %s, business %s, loading %s -> %s", (registry, entry, loading, view) => {
    expect(resolveListKitView(registry, entry, loading)).toBe(view);
  });

  it("an unknown registry value is legacy", () => {
    expect(resolveListKitView(undefined, "on", false)).toBe("legacy");
    expect(resolveListKitView("bogus" as never, "on", false)).toBe("legacy");
  });
});

describe("useListKitEnabled", () => {
  it("shows the legacy list for every registered screen while the registry is off", () => {
    for (const id of ["creditNotes", "invoices", "customers"]) {
      const { result } = renderHook(() => useListKitEnabled(id));
      expect(result.current).toEqual({ enabled: false, loading: false });
    }
  });

  it("an unknown screen id shows the legacy list", () => {
    const { result } = renderHook(() => useListKitEnabled("nope"));
    expect(result.current).toEqual({ enabled: false, loading: false });
  });
});
