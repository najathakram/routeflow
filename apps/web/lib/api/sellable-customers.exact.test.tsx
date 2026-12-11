import { act, renderHook } from "@testing-library/react";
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
    return { data: { data: [], meta: { total: 0 } } };
  },
}));
const ACME = {
  id: "c-acme",
  businessName: "Acme Foods",
  contactName: "Jane",
  email: "jane@acme.test",
};

beforeEach(() => {
  requests.length = 0;
  inactive = { data: [ACME], meta: { total: 1 } };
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

describe("debounceProbe", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("asks the hidden-match probes only after the term has settled", () => {
    const { rerender } = renderHook(
      ({ q }) => useSellableCustomers({ search: q }, { withSuspended: true, debounceProbe: true }),
      { initialProps: { q: "" } },
    );
    rerender({ q: "a" });
    rerender({ q: "ac" });
    rerender({ q: "acm" });
    expect(requests.some((r) => r.status === "INACTIVE")).toBe(false);
    act(() => {
      jest.advanceTimersByTime(300);
    });
    const probes = requests.filter((r) => r.status === "INACTIVE");
    expect(probes.length).toBeGreaterThan(0);
    expect(probes.every((r) => r.search === "acm")).toBe(true);
  });
});
