import { readAuditHistory } from "./audit-history-query";

/**
 * W-1949: an invoice's History shows a customer move with both customers' NAMES, who paid and the reason. The stored row
 * holds ids only; the reader resolves the names for the whole page in ONE tenant-scoped read, and only when the page
 * holds a move. A row with no readable customers still returns, with null names.
 */
const moveRow = (
  id: string,
  over: Record<string, unknown> = {},
  extra?: Record<string, unknown>,
) => ({
  id,
  createdAt: new Date("2026-12-05T10:00:00.000Z"),
  userId: "u1",
  impersonatedBy: null,
  action: "invoice.customer-changed",
  entityType: "invoice",
  entityId: "i1",
  meta: {
    v: 1,
    via: "USER",
    before: { customerId: "a" },
    after: { customerId: "b" },
    reason: "billed to the wrong account",
    refs: [],
    ...(extra ? { extra } : {}),
    ...over,
  },
});

/**
 * `rows` is what the page read returns (newest first). The chain read (flat `where`, no AND) returns `chain`, the invoice's
 * moves oldest first, by default the page's own moves reversed.
 */
function harness(
  rows: unknown[],
  names: Array<{ id: string; businessName: string }>,
  chain?: unknown[],
) {
  const customerFindMany = jest.fn().mockResolvedValue(names);
  const findMany = jest
    .fn()
    .mockImplementation(async (args: { where: Record<string, unknown> }) =>
      "AND" in args.where
        ? rows
        : (chain ?? [...rows].reverse()).filter(
            (r) => (r as { action?: string }).action === "invoice.customer-changed",
          ),
    );
  const db = {
    auditLog: { findMany },
    invoicePayment: { findMany: jest.fn().mockResolvedValue([]) },
    emailDelivery: { findMany: jest.fn().mockResolvedValue([]) },
    stockMovement: { findMany: jest.fn() },
    user: { findMany: jest.fn().mockResolvedValue([{ id: "u1", username: "pat" }]) },
    customer: { findMany: customerFindMany },
  };
  return { db: db as never, customerFindMany, findMany };
}
const scope = {
  tenantId: "t1",
  tenantContext: null,
  costVisible: true,
  entity: { type: "invoice", id: "i1" },
} as const;

describe("W-1949 History: a customer move names both customers and who paid", () => {
  it("a paid move: from and to names, the payer (the new customer) and the reason", async () => {
    const h = harness(
      [moveRow("e1", {}, { paidBy: "NEW_CUSTOMER" })],
      [
        { id: "a", businessName: "Acme Foods" },
        { id: "b", businessName: "Acme Deli" },
      ],
    );
    const page = await readAuditHistory(h.db, { ...scope });
    expect(page.entries[0].customerMove).toEqual({
      fromName: "Acme Foods",
      toName: "Acme Deli",
      paidByName: "Acme Deli",
      undo: false,
    });
    expect(page.entries[0].reason).toBe("billed to the wrong account");
    expect(h.customerFindMany).toHaveBeenCalledTimes(1);
    expect(h.customerFindMany.mock.calls[0][0].where).toMatchObject({ tenantId: "t1" });
  });

  it("an Undo is marked, with no payer", async () => {
    const h = harness(
      [moveRow("e1", {}, { undoOf: "x" })],
      [{ id: "a", businessName: "Acme Foods" }],
    );
    const page = await readAuditHistory(h.db, { ...scope });
    expect(page.entries[0].customerMove).toMatchObject({
      undo: true,
      paidByName: null,
      fromName: "Acme Foods",
    });
  });

  it("a draft move has no payer; an unreadable customer is a null name", async () => {
    const h = harness([moveRow("e1")], []);
    const page = await readAuditHistory(h.db, { ...scope });
    expect(page.entries[0].customerMove).toEqual({
      fromName: null,
      toName: null,
      paidByName: null,
      undo: false,
    });
  });

  it("a page with no move reads no customers and adds no field", async () => {
    const h = harness(
      [
        {
          id: "e2",
          createdAt: new Date("2026-12-05T10:00:00.000Z"),
          userId: "u1",
          impersonatedBy: null,
          action: "invoice.voided",
          entityType: "invoice",
          entityId: "i1",
          meta: { v: 1, via: "USER", before: null, after: null, reason: null, refs: [] },
        },
      ],
      [],
    );
    const page = await readAuditHistory(h.db, { ...scope });
    expect(page.entries[0]).not.toHaveProperty("customerMove");
    expect(h.customerFindMany).not.toHaveBeenCalled();
  });

  it.each([
    ["no extra at all", undefined],
    ["an empty extra", {}],
  ])("an old-shape move (%s) has no payer and no crash", async (_n, extra) => {
    const h = harness(
      [moveRow("e1", {}, extra)],
      [
        { id: "a", businessName: "Acme Foods" },
        { id: "b", businessName: "Acme Deli" },
      ],
    );
    const page = await readAuditHistory(h.db, { ...scope });
    expect(page.entries[0].customerMove).toEqual({
      fromName: "Acme Foods",
      toName: "Acme Deli",
      paidByName: null,
      undo: false,
    });
  });

  const at = (iso: string) => ({ createdAt: new Date(iso) });
  const names = [
    { id: "a", businessName: "Acme Foods" },
    { id: "b", businessName: "Acme Deli" },
  ];

  it("B1: an unpaid Undo (no extra) that exactly reverses the move before it reads as moved back", async () => {
    const h = harness(
      [
        {
          ...moveRow("e2", { before: { customerId: "b" }, after: { customerId: "a" } }),
          ...at("2026-12-06T10:00:00Z"),
        },
        { ...moveRow("e1"), ...at("2026-12-05T10:00:00Z") },
      ],
      names,
    );
    const page = await readAuditHistory(h.db, { ...scope });
    expect(page.entries[0].customerMove).toMatchObject({
      undo: true,
      fromName: "Acme Deli",
      toName: "Acme Foods",
    });
    expect(page.entries[1].customerMove).toMatchObject({ undo: false });
  });

  it("B1: a move that is not the exact reverse stays a move (A to B, then B to C)", async () => {
    const h = harness(
      [
        {
          ...moveRow("e2", { before: { customerId: "b" }, after: { customerId: "c" } }),
          ...at("2026-12-06T10:00:00Z"),
        },
        { ...moveRow("e1"), ...at("2026-12-05T10:00:00Z") },
      ],
      names,
    );
    const page = await readAuditHistory(h.db, { ...scope });
    expect(page.entries[0].customerMove?.undo).toBe(false);
  });

  it("B1: a paid Undo (extra.undoOf) still reads as an Undo with nothing before it on the page", async () => {
    const h = harness([moveRow("e2", {}, { undoOf: "x" })], names);
    const page = await readAuditHistory(h.db, { ...scope });
    expect(page.entries[0].customerMove?.undo).toBe(true);
  });

  it("V8: the walk covers the whole chain, not the page (the page holds only the oldest return)", async () => {
    // A to B (m1), B to A (m2), A to B (m3), B to C (m4): the page is m2 alone, but m1 sits on the next page.
    const mv = (id: string, from: string, to: string, iso: string) => ({
      ...moveRow(id, { before: { customerId: from }, after: { customerId: to } }),
      ...at(iso),
    });
    const m1 = mv("e1", "a", "b", "2026-12-01T10:00:00Z");
    const m2 = mv("e2", "b", "a", "2026-12-02T10:00:00Z");
    const m3 = mv("e3", "a", "b", "2026-12-03T10:00:00Z");
    const m4 = mv("e4", "b", "c", "2026-12-04T10:00:00Z");
    const h = harness([m2], names, [m1, m2, m3, m4]);
    const page = await readAuditHistory(h.db, { ...scope });
    expect(page.entries[0].customerMove).toMatchObject({ undo: true, fromName: "Acme Deli" });
    const chainCall = h.findMany.mock.calls.map((c) => c[0]).find((a) => !("AND" in a.where));
    expect(chainCall.where).toMatchObject({ tenantId: "t1", action: "invoice.customer-changed" });
    expect(Object.keys(chainCall.select).sort()).toEqual(["entityId", "id", "meta"]);
  });

  it("A to B to A to B: the last move is a move again, with or without undoOf on the middle one", async () => {
    const mv = (
      id: string,
      from: string,
      to: string,
      iso: string,
      extra?: Record<string, unknown>,
    ) => ({
      ...moveRow(id, { before: { customerId: from }, after: { customerId: to } }, extra),
      ...at(iso),
    });
    for (const mid of [undefined, { undoOf: "x" }]) {
      const rows = [
        mv("e3", "a", "b", "2026-12-03T10:00:00Z"),
        mv("e2", "b", "a", "2026-12-02T10:00:00Z", mid),
        mv("e1", "a", "b", "2026-12-01T10:00:00Z"),
      ];
      const page = await readAuditHistory(harness(rows, names).db, { ...scope });
      expect(page.entries.map((e) => e.customerMove?.undo)).toEqual([false, true, false]);
    }
  });

  it("A to B to A to B to A: the last move is a return", async () => {
    const mv = (id: string, from: string, to: string, iso: string) => ({
      ...moveRow(id, { before: { customerId: from }, after: { customerId: to } }),
      ...at(iso),
    });
    const rows = [
      mv("e4", "b", "a", "2026-12-04T10:00:00Z"),
      mv("e3", "a", "b", "2026-12-03T10:00:00Z"),
      mv("e2", "b", "a", "2026-12-02T10:00:00Z"),
      mv("e1", "a", "b", "2026-12-01T10:00:00Z"),
    ];
    const page = await readAuditHistory(harness(rows, names).db, { ...scope });
    expect(page.entries.map((e) => e.customerMove?.undo)).toEqual([true, false, true, false]);
  });
});
