import { renderHook } from "@testing-library/react";
import { useSellableCustomers } from "./sellable-customers";

/** W-1918: the hook learns of a hidden match (inactive or suspended) through the same list endpoint, one row per status. */
type Params = { search?: string; status?: string; limit?: number };
const requests: Params[] = [];
let inactive: unknown;
let suspended: unknown;
jest.mock("./customers", () => ({
  useCustomers: (params: Params, options?: { enabled?: boolean }) => {
    if (options?.enabled === false) return { data: undefined };
    requests.push(params);
    if (params.status === "INACTIVE") return { data: inactive };
    if (params.status === "SUSPENDED") return { data: suspended };
    return { data: { data: [], meta: { total: 0 } } };
  },
}));
const ACME = { id: "c-acme", businessName: "Acme Foods" };
const empty = { data: [], meta: { total: 0 } };

beforeEach(() => {
  requests.length = 0;
  inactive = empty;
  suspended = empty;
});

describe("useSellableCustomers: held matches", () => {
  it("names the one inactive match", () => {
    inactive = { data: [ACME], meta: { total: 1 } };
    const { result } = renderHook(() =>
      useSellableCustomers({ search: "acme" }, { withSuspended: true }),
    );
    expect(result.current.heldMatches).toEqual({
      count: 1,
      one: { id: "c-acme", businessName: "Acme Foods", status: "INACTIVE" },
      exactName: false,
      text: "1 inactive customer matches. Reactivate it in Customers to use it.",
    });
  });

  it("asks for the suspended match as one more one-row query on the same endpoint", () => {
    suspended = { data: [ACME], meta: { total: 1 } };
    const { result } = renderHook(() =>
      useSellableCustomers({ search: "acme" }, { withSuspended: true }),
    );
    expect(requests).toContainEqual({ search: "acme", status: "SUSPENDED", limit: 1 });
    expect(result.current.heldMatches?.one?.status).toBe("SUSPENDED");
    expect(result.current.heldMatches?.count).toBe(1);
  });

  it("two hidden matches: counted, none named", () => {
    inactive = { data: [ACME], meta: { total: 1 } };
    suspended = { data: [{ id: "c-2", businessName: "Acme Bakery" }], meta: { total: 1 } };
    const { result } = renderHook(() =>
      useSellableCustomers({ search: "acme" }, { withSuspended: true }),
    );
    expect(result.current.heldMatches?.count).toBe(2);
    expect(result.current.heldMatches?.one).toBeNull();
    expect(result.current.heldMatches?.text).toBe(
      "2 customers match, but they are not active. Open Customers to use one.",
    );
  });

  it("no hidden match: null; without the option the suspended query is never asked", () => {
    const { result } = renderHook(() =>
      useSellableCustomers({ search: "acme" }, { withSuspended: true }),
    );
    expect(result.current.heldMatches).toBeNull();
    requests.length = 0;
    suspended = { data: [ACME], meta: { total: 1 } };
    const off = renderHook(() => useSellableCustomers({ search: "acme" }));
    expect(requests.some((r) => r.status === "SUSPENDED")).toBe(false);
    expect(off.result.current.heldMatches).toBeNull();
  });

  it("is pending until the suspended answer is in", () => {
    suspended = undefined;
    const { result } = renderHook(() =>
      useSellableCustomers({ search: "acme" }, { withSuspended: true }),
    );
    expect(result.current.pending).toBe(true);
  });
});
