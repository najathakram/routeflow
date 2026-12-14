/**
 * W-1473 C1 (unit): `loadAdvanceSourceStatuses` reads a grouped source row as its whole group's status. The DB twin
 * (available-credit.group-bounce.db.spec.ts) proves every reader on Postgres; this pins the fold and the read count.
 */
import { loadAdvanceSourceStatuses } from "./available-credit";

type Row = {
  id: string;
  status: string;
  paymentGroupId: string | null;
  voidReason?: string | null;
};

function fakeDb(rows: Row[]) {
  const findMany = jest.fn(async (args: any) => {
    if (args.where.id) return rows.filter((r) => args.where.id.in.includes(r.id));
    return rows.filter(
      (r) => r.paymentGroupId && args.where.paymentGroupId.in.includes(r.paymentGroupId),
    );
  });
  return { invoicePayment: { findMany } };
}

const adv = (sourcePaymentId: string | null) => ({ balance: 100, sourcePaymentId });

describe("W-1473 C1: a grouped source reads as its group's status", () => {
  it.each([
    [["PAID", "PAID"], "PAID"],
    [["PAID", "VOID"], "VOID"],
    [["PAID", "PENDING"], "PENDING"],
    [["PAID", "DRAFT"], "DRAFT"],
    [["PAID", "PENDING", "VOID"], "VOID"],
    [["VOID", "PAID"], "VOID"],
  ])("group %j reads %s", async (statuses, expected) => {
    const rows = statuses.map((status, i) => ({ id: `p${i}`, status, paymentGroupId: "g1" }));
    const out = await loadAdvanceSourceStatuses(fakeDb(rows) as any, [adv("p0")]);
    expect(out.get("p0")).toBe(expected);
  });

  // W-1503 K2b: "VOID:<reason>" is a void row with that reason. MISAPPLIED money did arrive, on the wrong invoice.
  it.each([
    [["PAID", "VOID:MISAPPLIED"], "PAID"],
    [["VOID:MISAPPLIED", "PAID"], "PAID"],
    [["VOID:MISAPPLIED"], "PAID"],
    [["PAID", "VOID:MISAPPLIED", "VOID:BOUNCED"], "VOID"],
    [["VOID:MISAPPLIED", "VOID:STAFF_VOID"], "VOID"],
    [["VOID:MISAPPLIED", "PENDING"], "PENDING"],
    [["PAID", "VOID:STAFF_VOID"], "VOID"],
    [["PAID", "VOID:BOUNCED"], "VOID"],
  ])("K2b: group %j reads %s", async (legs, expected) => {
    const rows = legs.map((leg, i) => {
      const [status, voidReason = null] = leg.split(":");
      return { id: `p${i}`, status, voidReason, paymentGroupId: "g1" };
    });
    const db = fakeDb(rows);
    const out = await loadAdvanceSourceStatuses(db as any, [adv("p0")]);
    expect(out.get("p0")).toBe(expected);
    for (const [args] of db.invoicePayment.findMany.mock.calls)
      expect(args.select.voidReason).toBe(true);
  });

  it("K2b: an ungrouped source voided as MISAPPLIED reads PAID; a plain void and a null reason read VOID", async () => {
    const read = async (voidReason: string | null) => {
      const row = { id: "p0", status: "VOID", voidReason, paymentGroupId: null };
      return (await loadAdvanceSourceStatuses(fakeDb([row]) as any, [adv("p0")])).get("p0");
    };
    expect(await read("MISAPPLIED")).toBe("PAID");
    expect(await read("STAFF_VOID")).toBe("VOID");
    expect(await read(null)).toBe("VOID");
  });

  it("an ungrouped source reads as itself and costs one read", async () => {
    const db = fakeDb([{ id: "p0", status: "PAID", paymentGroupId: null }]);
    const out = await loadAdvanceSourceStatuses(db as any, [adv("p0")]);
    expect(out.get("p0")).toBe("PAID");
    expect(db.invoicePayment.findMany).toHaveBeenCalledTimes(1);
  });

  it("grouped sources cost exactly two reads, the second by paymentGroupId", async () => {
    const db = fakeDb([
      { id: "p0", status: "PAID", paymentGroupId: "g1" },
      { id: "p1", status: "PAID", paymentGroupId: "g1" },
      { id: "q0", status: "PAID", paymentGroupId: "g2" },
    ]);
    await loadAdvanceSourceStatuses(db as any, [adv("p0"), adv("q0"), adv(null)]);
    const calls = db.invoicePayment.findMany.mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[1][0].where).toEqual({ paymentGroupId: { in: ["g1", "g2"] } });
  });

  it("no linked advance costs no read", async () => {
    const db = fakeDb([]);
    expect((await loadAdvanceSourceStatuses(db as any, [adv(null)])).size).toBe(0);
    expect(db.invoicePayment.findMany).not.toHaveBeenCalled();
  });
});
