/**
 * W-1473 C7: the "Customer credit held" report reads available-credit.ts for every customer holding credit.
 * The store below answers the report's reads with the same filters Prisma would apply (status, balance, `in`,
 * distinct), so a row that should not count is excluded by the query, not by the test.
 */
import * as fs from "fs";
import * as path from "path";
import { readCustomerCreditHeld, type CreditHeldDb } from "./customer-credit-held";

const NOW = new Date("2026-12-02T12:00:00Z");

interface Store {
  customers: Array<{ id: string; businessName: string }>;
  notes: Array<{
    id: string;
    customerId: string;
    amount: number;
    amountUsed: number;
    status: string;
    expiresAt?: Date | null;
    createdAt?: Date;
  }>;
  advances: Array<{
    id: string;
    customerId: string;
    balance: number;
    sourcePaymentId?: string | null;
    receivedAt?: Date;
  }>;
  payments: Array<{ id: string; status: string }>;
}

const inList = (where: any, v: string) => !where?.in || where.in.includes(v);
const distinctBy = <T extends { customerId: string }>(rows: T[], distinct?: string[]) =>
  distinct?.includes("customerId")
    ? rows.filter((r, i) => rows.findIndex((x) => x.customerId === r.customerId) === i)
    : rows;

function storeDb(s: Store): CreditHeldDb {
  return {
    creditNote: {
      findMany: async ({ where, distinct }: any) =>
        distinctBy(
          s.notes.filter(
            (n) =>
              (where?.status?.not === undefined || n.status !== where.status.not) &&
              (typeof where?.customerId !== "object" || inList(where.customerId, n.customerId)),
          ),
          distinct,
        ),
    },
    advancePayment: {
      findMany: async ({ where, distinct }: any) =>
        distinctBy(
          s.advances.filter(
            (a) =>
              (where?.balance?.gt === undefined || a.balance > where.balance.gt) &&
              (typeof where?.customerId !== "object" || inList(where.customerId, a.customerId)),
          ),
          distinct,
        ),
    },
    invoicePayment: {
      findMany: async ({ where }: any) => s.payments.filter((p) => inList(where?.id, p.id)),
      findFirst: async () => null,
    },
    customer: {
      findMany: async ({ where }: any) => s.customers.filter((c) => inList(where?.id, c.id)),
    },
  };
}

function base(): Store {
  return {
    customers: [
      { id: "c-acme", businessName: "Acme Foods" },
      { id: "c-beta", businessName: "Beta Market" },
    ],
    notes: [{ id: "n1", customerId: "c-acme", amount: 50, amountUsed: 0, status: "OPEN" }],
    advances: [{ id: "a1", customerId: "c-acme", balance: 100 }],
    payments: [],
  };
}

describe("W-1473 C7: customer credit held", () => {
  it("a $100 unapplied advance and a $50 open note read $150 held", async () => {
    const r = await readCustomerCreditHeld(storeDb(base()), NOW);
    expect(r.rows).toEqual([
      { customerId: "c-acme", businessName: "Acme Foods", notes: 50, advances: 100, total: 150 },
    ]);
    expect(r.totals).toEqual({ notes: 50, advances: 100, total: 150 });
    expect(r.asOf).toBe(NOW.toISOString());
  });

  it("applying $30 of the advance reads $120", async () => {
    const s = base();
    s.advances[0].balance = 70;
    const r = await readCustomerCreditHeld(storeDb(s), NOW);
    expect(r.totals.total).toBe(120);
  });

  it("a frozen advance (balance 0) reads 0, and the customer drops out when nothing else is held", async () => {
    const s = base();
    s.advances[0].balance = 0;
    s.notes = [];
    const r = await readCustomerCreditHeld(storeDb(s), NOW);
    expect(r.rows).toEqual([]);
    expect(r.totals).toEqual({ notes: 0, advances: 0, total: 0 });
  });

  it("an advance whose source payment is not PAID (a voided or draft check) reads 0", async () => {
    const s = base();
    s.advances[0].sourcePaymentId = "p1";
    s.payments = [{ id: "p1", status: "VOID" }];
    const r = await readCustomerCreditHeld(storeDb(s), NOW);
    expect(r.rows[0]).toMatchObject({ advances: 0, notes: 50, total: 50 });
  });

  it("a used-up, expired or VOID note reads 0", async () => {
    const s = base();
    s.advances = [];
    s.notes = [
      { id: "n1", customerId: "c-acme", amount: 50, amountUsed: 50, status: "OPEN" },
      {
        id: "n2",
        customerId: "c-acme",
        amount: 40,
        amountUsed: 0,
        status: "OPEN",
        expiresAt: new Date("2026-12-01T00:00:00Z"),
      },
      { id: "n3", customerId: "c-acme", amount: 30, amountUsed: 0, status: "VOID" },
    ];
    expect((await readCustomerCreditHeld(storeDb(s), NOW)).rows).toEqual([]);
  });

  it("each customer gets their own row, biggest holder first, totals rounded to the cent", async () => {
    const s = base();
    s.advances.push({ id: "a2", customerId: "c-beta", balance: 200.1 });
    s.notes.push({ id: "n2", customerId: "c-beta", amount: 0.2, amountUsed: 0, status: "OPEN" });
    const r = await readCustomerCreditHeld(storeDb(s), NOW);
    expect(r.rows.map((x) => [x.customerId, x.total])).toEqual([
      ["c-beta", 200.3],
      ["c-acme", 150],
    ]);
    expect(r.totals).toEqual({ notes: 50.2, advances: 300.1, total: 350.3 });
  });

  it("the report file computes no credit of its own (figures come from available-credit.ts)", () => {
    const code = fs
      .readFileSync(path.join(__dirname, "customer-credit-held.ts"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "");
    expect(code).not.toMatch(/amountUsed|\.balance\b/);
    expect(code).not.toMatch(/\b(creditNote|advancePayment)\s*\.\s*findMany/);
    expect(code).toMatch(/loadCreditHeldByCustomer/);
  });
});
