import { renderHook } from "@testing-library/react";
import { useSellableCustomers } from "./sellable-customers";

/**
 * W-1934: the server's exact-name lookup finds a held name past the five rows each probe reads. The mock below honours
 * `search` (contains, as typed: a trailing space does not match), `exactName` (trim, case-fold), `status` and `limit`.
 */
type Params = { search?: string; status?: string; limit?: number; exactName?: string };
type Row = { id: string; businessName: string; user: { status: string } };
const row = (id: string, businessName: string, status: string): Row => ({
  id,
  businessName,
  user: { status },
});
let db: Row[] = [];
let exactUnanswered = false;
const requests: Params[] = [];
jest.mock("./customers", () => ({
  useCustomers: (params: Params, options?: { enabled?: boolean }) => {
    if (options?.enabled === false) return { data: undefined };
    requests.push(params);
    if (params.exactName !== undefined && exactUnanswered) return { data: undefined };
    const rows = db
      .filter((r) => !params.status || r.user.status === params.status)
      .filter((r) =>
        params.search !== undefined
          ? r.businessName.toLowerCase().includes(params.search.toLowerCase())
          : true,
      )
      .filter((r) =>
        params.exactName !== undefined
          ? r.businessName.toLowerCase() === params.exactName.trim().toLowerCase()
          : true,
      );
    return { data: { data: rows.slice(0, params.limit ?? 20), meta: { total: rows.length } } };
  },
}));

const FILLER = Array.from({ length: 5 }, (_, i) => row(`c-${i}`, `Acme ${i}`, "INACTIVE"));
const ACME_LTD = row("c-ltd", "Acme Ltd", "INACTIVE");

const hook = (search: string) =>
  renderHook(() => useSellableCustomers({ search }, { withSuspended: true })).result.current;

beforeEach(() => {
  requests.length = 0;
  exactUnanswered = false;
  db = [...FILLER, ACME_LTD];
});

describe("held probe: the server answers the exact name (W-1934)", () => {
  it("an exact held name past row five is exact, and its row is shown", () => {
    const h = hook("Acme Ltd").heldMatches;
    expect(h?.exactName).toBe(true);
    expect((h?.one ?? h?.exactRow)?.businessName).toBe("Acme Ltd");
    expect((h?.one ?? h?.exactRow)?.status).toBe("INACTIVE");
  });

  it("the exact probes keep the status filter (INACTIVE and SUSPENDED, never unfiltered)", () => {
    hook("Acme Ltd");
    expect(requests).toContainEqual({ exactName: "Acme Ltd", status: "INACTIVE", limit: 5 });
    expect(requests).toContainEqual({ exactName: "Acme Ltd", status: "SUSPENDED", limit: 5 });
    expect(requests.filter((r) => r.exactName !== undefined).every((r) => !!r.status)).toBe(true);
  });

  it("a trailing space is trimmed once: every probe gets the trimmed term", () => {
    db = [ACME_LTD];
    const h = hook("Acme Ltd ").heldMatches;
    expect(h?.exactName).toBe(true);
    expect(h?.count).toBe(1);
    expect(requests.every((r) => r.search === undefined || r.search === "Acme Ltd")).toBe(true);
  });

  it("the Open Customers search is trimmed", () => {
    db = [...db, row("c-two", "Acme Ltd Two", "INACTIVE")];
    expect(hook(" acme ltd ").heldMatches?.search).toBe("acme ltd");
  });

  it("a partial name is not exact", () => {
    expect(hook("Acme L").heldMatches?.exactName).toBe(false);
  });

  it("an active partial match does not hide the held exact answer", () => {
    db = [row("c-w", "Acme Ltd Wholesale", "ACTIVE"), ACME_LTD];
    const r = hook("Acme Ltd");
    expect(r.data?.data).toHaveLength(1); // the active partial match is still listed
    expect(r.heldMatches?.exactName).toBe(true);
    expect(r.heldMatches?.one?.businessName).toBe("Acme Ltd");
  });

  it("stays pending until the exact probe answers", () => {
    db = [ACME_LTD];
    exactUnanswered = true;
    expect(hook("Acme Ltd").pending).toBe(true);
    exactUnanswered = false;
    expect(hook("Acme Ltd").pending).toBe(false);
  });
});
