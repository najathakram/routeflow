import { renderHook } from "@testing-library/react";
import { sellableEmptyText, useSellableCustomers } from "./sellable-customers";

type Params = { search?: string; status?: string; limit?: number };
type Opts = { enabled?: boolean };

// A request is a useCustomers call that is allowed to run (enabled is not false).
const requests: Params[] = [];
let active: unknown;
let inactive: unknown;
// W-1954 A4: the "New sales show active customers only" switch (on until the features answer says off).
let saleActiveOnly = true;
jest.mock("../client-switches", () => ({ useSaleActiveCustomersOnly: () => saleActiveOnly }));
jest.mock("./customers", () => ({
  useCustomers: (params: Params, options?: Opts) => {
    if (options?.enabled === false) return { data: undefined };
    requests.push(params);
    return { data: params.status === "INACTIVE" ? inactive : active };
  },
}));

beforeEach(() => {
  saleActiveOnly = true;
  requests.length = 0;
  active = { data: [{ id: "c1" }], meta: { total: 1 } };
  inactive = { data: [], meta: { total: 1 } };
});

describe("useSellableCustomers", () => {
  it("asks the server for active customers only", () => {
    renderHook(() => useSellableCustomers({ search: "acme" }));
    expect(requests).toEqual([{ search: "acme", status: "ACTIVE" }]);
  });

  it("counts inactive matches when no active customer matches", () => {
    active = { data: [], meta: { total: 0 } };
    const { result } = renderHook(() => useSellableCustomers({ search: "acme" }));
    expect(requests).toContainEqual({ search: "acme", status: "INACTIVE", limit: 5 });
    expect(result.current.inactiveMatches).toBe(1);
  });

  it("does not ask for inactive matches when an active customer matches or the search is empty", () => {
    const { result } = renderHook(() => useSellableCustomers({ search: "acme" }));
    expect(requests).toHaveLength(1);
    expect(result.current.inactiveMatches).toBe(0);

    requests.length = 0;
    active = { data: [], meta: { total: 0 } };
    renderHook(() => useSellableCustomers({ search: undefined }));
    expect(requests).toHaveLength(1);
  });
});

describe("useSellableCustomers: pending and scope", () => {
  it("is pending while the inactive count is still loading, so no empty state may show", () => {
    active = { data: [], meta: { total: 0 } };
    inactive = undefined;
    const { result } = renderHook(() => useSellableCustomers({ search: "acme" }));
    expect(result.current.pending).toBe(true);
    expect(result.current.inactiveMatches).toBe(0);
  });

  it("is pending while the active request is loading", () => {
    active = undefined;
    const { result } = renderHook(() => useSellableCustomers({ search: "acme" }));
    expect(result.current.pending).toBe(true);
  });

  it("is not pending once both answered, or when an active customer matches", () => {
    active = { data: [], meta: { total: 0 } };
    expect(renderHook(() => useSellableCustomers({ search: "acme" })).result.current.pending).toBe(
      false,
    );
    active = { data: [{ id: "c1" }], meta: { total: 1 } };
    expect(renderHook(() => useSellableCustomers({ search: "acme" })).result.current.pending).toBe(
      false,
    );
  });

  it('scope "all" sends no status and never asks the inactive count', () => {
    active = { data: [], meta: { total: 0 } };
    const { result } = renderHook(() => useSellableCustomers({ search: "acme" }, { scope: "all" }));
    expect(requests).toEqual([{ search: "acme" }]);
    expect(result.current.inactiveMatches).toBe(0);
    expect(result.current.pending).toBe(false);
  });
});

describe("sellableEmptyText", () => {
  it("says how many inactive customers match", () => {
    expect(sellableEmptyText(0)).toBeNull();
    expect(sellableEmptyText(1)).toBe(
      "1 inactive customer matches. Reactivate it in Customers to use it.",
    );
    expect(sellableEmptyText(3)).toBe(
      "3 inactive customers match. Reactivate one in Customers to use it.",
    );
  });
});

describe("useSellableCustomers: the active-customers-only switch (W-1954 A4)", () => {
  const row = (id: string, status: string) => ({ id, user: { status } });

  it("mode off lists inactive customers at a new sale", () => {
    saleActiveOnly = false;
    active = { data: [row("a", "ACTIVE"), row("i", "INACTIVE")], meta: { total: 2 } };
    const { result } = renderHook(() => useSellableCustomers({ search: "acme" }));
    // no status filter: the one list request carries no ACTIVE, and no inactive probe is made
    expect(requests).toEqual([{ search: "acme" }]);
    expect(result.current.data?.data.map((c: { id: string }) => c.id)).toEqual(["a", "i"]);
    expect(result.current.inactiveMatches).toBe(0);
  });

  it("mode off still never lists a SUSPENDED customer", () => {
    saleActiveOnly = false;
    active = {
      data: [row("a", "ACTIVE"), row("s", "SUSPENDED"), row("i", "INACTIVE")],
      meta: { total: 3 },
    };
    const { result } = renderHook(() => useSellableCustomers({ search: "acme" }));
    expect(result.current.data?.data.map((c: { id: string }) => c.id)).toEqual(["a", "i"]);
  });

  it("mode off with no match asks no inactive probe (nothing is hidden), so the empty state is the plain one", () => {
    saleActiveOnly = false;
    active = { data: [], meta: { total: 0 } };
    const { result } = renderHook(() => useSellableCustomers({ search: "acme" }));
    expect(requests).toEqual([{ search: "acme" }]);
    expect(result.current.inactiveMatches).toBe(0);
    expect(result.current.heldMatches).toBeNull();
    expect(result.current.pending).toBe(false);
  });

  it("scope active ignores the switch: the change-customer dialog may only bill an active customer", () => {
    saleActiveOnly = false;
    renderHook(() => useSellableCustomers({ search: "acme" }, { scope: "active" }));
    expect(requests).toEqual([{ search: "acme", status: "ACTIVE" }]);
  });

  it("guard: mode on asks ACTIVE only, as today", () => {
    renderHook(() => useSellableCustomers({ search: "acme" }));
    expect(requests).toEqual([{ search: "acme", status: "ACTIVE" }]);
  });

  it("hidden count: with the option, an active list also reports how many inactive customers match and are hidden", () => {
    inactive = { data: [{ id: "i1" }], meta: { total: 2 } };
    const { result } = renderHook(() =>
      useSellableCustomers({ search: "acme" }, { withHiddenCount: true }),
    );
    expect(requests).toContainEqual({ search: "acme", status: "INACTIVE", limit: 1 });
    expect(result.current.hiddenCount).toBe(2);
  });

  it("hidden count: not asked without the option, with no search, or when the switch is off", () => {
    const none = (r: ReturnType<typeof renderHook>) =>
      expect((r.result.current as any).hiddenCount).toBe(0);
    none(renderHook(() => useSellableCustomers({ search: "acme" })));
    none(renderHook(() => useSellableCustomers({}, { withHiddenCount: true })));
    expect(requests.filter((r) => r.status === "INACTIVE")).toEqual([]);
    saleActiveOnly = false;
    none(renderHook(() => useSellableCustomers({ search: "acme" }, { withHiddenCount: true })));
    expect(requests.filter((r) => r.status === "INACTIVE")).toEqual([]);
  });
});
