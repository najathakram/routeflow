/**
 * W-1473 U1: `creditUsesOf` is the one read of a credit's application rows and `toCreditUseLines` the one projection to
 * screen lines. Mocked at the module boundary (the db client); the real writers run in credit-uses.db.spec.ts.
 */
import { creditUsesOf, toCreditUseLines, USES_PER_CREDIT, type RawUse } from "./credit-uses";

const row = (over: Record<string, unknown> = {}) => ({
  id: "u-1",
  advancePaymentId: "adv-A",
  invoiceId: "inv-9",
  invoice: { invoiceNumber: "INV-9" },
  amount: 20,
  status: "PAID",
  paidAt: new Date("2026-12-03T15:00:00Z"),
  ...over,
});
const dbOf = (rows: unknown[]) => ({
  invoicePayment: { findMany: jest.fn().mockResolvedValue(rows) },
});

const raw = (n: number, creditId = "adv-A"): RawUse => ({
  id: `u-${creditId}-${n}`,
  advancePaymentId: creditId,
  invoiceId: `inv-${n}`,
  invoiceNumber: `INV-${n}`,
  amount: 5,
  status: "PAID",
  paidAt: new Date(Date.UTC(2026, 10, n + 1)),
});

describe("creditUsesOf / toCreditUseLines", () => {
  it("lists each use of an advance with its invoice number and stored amount", async () => {
    const out = await creditUsesOf(dbOf([row()]) as any, { advanceIds: ["adv-A"] });
    expect(out.get("adv-A")).toEqual([
      expect.objectContaining({ invoiceNumber: "INV-9", amount: 20, status: "PAID" }),
    ]);
    expect(toCreditUseLines(out.get("adv-A"))).toEqual({
      lines: [expect.objectContaining({ invoiceNumber: "INV-9", amount: 20, status: "LIVE" })],
      more: 0,
    });
  });

  it("a VOID use reads UNDONE with the use's own date", () => {
    const paidAt = new Date("2026-12-05T10:00:00Z");
    const { lines } = toCreditUseLines([{ ...raw(1), status: "VOID", paidAt }]);
    expect(lines[0]).toMatchObject({ status: "UNDONE", at: paidAt.toISOString() });
  });

  it("the cap is per credit: credit A's 12 uses never hide credit B's single use", () => {
    const a = toCreditUseLines(
      Array.from({ length: 12 }, (_, i) => raw(i)),
      USES_PER_CREDIT,
    );
    const b = toCreditUseLines([raw(1, "adv-B")], USES_PER_CREDIT);
    expect(a.lines).toHaveLength(10);
    expect(a.more).toBe(2);
    expect(a.lines[0].invoiceNumber).toBe("INV-11"); // newest first
    expect(b.lines).toHaveLength(1);
    expect(b.more).toBe(0);
  });

  it("an empty id list issues no query", async () => {
    const db = dbOf([]);
    const out = await creditUsesOf(db as any, { advanceIds: [], creditNoteIds: [] });
    expect(db.invoicePayment.findMany).toHaveBeenCalledTimes(0);
    expect(out.size).toBe(0);
  });

  it("advance ids alone query `{ advancePaymentId: { in }, method: ADVANCE }` with no OR", async () => {
    const db = dbOf([]);
    await creditUsesOf(db as any, { advanceIds: ["adv-A"] });
    expect(db.invoicePayment.findMany).toHaveBeenCalledTimes(1);
    expect(db.invoicePayment.findMany.mock.calls[0][0].where).toEqual({
      advancePaymentId: { in: ["adv-A"] },
      method: "ADVANCE",
    });
  });

  it("memo ids query creditNoteId with method CREDIT_NOTE and key the map by memo", async () => {
    const db = dbOf([row({ advancePaymentId: undefined, creditNoteId: "cn-1" })]);
    const out = await creditUsesOf(db as any, { creditNoteIds: ["cn-1"] });
    expect(db.invoicePayment.findMany.mock.calls[0][0].where).toEqual({
      creditNoteId: { in: ["cn-1"] },
      method: "CREDIT_NOTE",
    });
    expect(out.get("cn-1")).toHaveLength(1);
  });
});
