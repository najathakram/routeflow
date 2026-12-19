import { summarizeReceivables } from "@routeflow/pricing";
import { PAYMENT_REVIEW_CATEGORIES as SHARED_CATEGORIES } from "@routeflow/types/api/payment-review";
import { PAYMENT_REVIEW_CATEGORIES } from "../invoices/payment-review-categories";

jest.mock("../receivables/receivables-reader", () => ({ readReceivables: jest.fn() }));
jest.mock("../customers/available-credit", () => ({
  filterAvailableAdvances: async (_db: unknown, advances: unknown[]) => advances,
}));
jest.mock("../invoices/payment-ref-dedupe", () => ({
  ...jest.requireActual("../invoices/payment-ref-dedupe"),
  groupExcessAdvances: async () => [],
  findExistingDuplicate: async () => ({ existing: {}, sameCharge: null }),
}));

import { readReceivables } from "../receivables/receivables-reader";
import { importedReviewWhere, readPaymentReview } from "./payment-review-reader";

/** W-1491 P1a: the reader's page shape, with the DB and the receivables reader mocked. */
const NOW = new Date("2026-12-08T15:00:00.000Z");
const DAY = 86_400_000;
const mockedReceivables = readReceivables as unknown as jest.Mock;

const owed = (customerId: string, invoiceId: string, balance: number) => ({
  invoiceId,
  customerId,
  balance,
  kind: "OWED" as const,
  bucket: "current" as const,
});
const receivables = (rows: ReturnType<typeof owed>[] | Array<Record<string, unknown>>) => ({
  rows,
  summary: summarizeReceivables(rows as never),
});

interface Adv {
  id: string;
  customerId: string;
  receivedAt: Date;
}
const advance = (n: number, customerId: string): Adv & Record<string, unknown> => ({
  id: `a${String(n).padStart(3, "0")}`,
  customerId,
  receivedAt: new Date(NOW.getTime() - n * DAY),
  balance: 60,
  method: "CASH",
  reference: null,
  sourcePaymentId: null,
});

function makeDb(advances: Array<Adv & Record<string, unknown>> = [], payments: unknown[] = []) {
  const advanceFind = jest.fn(
    async ({ where, skip = 0, take = 1000 }: { where: any; skip?: number; take?: number }) =>
      advances
        .filter((a) => !where.customerId?.in || where.customerId.in.includes(a.customerId))
        .sort((a, b) => b.receivedAt.getTime() - a.receivedAt.getTime() || (a.id < b.id ? -1 : 1))
        .slice(skip, skip + take),
  );
  const paymentFind = jest.fn(async ({ where }: { where: any }) => {
    const all = payments as Array<{ id: string; paidAt: Date }>;
    const picked = where?.id?.in ? all.filter((p) => where.id.in.includes(p.id)) : all;
    return [...picked].sort((a, b) => b.paidAt.getTime() - a.paidAt.getTime());
  });
  return {
    advanceFind,
    paymentFind,
    db: {
      advancePayment: {
        findMany: advanceFind,
        groupBy: jest.fn(async () =>
          [...new Set(advances.map((a) => a.customerId))].map((c) => ({ customerId: c })),
        ),
      },
      invoicePayment: { findMany: paymentFind },
      paymentReviewDismissal: { findMany: jest.fn(async () => []) }, // W-1491 P2: no marks
      customer: {
        findMany: jest.fn(async ({ where }: { where: any }) =>
          where.id.in.map((id: string) => ({ id, businessName: `Acme ${id}` })),
        ),
      },
      $queryRaw: jest.fn(),
      $executeRaw: jest.fn(),
    } as never,
  };
}
const read = (db: never, category: any, opts: Record<string, unknown> = {}) =>
  readPaymentReview({ db, tenantContext: null }, "t1", category, { now: NOW, ...opts });

describe("payment review reader (W-1491 P1a)", () => {
  beforeEach(() => mockedReceivables.mockReset());

  it("the API's category list equals the shared one, in order (the API cannot import it at runtime)", () => {
    expect([...PAYMENT_REVIEW_CATEGORIES]).toEqual([...SHARED_CATEGORIES]);
  });

  it("payment rows carry customerName and customerOwes from one scoped receivables read", async () => {
    const payment = {
      id: "p1",
      invoiceId: "i1",
      amount: 10,
      method: "CASH",
      reference: null,
      paidAt: new Date(NOW.getTime() - 9 * DAY),
      paymentGroupId: null,
      disputeReason: null,
      invoice: { invoiceNumber: "INV-1", customerId: "c1" },
    };
    mockedReceivables.mockResolvedValue(
      receivables([
        owed("c1", "i1", 120),
        owed("c1", "i2", 80),
        { ...owed("c1", "i3", 500), kind: "DELIVERED_NOT_INVOICED" },
      ]),
    );
    const { db } = makeDb([], [payment]);
    const page = await read(db, "DISPUTED");
    expect(page.rows[0]).toMatchObject({
      customerName: "Acme c1",
      customerOwes: 200,
      invoiceBalance: 120,
    });
    expect(mockedReceivables).toHaveBeenCalledTimes(1);
    expect(mockedReceivables.mock.calls[0][1].customerIds).toEqual(["c1"]);
  });

  it("N2: Show checked on DISPUTED is an empty list (a flag is cleared, never kept) and reads nothing", async () => {
    mockedReceivables.mockResolvedValue(receivables([]));
    const { db, paymentFind } = makeDb([], [{ id: "p1" } as never]);
    const page = await read(db, "DISPUTED", { checked: true });
    expect(page.rows).toEqual([]);
    expect(paymentFind).not.toHaveBeenCalled();
  });

  it("the From an import filter uses importedReviewWhere for advances and payments", async () => {
    mockedReceivables.mockResolvedValue(receivables([owed("c1", "i1", 50)]));
    const { db, advanceFind, paymentFind } = makeDb([advance(1, "c1")], []);
    await read(db, "UNAPPLIED", { imported: true });
    expect(advanceFind.mock.calls[0][0].where.AND).toEqual([importedReviewWhere("ADVANCE")]);
    await read(db, "DISPUTED", { imported: true, customerId: "c1" });
    const where = paymentFind.mock.calls[0][0].where;
    expect(where.AND).toEqual([importedReviewWhere("PAYMENT")]);
    expect(where.invoice).toEqual({ tenantId: "t1", customerId: "c1" });
  });

  it("UNAPPLIED: 120 available advances, only 3 customers owe, the 3 owing advances are the oldest: page 1 (limit 50)", async () => {
    const advances = Array.from({ length: 120 }, (_, i) => advance(i + 1, `c${i + 1}`));
    const owing = ["c118", "c119", "c120"];
    mockedReceivables.mockResolvedValue(receivables(owing.map((c) => owed(c, `i-${c}`, 40))));
    const { db, advanceFind } = makeDb(advances);
    const page = await read(db, "UNAPPLIED", { limit: 50 });
    expect(page.rows.map((r) => r.customerId).sort()).toEqual(owing);
    expect(page.hasMore).toBe(false);
    expect(mockedReceivables).toHaveBeenCalledTimes(1);
    expect(advanceFind.mock.calls[0][0].where.customerId.in.sort()).toEqual(owing);
  });

  it("UNAPPLIED: 51 available advances, the first 50 of customers who owe nothing, limit 50", async () => {
    const advances = Array.from({ length: 51 }, (_, i) => advance(i + 1, `c${i + 1}`));
    mockedReceivables.mockResolvedValue(receivables([owed("c51", "i51", 40)]));
    const page = await read(makeDb(advances).db, "UNAPPLIED", { limit: 50 });
    expect(page.rows.map((r) => r.customerId)).toEqual(["c51"]);
    expect(page.hasMore).toBe(false);
  });

  it("duplicate groupKey is customer, method, ref, amount and paid day", async () => {
    const pay = (id: string, paidAt: Date) => ({
      id,
      invoiceId: `i-${id}`,
      amount: 480,
      method: "TRANSFER",
      reference: "ACME-001",
      paidAt,
      paymentGroupId: null,
      disputeReason: null,
      invoice: { invoiceNumber: `INV-${id}`, customerId: "c1" },
    });
    const weekly = Array.from({ length: 52 }, (_, i) =>
      pay(`w${i}`, new Date(Date.UTC(2025, 0, 1 + 7 * i, 15))),
    );
    const payments = [
      ...weekly,
      pay("m1", new Date("2026-03-12T15:00:00Z")),
      pay("m2", new Date("2026-03-12T16:00:00Z")),
    ];
    mockedReceivables.mockResolvedValue(receivables([]));
    const { db } = makeDb([], payments);
    const rows = [
      ...(await read(db, "POSSIBLE_DUPLICATE", { limit: 50 })).rows,
      ...(await read(db, "POSSIBLE_DUPLICATE", { limit: 50, offset: 50 })).rows,
    ];
    expect(rows).toHaveLength(54);
    const key = (id: string) => rows.find((r) => r.id === id)?.groupKey;
    expect(key("m1")).toBe("c1:TRANSFER:ACME001:48000:2026-03-12");
    expect(key("m2")).toBe(key("m1"));
    expect(new Set(rows.map((r) => r.groupKey)).size).toBe(53);
  });
});
