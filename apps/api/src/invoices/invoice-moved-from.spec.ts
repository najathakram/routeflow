import { Prisma } from "@prisma/client";
import { INVOICE_REVISED_ACTION } from "./invoice-detail-read";
import { listAuditFacts, readMoveMeta, returnFlags } from "./invoice-moved-from";

/**
 * W-1949: the invoices list's ONE audit read (a tagged-template raw read) returns, per invoice, its latest revise row and
 * ALL its move rows oldest first (`rn` 1 is the oldest), with only ids and flags pulled from the move meta (never a
 * revision's meta). B's list shows "Moved from {A}" for the latest move unless the walk of the whole chain
 * (`returnFlags`) says it is a return.
 */
const MOVE = "invoice.customer-changed";
type R = Record<string, unknown>;
const move = (
  id: string,
  rn: number,
  from: string,
  to: string,
  at: string,
  o: { paidBy?: string; undoOf?: string } = {},
): R => ({
  entityId: id,
  action: MOVE,
  createdAt: new Date(at),
  fromId: from,
  toId: to,
  paidBy: o.paidBy ?? null,
  undoOf: o.undoOf ?? null,
  rn,
});
const revised = (id: string, at: string): R => ({
  entityId: id,
  action: INVOICE_REVISED_ACTION,
  createdAt: new Date(at),
  fromId: null,
  toId: null,
  paidBy: null,
  undoOf: null,
  rn: 1,
});

function harness(rows: R[], customers: Array<{ id: string; businessName: string }>) {
  const queryRaw = jest.fn().mockResolvedValue(rows);
  const customerFindMany = jest.fn().mockResolvedValue(customers);
  return {
    raw: { $queryRaw: queryRaw } as never,
    tdb: { customer: { findMany: customerFindMany } } as never,
    queryRaw,
    customerFindMany,
  };
}
const A = { id: "a", businessName: "Acme Foods" };
const ids = (...c: Array<[string, string]>) => c.map(([id, customerId]) => ({ id, customerId }));
const labels = async (h: ReturnType<typeof harness>, rows: ReturnType<typeof ids>) =>
  (await listAuditFacts(h.raw, h.tdb, "t1", rows, true)).movedFrom;

describe("readMoveMeta", () => {
  it("reads from, to, the payer answer and an Undo marker", () => {
    expect(
      readMoveMeta({
        before: { customerId: "a" },
        after: { customerId: "b" },
        extra: { paidBy: "NEW_CUSTOMER" },
      }),
    ).toEqual({ fromId: "a", toId: "b", paidByNew: true, undo: false });
    expect(
      readMoveMeta({
        before: { customerId: "b" },
        after: { customerId: "a" },
        extra: { undoOf: "x" },
      }),
    ).toEqual({ fromId: "b", toId: "a", paidByNew: false, undo: true });
  });
  it("a row of unknown shape is null", () => {
    expect(readMoveMeta(null)).toBeNull();
    expect(readMoveMeta({ before: {}, after: { customerId: "b" } })).toBeNull();
  });
});

const mm = (fromId: string, toId: string, undo = false) => ({
  fromId,
  toId,
  paidByNew: false,
  undo,
});

describe("returnFlags (the one walk, oldest to newest)", () => {
  it("V1 A to B is a move; V2 an Undo is a return; V6 A to B to C are both moves", () => {
    expect(returnFlags([mm("a", "b")])).toEqual([false]);
    expect(returnFlags([mm("a", "b"), mm("b", "a", true)])).toEqual([false, true]);
    expect(returnFlags([mm("a", "b"), mm("b", "c")])).toEqual([false, false]);
  });
  it("V3/V4 A to B to A to B: the last is a move again, with or without undoOf on the middle one", () => {
    expect(returnFlags([mm("a", "b"), mm("b", "a"), mm("a", "b")])).toEqual([false, true, false]);
    expect(returnFlags([mm("a", "b"), mm("b", "a", true), mm("a", "b")])).toEqual([
      false,
      true,
      false,
    ]);
  });
  it("V5 A to B to A to B to A: the last is a return", () => {
    expect(returnFlags([mm("a", "b"), mm("b", "a"), mm("a", "b"), mm("b", "a")])).toEqual([
      false,
      true,
      false,
      true,
    ]);
  });
  it("no moves, no flags", () => {
    expect(returnFlags([])).toEqual([]);
  });
});

describe("listAuditFacts", () => {
  it("runs no query for an empty page", async () => {
    const h = harness([], []);
    const out = await listAuditFacts(h.raw, h.tdb, "t1", [], true);
    expect(out.movedFrom.size).toBe(0);
    expect(h.queryRaw).not.toHaveBeenCalled();
  });

  it("one raw read and one name read for the page; a tagged template, tenant-scoped", async () => {
    const h = harness(
      [
        move("i1", 1, "a", "b", "2026-12-01T10:00:00Z"),
        move("i2", 1, "a2", "b", "2026-12-02T10:00:00Z"),
      ],
      [A, { id: "a2", businessName: "Acme Deli" }],
    );
    const out = await labels(h, ids(["i1", "b"], ["i2", "b"], ["i3", "b"]));
    expect(h.queryRaw).toHaveBeenCalledTimes(1);
    expect(h.customerFindMany).toHaveBeenCalledTimes(1);
    const sql = h.queryRaw.mock.calls[0][0] as Prisma.Sql;
    expect(Array.isArray(sql.values)).toBe(true); // a bound-values template, not a string
    expect(sql.values).toEqual(expect.arrayContaining(["t1"]));
    expect(sql.sql).toMatch(/DISTINCT ON/);
    expect(sql.sql).not.toMatch(/rn\s*<=/); // the whole chain is read, never a shortcut bound
    expect(sql.sql).toMatch(/"createdAt" ASC, id ASC\) AS rn/); // oldest first
    // Never the whole meta: once the `meta #>> '{path}'` leaves are taken out, no `meta` is left, and no `SELECT *`.
    const bare = sql.sql.replace(/meta\s*#>>\s*'[^']*'/g, "");
    expect(bare).not.toMatch(/\bmeta\b/i);
    expect(bare).not.toMatch(/SELECT\s+\*/i);
    expect((sql.sql.match(/#>>/g) ?? []).length).toBe(5); // from, to, paidBy, undoOf, and W-3086 the status: nothing else
    expect(h.customerFindMany.mock.calls[0][0].where).toMatchObject({ tenantId: "t1" });
    expect(out.get("i1")).toEqual({ customerId: "a", businessName: "Acme Foods" });
    expect(out.get("i2")).toEqual({ customerId: "a2", businessName: "Acme Deli" });
    expect(out.has("i3")).toBe(false);
  });

  it("moved more than once (A to B, then B to C): the latest from-customer wins", async () => {
    const h = harness(
      [
        move("i1", 2, "b", "c", "2026-12-03T10:00:00Z"),
        move("i1", 1, "a", "b", "2026-12-01T10:00:00Z"),
      ],
      [{ id: "b", businessName: "Acme Deli" }],
    );
    const out = await labels(h, ids(["i1", "c"]));
    expect(out.get("i1")).toEqual({ customerId: "b", businessName: "Acme Deli" });
  });

  it("B1: A to B then B to A with no extra (an unpaid Undo, or a deliberate return) shows no label", async () => {
    const h = harness(
      [
        move("i1", 2, "b", "a", "2026-12-02T10:00:00Z"),
        move("i1", 1, "a", "b", "2026-12-01T10:00:00Z"),
      ],
      [{ id: "b", businessName: "Acme Deli" }],
    );
    expect((await labels(h, ids(["i1", "a"]))).has("i1")).toBe(false);
    expect(h.customerFindMany).not.toHaveBeenCalled();
  });

  const chain = (...m: Array<[string, string, { undoOf?: string }?]>) =>
    m.map(([f, t, o], i) => move("i1", i + 1, f, t, `2026-12-0${i + 1}T10:00:00Z`, o));
  it("V3: A to B to A to B (unpaid) labels 'Moved from A'", async () => {
    const h = harness(chain(["a", "b"], ["b", "a"], ["a", "b"]), [A]);
    expect((await labels(h, ids(["i1", "b"]))).get("i1")).toEqual({
      customerId: "a",
      businessName: "Acme Foods",
    });
  });
  it("V4: A to B to A (undoOf) to B labels 'Moved from A'", async () => {
    const h = harness(chain(["a", "b"], ["b", "a", { undoOf: "x" }], ["a", "b"]), [A]);
    expect((await labels(h, ids(["i1", "b"]))).has("i1")).toBe(true);
  });
  it("V5: A to B to A to B to A shows no label", async () => {
    const h = harness(chain(["a", "b"], ["b", "a"], ["a", "b"], ["b", "a"]), [A]);
    expect((await labels(h, ids(["i1", "a"]))).has("i1")).toBe(false);
  });

  it("a paid Undo (extra.undoOf) still shows no label", async () => {
    const h = harness(
      [
        move("i1", 2, "b", "a", "2026-12-02T10:00:00Z", { undoOf: "x" }),
        move("i1", 1, "a", "b", "2026-12-01T10:00:00Z", { paidBy: "NEW_CUSTOMER" }),
      ],
      [{ id: "b", businessName: "Acme Deli" }],
    );
    expect((await labels(h, ids(["i1", "a"]))).has("i1")).toBe(false);
  });

  it("an invoice no longer with the customer the latest move gave it (data drift) shows no label", async () => {
    const h = harness([move("i1", 1, "a", "b", "2026-12-01T10:00:00Z")], [A]);
    expect((await labels(h, ids(["i1", "z"]))).has("i1")).toBe(false);
  });

  it("a from-customer whose name cannot be read shows no label", async () => {
    const h = harness([move("i1", 1, "a", "b", "2026-12-01T10:00:00Z")], []);
    expect((await labels(h, ids(["i1", "b"]))).has("i1")).toBe(false);
  });

  it.each([
    ["no extra at all", {}],
    ["an empty extra", {}],
  ])(
    "an old-shape move (%s) still labels when it is the latest and not a return",
    async (_n, o) => {
      const h = harness([move("i1", 1, "a", "b", "2026-12-01T10:00:00Z", o)], [A]);
      expect((await labels(h, ids(["i1", "b"]))).get("i1")).toEqual({
        customerId: "a",
        businessName: "Acme Foods",
      });
    },
  );

  it("a page mixing revise rows and move rows: revisedAt is the revise rows' latest only, a move is never a revision", async () => {
    const t = new Date("2026-12-04T10:00:00Z");
    const h = harness(
      [
        revised("i1", "2026-12-04T10:00:00Z"),
        move("i1", 1, "a", "b", "2026-12-06T10:00:00Z"), // a LATER move: must not become revisedAt
        move("i2", 1, "a", "b", "2026-12-07T10:00:00Z"),
        revised("i3", "2026-12-02T10:00:00Z"),
      ],
      [A],
    );
    const out = await listAuditFacts(
      h.raw,
      h.tdb,
      "t1",
      ids(["i1", "b"], ["i2", "b"], ["i3", "b"]),
      true,
    );
    expect([...out.revisedAt]).toEqual([
      ["i1", t],
      ["i3", new Date("2026-12-02T10:00:00Z")],
    ]);
    expect(out.movedFrom.size).toBe(2);
    expect(h.customerFindMany).toHaveBeenCalledTimes(1);
  });

  it("a buyer-path read (withMoves false) asks for revisions only and never reads names", async () => {
    const h = harness([move("i1", 1, "a", "b", "2026-12-01T10:00:00Z")], [A]);
    const out = await listAuditFacts(h.raw, h.tdb, "t1", ids(["i1", "b"]), false);
    const sql = h.queryRaw.mock.calls[0][0] as Prisma.Sql;
    expect(sql.values).not.toContain(MOVE);
    expect(out.movedFrom.size).toBe(0);
    expect(h.customerFindMany).not.toHaveBeenCalled();
  });
});
