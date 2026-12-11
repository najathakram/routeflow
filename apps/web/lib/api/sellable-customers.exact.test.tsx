import { renderHook } from "@testing-library/react";
import { useSellableCustomers } from "./sellable-customers";

/** W-1918 round 2: the exact-name rule (S3) and the debounced probe (S2). */
type Params = { search?: string; status?: string; limit?: number };
const requests: Params[] = [];
let inactive: unknown;
jest.mock("./customers", () => ({
  useCustomers: (params: Params, options?: { enabled?: boolean }) => {
    if (options?.enabled === false) return { data: undefined };
    requests.push(params);
    if (params.status === "INACTIVE") return { data: inactive };
    if (params.status === "SUSPENDED")
      return { data: { data: suspendedRows, meta: { total: suspendedRows.length } } };
    return { data: { data: [], meta: { total: 0 } } };
  },
}));
let suspendedRows: unknown[] = [];
const ACME = {
  id: "c-acme",
  businessName: "Acme Foods",
  contactName: "Jane",
  email: "jane@acme.test",
};

beforeEach(() => {
  requests.length = 0;
  inactive = { data: [ACME], meta: { total: 1 } };
  suspendedRows = [];
});

const held = (search: string) =>
  renderHook(() => useSellableCustomers({ search }, { withSuspended: true })).result.current
    .heldMatches;

describe("heldMatches.exactName", () => {
  it("is true when the typed term is the business name, trimmed and case-folded", () => {
    expect(held("  acme FOODS ")?.exactName).toBe(true);
  });
  it("is false for part of the name, the contact or the email: the held row shows, Add stays", () => {
    for (const term of ["acme", "jane", "jane@acme.test"]) {
      const h = held(term);
      expect(h?.one?.businessName).toBe("Acme Foods");
      expect(h?.exactName).toBe(false);
    }
  });
});

describe("exactName across both held lists", () => {
  it('"Acme" inactive plus "Acme Bakery" suspended, typed "Acme": exact, so no Add', () => {
    inactive = { data: [{ id: "c1", businessName: "Acme" }], meta: { total: 1 } };
    const { result } = renderHook(() =>
      useSellableCustomers({ search: "Acme" }, { withSuspended: true }),
    );
    expect(result.current.heldMatches?.count).toBe(1);
    suspendedRows = [{ id: "c2", businessName: "Acme Bakery" }];
    const both = renderHook(() => useSellableCustomers({ search: "Acme" }, { withSuspended: true }))
      .result.current.heldMatches;
    expect(both?.count).toBe(2);
    expect(both?.one).toBeNull();
    expect(both?.exactName).toBe(true);
  });
});
