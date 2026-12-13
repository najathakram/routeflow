import type { Prisma } from "@prisma/client";
import { readPayables, type PayablesScope } from "./payables-reader";

/**
 * W-2005 PR-1 tests 2 to 10b: the payables reader on a fake `$queryRaw`. The fake returns the rows the SQL would
 * return for fixture M, so the PAID bill (B5) and the VOID bill (B6) are not in it; the real statement runs in
 * payables-reader.db.spec.ts (CI only). L-353: the clock is pinned. L-420: every test asserts on the figure.
 */
const NOW = new Date("2026-12-12T20:00:00Z"); // business day 2026-12-12 in America/Chicago
const ZONE = "America/Chicago";
const ctx = (t: string | null) => ({ getOrNull: () => t });
const d = (day: string) => new Date(`${day}T00:00:00.000Z`);

interface FakeRow {
  kind: "bill" | "credit";
  supplierId: string | null;
  supplierName: string | null;
  status: string | null;
  dueDate: Date | null;
  amount: string;
  paid: string;
  fromExpense: boolean;
}
const bill = (
  supplier: [string, string] | null,
  status: string,
  due: string | null,
  amount: string,
  paid = "0",
  fromExpense = false,
): FakeRow => ({
  kind: "bill",
  supplierId: supplier?.[0] ?? null,
  supplierName: supplier?.[1] ?? null,
  status,
  dueDate: due ? d(due) : null,
  amount,
  paid,
  fromExpense,
});
const credit = (supplier: [string, string], balance: string): FakeRow => ({
  kind: "credit",
  supplierId: supplier[0],
  supplierName: supplier[1],
  status: null,
  dueDate: null,
  amount: balance,
  paid: "0",
  fromExpense: false,
});

const ACME: [string, string] = ["s-acme", "Acme Supply"];
const BOLT: [string, string] = ["s-bolt", "Bolt Wholesale"];
const CARGO: [string, string] = ["s-cargo", "Cargo Foods"];

/** Fixture M, the rows the statement returns (it leaves out B5 settled and B6 void). */
const FIXTURE_M: FakeRow[] = [
  bill(ACME, "RECEIVED", "2026-12-20", "110.00"),
  bill(ACME, "PARTIAL", "2026-12-02", "500.00", "200.00"),
  bill(ACME, "DRAFT", "2026-12-12", "80.00", "30.00"),
  bill(ACME, "RECEIVED", null, "60.10"),
  bill(ACME, "DRAFT", null, "4000.00", "0", true),
  bill(BOLT, "RECEIVED", "2026-09-12", "250.05"),
  bill(BOLT, "PAID", "2026-10-01", "95.00", "107.00"),
  bill(BOLT, "RECEIVED", "2026-11-12", "10.20"),
  bill(BOLT, "RECEIVED", "2026-11-11", "10.35"),
  bill(BOLT, "RECEIVED", "2026-09-13", "33.45"),
  bill(null, "DRAFT", null, "75.00"),
  credit(ACME, "20.00"),
  credit(CARGO, "45.00"),
];

function run(rows: FakeRow[], over: Partial<PayablesScope> = {}) {
  const $queryRaw = jest.fn().mockResolvedValue(rows);
  const db = { $queryRaw, $executeRaw: jest.fn() };
  const out = readPayables(db, {
    tenantId: "t1",
    now: NOW,
    zone: ZONE,
    tenantContext: ctx("t1"),
    ...over,
  });
  return { out, $queryRaw };
}

const AMOUNTS = (o: Partial<Record<string, number>>) => ({
  current: 0,
  b1: 0,
  b2: 0,
  b3: 0,
  b4: 0,
  noDueDate: 0,
  owed: 0,
  late: 0,
  draft: 0,
  fromExpenses: 0,
  overpaid: 0,
  unusedCredit: 0,
  ...o,
});

describe("readPayables", () => {
  it("2: the SQL leaves out void bills, reads the payment rows and binds the business id", async () => {
    const { out, $queryRaw } = run([]);
    await out;
    const sql = $queryRaw.mock.calls[0][0] as Prisma.Sql;
    expect(sql.sql).toContain(`"VendorBillStatus"`);
    expect(sql.sql).not.toContain("totalPaid");
    expect(sql.sql).not.toContain("deletedAt");
    expect(sql.sql).not.toMatch(/NOW\(\)/i);
    expect(sql.values).toContain("VOID");
    expect(sql.values).toContain("t1");
    expect(sql.values.filter((v) => v === "t1").length).toBeGreaterThanOrEqual(5);
    expect(sql.sql).toContain('"BillPayment"');
  });

  it("3: fixture M gives the whole expected answer", async () => {
    const r = await run(FIXTURE_M).out;
    expect(r.day).toBe("2026-12-12");
    expect(r.asOf).toBe(NOW.toISOString());
    expect(r.rows).toEqual([
      {
        supplierId: "s-bolt",
        supplierName: "Bolt Wholesale",
        ...AMOUNTS({
          b1: 10.2,
          b2: 10.35,
          b3: 33.45,
          b4: 250.05,
          owed: 304.05,
          late: 304.05,
          overpaid: 12,
        }),
      },
      {
        supplierId: "s-acme",
        supplierName: "Acme Supply",
        ...AMOUNTS({
          current: 160,
          b1: 300,
          noDueDate: 60.1,
          owed: 520.1,
          late: 300,
          draft: 50,
          fromExpenses: 4000,
          unusedCredit: 20,
        }),
      },
      { supplierId: null, supplierName: null, ...AMOUNTS({ noDueDate: 75, owed: 75, draft: 75 }) },
      { supplierId: "s-cargo", supplierName: "Cargo Foods", ...AMOUNTS({ unusedCredit: 45 }) },
    ]);
    expect(r.totals).toEqual(
      AMOUNTS({
        current: 160,
        b1: 310.2,
        b2: 10.35,
        b3: 33.45,
        b4: 250.05,
        noDueDate: 135.1,
        owed: 899.15,
        late: 604.05,
        draft: 125,
        fromExpenses: 4000,
        overpaid: 12,
        unusedCredit: 65,
      }),
    );
  });

  it("4: a part payment keeps the bill's own age", async () => {
    const r = await run([bill(ACME, "PARTIAL", "2026-12-02", "500.00", "200.00")]).out;
    expect(r.totals.b1).toBe(300);
    expect(r.totals.current).toBe(0);
  });

  it("5: an expense-made bill leaves From expenses when it is received or part paid", async () => {
    const received = (await run([bill(ACME, "RECEIVED", null, "4000.00", "0", true)]).out).totals;
    expect([received.owed, received.fromExpenses]).toEqual([4000, 0]);
    const part = (await run([bill(ACME, "PARTIAL", null, "4000.00", "1500.00", true)]).out).totals;
    expect([part.owed, part.fromExpenses]).toEqual([2500, 0]);
  });

  it("6: an undated bill is in noDueDate, never in current", async () => {
    const t = (await run([bill(ACME, "RECEIVED", null, "60.10")]).out).totals;
    expect([t.noDueDate, t.current]).toEqual([60.1, 0]);
  });

  it("7: ladder edges", async () => {
    const days: Array<[string, string]> = [
      ["2026-12-12", "1.01"], // 0 late
      ["2026-12-11", "2.02"], // 1
      ["2026-11-12", "4.04"], // 30
      ["2026-11-11", "8.08"], // 31
      ["2026-10-13", "16.16"], // 60
      ["2026-10-12", "32.32"], // 61
      ["2026-09-13", "64.64"], // 90
      ["2026-09-12", "128.28"], // 91
    ];
    const t = (await run(days.map(([due, amt]) => bill(ACME, "RECEIVED", due, amt))).out).totals;
    expect([t.current, t.b1, t.b2, t.b3, t.b4]).toEqual([1.01, 6.06, 24.24, 96.96, 128.28]);
  });

  it("8: late is judged on the business's day", async () => {
    const r = await run([bill(ACME, "RECEIVED", "2026-12-11", "10.00")], {
      now: new Date("2026-12-12T03:00:00Z"),
    }).out;
    expect([r.day, r.totals.current, r.totals.b1]).toEqual(["2026-12-11", 10, 0]);
  });

  it("9: one statement per call", async () => {
    const { out, $queryRaw } = run(FIXTURE_M);
    await out;
    expect($queryRaw).toHaveBeenCalledTimes(1);
  });

  it("10: cents, nothing, and a negative credit", async () => {
    const cents = await run([
      bill(ACME, "RECEIVED", "2026-12-20", "0.10"),
      bill(ACME, "RECEIVED", "2026-12-20", "0.20"),
      bill(ACME, "RECEIVED", "2026-12-20", "0.30"),
    ]).out;
    expect(cents.totals.owed).toBe(0.6);
    const none = await run([]).out;
    expect(none.rows).toEqual([]);
    expect(none.totals).toEqual(AMOUNTS({}));
    const neg = await run([credit(ACME, "-5.25")]).out;
    expect(neg.rows[0].unusedCredit).toBe(-5.25);
    expect(neg.totals.unusedCredit).toBe(-5.25);
  });

  it("10b: guards throw before any read", async () => {
    const cases: Array<Partial<PayablesScope>> = [
      { tenantId: "" },
      { now: new Date("nope") },
      { zone: undefined as unknown as null },
      { tenantContext: undefined as never },
      { tenantContext: ctx("t2") },
    ];
    for (const over of cases) {
      const { out, $queryRaw } = run(FIXTURE_M, over);
      await expect(out).rejects.toThrow();
      expect($queryRaw).not.toHaveBeenCalled();
    }
  });
});
