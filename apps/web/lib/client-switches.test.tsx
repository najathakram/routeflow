import * as React from "react";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useChangeCustomerOn, useSaleActiveCustomersOnly } from "./client-switches";

/** W-1954 A3/A4: both web readers of the client switches read `modes` from /tenants/me/features: on unless it says "off". */
let modes: Record<string, string> | undefined;
const get = jest.fn();
jest.mock("./api-client", () => ({ apiClient: { get: (...a: unknown[]) => get(...a) } }));

const wrap = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    {children}
  </QueryClientProvider>
);

beforeEach(() => {
  get.mockReset();
  get.mockImplementation(async () => ({ data: { modes } }));
});

describe("client switches (web readers)", () => {
  it("off reads off, per switch", async () => {
    modes = { invoice_change_customer: "off", sale_active_customers_only: "on" };
    const a = renderHook(() => useChangeCustomerOn(), { wrapper: wrap });
    const b = renderHook(() => useSaleActiveCustomersOnly(), { wrapper: wrap });
    await waitFor(() => expect(a.result.current).toBe(false));
    expect(b.result.current).toBe(true);
    modes = { invoice_change_customer: "on", sale_active_customers_only: "off" };
  });

  it("the other switch off reads off", async () => {
    modes = { invoice_change_customer: "on", sale_active_customers_only: "off" };
    const b = renderHook(() => useSaleActiveCustomersOnly(), { wrapper: wrap });
    await waitFor(() => expect(b.result.current).toBe(false));
  });

  it("guard: no answer yet, a missing key, unset and a failed read all read on", async () => {
    modes = {};
    const a = renderHook(() => useChangeCustomerOn(), { wrapper: wrap });
    expect(a.result.current).toBe(true); // before the answer
    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(a.result.current).toBe(true);
    get.mockRejectedValue(new Error("down"));
    const b = renderHook(() => useSaleActiveCustomersOnly(), { wrapper: wrap });
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    expect(b.result.current).toBe(true);
    modes = { invoice_change_customer: "unset" };
    get.mockImplementation(async () => ({ data: { modes } }));
    const c = renderHook(() => useChangeCustomerOn(), { wrapper: wrap });
    await waitFor(() => expect(get).toHaveBeenCalledTimes(3));
    expect(c.result.current).toBe(true);
  });

  it("guard: with no QueryClientProvider (a unit render) it reads on and makes no request", () => {
    const a = renderHook(() => useChangeCustomerOn());
    expect(a.result.current).toBe(true);
    expect(get).not.toHaveBeenCalled();
  });
});
