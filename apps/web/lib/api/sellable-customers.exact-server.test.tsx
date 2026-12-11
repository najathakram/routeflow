import { renderHook } from "@testing-library/react";
import { useSellableCustomers } from "./sellable-customers";

/** W-1934: the server's exact-name lookup finds a held name that is past the five rows each probe reads. */
type Params = { search?: string; status?: string; limit?: number; exactName?: string };
const requests: Params[] = [];
const FILLER = Array.from({ length: 5 }, (_, i) => ({ id: `c-${i}`, businessName: `Acme ${i}` }));
const ACME_LTD = { id: "c-ltd", businessName: "Acme Ltd", user: { status: "INACTIVE" } };
jest.mock("./customers", () => ({
  useCustomers: (params: Params, options?: { enabled?: boolean }) => {
    if (options?.enabled === false) return { data: undefined };
    requests.push(params);
    if (params.exactName !== undefined) {
      const hit = params.exactName.trim().toLowerCase() === "acme ltd";
      return { data: { data: hit ? [ACME_LTD] : [], meta: { total: hit ? 1 : 0 } } };
    }
    if (params.status === "INACTIVE") return { data: { data: FILLER, meta: { total: 6 } } }; // row 6 (Acme Ltd) is not returned
    if (params.status === "SUSPENDED") return { data: { data: [], meta: { total: 0 } } };
    return { data: { data: [], meta: { total: 0 } } };
  },
}));

const held = (search: string) =>
  renderHook(() => useSellableCustomers({ search }, { withSuspended: true })).result.current
    .heldMatches;

beforeEach(() => {
  requests.length = 0;
});

describe("held probe: the server answers the exact name (W-1934)", () => {
  it("an exact held name past row five is exact, and its row is shown", () => {
    const h = held("Acme Ltd");
    expect(h?.exactName).toBe(true);
    expect(h?.exactRow?.businessName).toBe("Acme Ltd");
    expect(h?.exactRow?.status).toBe("INACTIVE");
    expect(requests).toContainEqual({ exactName: "Acme Ltd", limit: 5 });
  });

  it("the Open Customers search is trimmed", () => {
    expect(held(" acme ltd ")?.search).toBe("acme ltd");
  });

  it("a partial name is not exact", () => {
    expect(held("Acme L")?.exactName).toBe(false);
  });
});
