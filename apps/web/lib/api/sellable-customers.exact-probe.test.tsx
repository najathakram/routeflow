import { renderHook } from "@testing-library/react";
import { useSellableCustomers } from "./sellable-customers";

/** W-1932: the held probes read five rows each, so an exact business name is found even when it is not the first row. */
type Params = { search?: string; status?: string; limit?: number };
const requests: Params[] = [];
let inactiveRows: { id: string; businessName: string }[] = [];
let suspendedRows: { id: string; businessName: string }[] = [];
jest.mock("./customers", () => ({
  useCustomers: (params: Params, options?: { enabled?: boolean }) => {
    if (options?.enabled === false) return { data: undefined };
    requests.push(params);
    if (params.status === "INACTIVE")
      return { data: { data: inactiveRows, meta: { total: inactiveRows.length } } };
    if (params.status === "SUSPENDED")
      return { data: { data: suspendedRows, meta: { total: suspendedRows.length } } };
    return { data: { data: [], meta: { total: 0 } } };
  },
}));

const ACME = { id: "c-acme", businessName: "Acme" };
const ACME_LTD = { id: "c-ltd", businessName: "Acme Ltd" };

beforeEach(() => {
  requests.length = 0;
  inactiveRows = [];
  suspendedRows = [];
});

const held = (search: string) =>
  renderHook(() => useSellableCustomers({ search }, { withSuspended: true })).result.current
    .heldMatches;

describe("held probe: exact name beyond the first row (W-1932)", () => {
  it("reads five rows for each status", () => {
    inactiveRows = [ACME];
    held("Acme");
    expect(requests).toContainEqual({ search: "Acme", status: "INACTIVE", limit: 5 });
    expect(requests).toContainEqual({ search: "Acme", status: "SUSPENDED", limit: 5 });
  });

  it("(a) inactive Acme then Acme Ltd, typed Acme Ltd: exact, so no Add", () => {
    inactiveRows = [ACME, ACME_LTD];
    expect(held("Acme Ltd")?.exactName).toBe(true);
  });

  it("(b) inactive Acme, suspended Acme Ltd, typed ' acme ltd ': exact", () => {
    inactiveRows = [ACME];
    suspendedRows = [ACME_LTD];
    expect(held(" acme ltd ")?.exactName).toBe(true);
  });

  it("(c) the shown held row is the Acme Ltd row, not Acme", () => {
    inactiveRows = [ACME, ACME_LTD];
    const h = held("Acme Ltd");
    expect((h?.one ?? h?.exactRow)?.businessName).toBe("Acme Ltd");
    expect((h?.one ?? h?.exactRow)?.status).toBe("INACTIVE");
    expect(h?.count).toBe(2);
  });

  it("(d) typed Acme L: not exact, Add stays offered, no row is named", () => {
    inactiveRows = [ACME, ACME_LTD];
    suspendedRows = [];
    const h = held("Acme L");
    expect(h?.exactName).toBe(false);
    expect(h?.one ?? h?.exactRow ?? null).toBeNull();
  });

  it("typed Acme, server rows [Acme Ltd (newer, first), Acme]: exact, and the shown row is Acme", () => {
    inactiveRows = [ACME_LTD, ACME];
    const h = held("Acme");
    expect(h?.exactName).toBe(true);
    expect((h?.one ?? h?.exactRow)?.businessName).toBe("Acme");
    expect(h?.exactRow?.id).toBe("c-acme");
  });
});
