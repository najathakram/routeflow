import * as React from "react";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useListKitEnabled } from "./switch";

// W-1374 P-61d: the hook reads the business map from the shared ["settings"] query. The real
// registry is all "off", so this file stubs two rows: invoices "on", customers "preview".
jest.mock("@routeflow/types", () => {
  const actual = jest.requireActual("@routeflow/types");
  return {
    ...actual,
    LIST_SCREENS: {
      ...actual.LIST_SCREENS,
      invoices: { kit: "on", allRows: false },
      customers: { kit: "preview", allRows: false },
    },
  };
});

const get = jest.fn();
jest.mock("@/lib/api-client", () => ({ apiClient: { get: (...a: unknown[]) => get(...a) } }));

function setup(screenId: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  return { qc, ...renderHook(() => useListKitEnabled(screenId), { wrapper }) };
}

const settings = (listKitRollout: string | null | undefined) =>
  get.mockResolvedValue({ data: { listKitRollout } });

beforeEach(() => get.mockReset());

describe("useListKitEnabled with the business map", () => {
  it("holds loading while GET /settings is in flight", async () => {
    get.mockReturnValue(new Promise(() => {}));
    const { result } = setup("invoices");
    expect(result.current).toEqual({ enabled: false, loading: true });
  });

  it("registry on, entry on: kit", async () => {
    settings(JSON.stringify({ invoices: "on" }));
    const { result } = setup("invoices");
    await waitFor(() => expect(result.current).toEqual({ enabled: true, loading: false }));
  });

  it("registry on, entry off: legacy", async () => {
    settings(JSON.stringify({ invoices: "off" }));
    const { result } = setup("invoices");
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.enabled).toBe(false);
  });

  it("registry on, entry missing (no stored value): kit", async () => {
    settings(null);
    const { result } = setup("invoices");
    await waitFor(() => expect(result.current).toEqual({ enabled: true, loading: false }));
  });

  it("registry on, entry unreadable: legacy", async () => {
    settings("{broken");
    const { result } = setup("invoices");
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.enabled).toBe(false);
  });

  it("registry preview needs the entry on", async () => {
    settings(JSON.stringify({ customers: "on" }));
    const on = setup("customers");
    await waitFor(() => expect(on.result.current).toEqual({ enabled: true, loading: false }));
    settings(JSON.stringify({}));
    const missing = setup("customers");
    await waitFor(() => expect(missing.result.current.loading).toBe(false));
    expect(missing.result.current.enabled).toBe(false);
  });

  it("a failed GET /settings reads unreadable: legacy, never loading forever", async () => {
    get.mockRejectedValue(new Error("boom"));
    const { result } = setup("invoices");
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.enabled).toBe(false);
  });

  it("an off registry row stays legacy even when the map says on", async () => {
    settings(JSON.stringify({ creditNotes: "on" }));
    const { result } = setup("creditNotes");
    expect(result.current).toEqual({ enabled: false, loading: false });
  });

  it("reuses the shared settings query (one request for two screens)", async () => {
    settings(JSON.stringify({ invoices: "on", customers: "on" }));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const a = renderHook(() => useListKitEnabled("invoices"), { wrapper });
    const b = renderHook(() => useListKitEnabled("customers"), { wrapper });
    await waitFor(() => expect(a.result.current.enabled && b.result.current.enabled).toBe(true));
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith("/settings");
    expect(qc.getQueryData(["settings"])).toEqual({
      listKitRollout: JSON.stringify({ invoices: "on", customers: "on" }),
    });
  });
});
