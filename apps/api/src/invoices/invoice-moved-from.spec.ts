import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { listAuditFacts, readMoveMeta } from "./invoice-moved-from";

const movedFromByInvoice = async (
  db: never,
  tenantId: string,
  rows: Array<{ id: string; customerId: string }>,
) => (await listAuditFacts(db, tenantId, rows, true)).movedFrom;

/**
 * W-1949: B's invoice list shows "Moved from {A}" for an invoice moved in. The label is derived from the move's audit rows
 * (`invoice.customer-changed`) with ONE audit read and ONE customer-name read for the whole page, tenant-scoped.
 */
const row = (
  entityId: string,
  from: string,
  to: string,
  at: string,
  extra?: Record<string, unknown>,
) => ({
  entityId,
  action: "invoice.customer-changed",
  createdAt: new Date(at),
  meta: {
    v: 1,
    before: { customerId: from },
    after: { customerId: to },
    ...(extra ? { extra } : {}),
  },
});

function harness(auditRows: unknown[], customers: Array<{ id: string; businessName: string }>) {
  const auditFindMany = jest.fn().mockResolvedValue(auditRows);
  const customerFindMany = jest.fn().mockResolvedValue(customers);
  const db = { auditLog: { findMany: auditFindMany }, customer: { findMany: customerFindMany } };
  return { db: db as never, auditFindMany, customerFindMany };
}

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

describe("listAuditFacts (moves)", () => {
  it("runs no query for an empty page", async () => {
    const h = harness([], []);
    expect((await movedFromByInvoice(h.db, "t1", [])).size).toBe(0);
    expect(h.auditFindMany).not.toHaveBeenCalled();
  });

  it("one tenant-scoped audit read and one name read for the whole page", async () => {
    const h = harness(
      [row("i1", "a", "b", "2026-12-01T10:00:00Z"), row("i2", "a2", "b", "2026-12-02T10:00:00Z")],
      [
        { id: "a", businessName: "Acme Foods" },
        { id: "a2", businessName: "Acme Deli" },
      ],
    );
    const out = await movedFromByInvoice(h.db, "t1", [
      { id: "i1", customerId: "b" },
      { id: "i2", customerId: "b" },
      { id: "i3", customerId: "b" },
    ]);
    expect(h.auditFindMany).toHaveBeenCalledTimes(1);
    expect(h.customerFindMany).toHaveBeenCalledTimes(1);
    expect(h.auditFindMany.mock.calls[0][0].where).toMatchObject({
      tenantId: "t1",
      entityType: "invoice",
      action: "invoice.customer-changed",
      entityId: { in: ["i1", "i2", "i3"] },
      action: { in: [AUDIT_ACTIONS.INVOICE_REVISED, "invoice.customer-changed"] },
    });
    expect(h.customerFindMany.mock.calls[0][0].where).toMatchObject({ tenantId: "t1" });
    expect(out.get("i1")).toEqual({ customerId: "a", businessName: "Acme Foods" });
    expect(out.get("i2")).toEqual({ customerId: "a2", businessName: "Acme Deli" });
    expect(out.has("i3")).toBe(false);
  });

  it("moved more than once: the read is newest-first and distinct per invoice and action, so the latest from-customer wins", async () => {
    const h = harness(
      [row("i1", "b", "c", "2026-12-03T10:00:00Z")], // what the DB returns under distinct (the older A-to-B row is not returned)
      [{ id: "b", businessName: "Acme Deli" }],
    );
    const out = await movedFromByInvoice(h.db, "t1", [{ id: "i1", customerId: "c" }]);
    expect(out.get("i1")).toEqual({ customerId: "b", businessName: "Acme Deli" });
    const args = h.auditFindMany.mock.calls[0][0];
    expect(args.orderBy).toEqual({ createdAt: "desc" });
    expect(args.distinct).toEqual(["entityId", "action"]);
  });

  it("an invoice no longer with the customer the latest move gave it (data drift) shows no label", async () => {
    const h = harness(
      [row("i1", "a", "b", "2026-12-01T10:00:00Z")],
      [{ id: "a", businessName: "Acme Foods" }],
    );
    const out = await movedFromByInvoice(h.db, "t1", [{ id: "i1", customerId: "z" }]);
    expect(out.has("i1")).toBe(false);
  });

  it("an Undo put the invoice back where it started: no label", async () => {
    const h = harness(
      [row("i1", "b", "a", "2026-12-02T10:00:00Z", { undoOf: "x" })],
      [{ id: "b", businessName: "Acme Deli" }],
    );
    const out = await movedFromByInvoice(h.db, "t1", [{ id: "i1", customerId: "a" }]);
    expect(out.has("i1")).toBe(false);
  });

  it("a from-customer whose name cannot be read shows no label", async () => {
    const h = harness([row("i1", "a", "b", "2026-12-01T10:00:00Z")], []);
    const out = await movedFromByInvoice(h.db, "t1", [{ id: "i1", customerId: "b" }]);
    expect(out.has("i1")).toBe(false);
  });

  it.each([
    ["no extra at all", undefined],
    ["an empty extra", {}],
  ])(
    "an old-shape move (%s) still labels when it is the latest and not an Undo",
    async (_n, extra) => {
      const h = harness(
        [row("i1", "a", "b", "2026-12-01T10:00:00Z", extra as never)],
        [{ id: "a", businessName: "Acme Foods" }],
      );
      const out = await movedFromByInvoice(h.db, "t1", [{ id: "i1", customerId: "b" }]);
      expect(out.get("i1")).toEqual({ customerId: "a", businessName: "Acme Foods" });
      expect(
        readMoveMeta({
          before: { customerId: "a" },
          after: { customerId: "b" },
          ...(extra ? { extra } : {}),
        }),
      ).toEqual({
        fromId: "a",
        toId: "b",
        paidByNew: false,
        undo: false,
      });
    },
  );

  it("a page mixing revise rows and move rows: revisedAt is the revise rows' latest only, a move is never a revision", async () => {
    const t = new Date("2026-12-04T10:00:00Z");
    const revised = (id: string, at: Date) => ({
      entityId: id,
      action: AUDIT_ACTIONS.INVOICE_REVISED,
      createdAt: at,
      meta: { v: 1 },
    });
    const h = harness(
      [
        { ...row("i1", "a", "b", "2026-12-06T10:00:00Z") }, // a LATER move on i1: must not become its revisedAt
        revised("i1", t),
        row("i2", "a2", "b", "2026-12-07T10:00:00Z"), // moved, never revised
        revised("i3", new Date("2026-12-02T10:00:00Z")),
      ],
      [
        { id: "a", businessName: "Acme Foods" },
        { id: "a2", businessName: "Acme Deli" },
      ],
    );
    const out = await listAuditFacts(
      h.db,
      "t1",
      [
        { id: "i1", customerId: "b" },
        { id: "i2", customerId: "b" },
        { id: "i3", customerId: "b" },
      ],
      true,
    );
    // master's logic (revisedAtByInvoice: the max createdAt of the invoice.revised rows) on the revise rows alone
    expect([...out.revisedAt]).toEqual([
      ["i1", t],
      ["i3", new Date("2026-12-02T10:00:00Z")],
    ]);
    expect(out.movedFrom.size).toBe(2);
    expect(h.customerFindMany).toHaveBeenCalledTimes(1);
  });

  it("a page with no move row makes no name read; a buyer's read asks for revisions only", async () => {
    const h = harness([], []);
    await listAuditFacts(h.db, "t1", [{ id: "i1", customerId: "b" }], true);
    expect(h.customerFindMany).not.toHaveBeenCalled();
    await listAuditFacts(h.db, "t1", [{ id: "i1", customerId: "b" }], false);
    expect(h.auditFindMany.mock.calls[1][0].where.action).toEqual({
      in: [AUDIT_ACTIONS.INVOICE_REVISED],
    });
  });
});
