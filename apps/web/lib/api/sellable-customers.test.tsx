import { renderHook } from "@testing-library/react";
import { sellableEmptyText, useSellableCustomers } from "./sellable-customers";

type Params = { search?: string; status?: string; limit?: number };
type Opts = { enabled?: boolean };

// A request is a useCustomers call that is allowed to run (enabled is not false).
const requests: Params[] = [];
let active: unknown;
let inactive: unknown;
jest.mock("./customers", () => ({
  useCustomers: (params: Params, options?: Opts) => {
    if (options?.enabled === false) return { data: undefined };
    requests.push(params);
    return { data: params.status === "INACTIVE" ? inactive : active };
  },
}));

beforeEach(() => {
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
