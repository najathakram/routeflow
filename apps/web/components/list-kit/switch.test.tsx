import * as React from "react";
import { renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { LIST_SCREEN_IDS } from "@routeflow/types";
import { resolveListKitView, useListKitEnabled } from "./switch";

const get = jest.fn();
jest.mock("@/lib/api-client", () => ({ apiClient: { get: (...a: unknown[]) => get(...a) } }));

function wrapper({ children }: { children: React.ReactNode }) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}
beforeEach(() => get.mockReset());

// SA-1300 K6: the three-state switch table in section (b). The per-business map is read from
// GET /settings (switch.map.test.tsx); here the real registry is pinned: every row is "off" (K7).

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
    for (const id of LIST_SCREEN_IDS) {
      const { result } = renderHook(() => useListKitEnabled(id), { wrapper });
      expect(result.current).toEqual({ enabled: false, loading: false });
    }
    // an "off" registry row never asks for the map (no extra request)
    expect(get).not.toHaveBeenCalled();
  });

  it("an unknown screen id shows the legacy list", () => {
    const { result } = renderHook(() => useListKitEnabled("nope"), { wrapper });
    expect(result.current).toEqual({ enabled: false, loading: false });
  });
});
