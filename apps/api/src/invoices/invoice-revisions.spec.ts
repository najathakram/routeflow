import { readInvoiceRevisions } from "./invoice-revisions";

describe("readInvoiceRevisions: who made each edit (IF-2.13)", () => {
  const row = (userId: string | null, impersonatedBy: string | null, at: string) => ({
    userId,
    impersonatedBy,
    createdAt: new Date(at),
    meta: { source: "invoice-edit", totalBefore: 100, totalAfter: 130 },
  });
  const dbOf = (rows: any[], users: Array<{ id: string; username: string }>) => ({
    invoice: { findFirst: jest.fn().mockResolvedValue({ id: "i1" }) },
    auditLog: { findMany: jest.fn().mockResolvedValue(rows) },
    user: { findMany: jest.fn().mockResolvedValue(users) },
  });

  it("entries carry byName from one tenant-scoped user read; bySupport when impersonated", async () => {
    const db = dbOf(
      [
        row("u1", null, "2026-12-01"),
        row("u1", "support-9", "2026-12-02"),
        row("gone", null, "2026-12-03"),
      ],
      [{ id: "u1", username: "Dana" }],
    );
    const out = await readInvoiceRevisions(db as any, "i1");
    expect(out.map((e) => [e.byName, e.bySupport])).toEqual([
      ["Dana", false],
      ["Dana", true],
      [null, false],
    ]);
    expect(db.user.findMany).toHaveBeenCalledTimes(1);
    expect(db.user.findMany.mock.calls[0][0].where.deletedAt).toBeNull();
    expect(JSON.stringify(out)).not.toContain("Support Person");
  });
});
