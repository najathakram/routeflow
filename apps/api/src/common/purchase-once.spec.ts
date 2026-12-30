/**
 * W-3675 (W-3690, W-1511): a stock purchase entered as an expense also makes a supplier bill. Made-up figures: goods
 * bought for 100.00 and sold for 150.00. Money out was 200.00 and profit -50.00; right is 100.00 and 50.00.
 */
import { BookkeepingService } from "../bookkeeping/bookkeeping.service";
import { CustomersService } from "../customers/customers.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { customersFromFindMany, receivablesFromFindMany } from "../testing/receivables-raw-rows";
import { billCashOut, withoutBilledPurchases } from "./purchase-once";

const T = "test-tenant";
const STOCK = { id: "cat-stock", name: "Inventory Purchase" };
const RENT = { id: "cat-rent", name: "Rent" };
const JUNE = ["2026-06-01", "2026-06-30"] as const;

const same = (a: any, b: any) => (a instanceof Date ? a.getTime() === b?.getTime() : a === b);

/** An in-memory `where`. An operator it does not know throws, so a changed query cannot pass unread. */
function matches(row: any, where: any): boolean {
  return Object.entries(where ?? {}).every(([key, cond]: [string, any]) => {
    if (cond === undefined) return true;
    if (key === "OR") return cond.some((c: any) => matches(row, c));
    if (key === "AND") return [cond].flat().every((c: any) => matches(row, c));
    const value = row[key] ?? null;
    if (cond === null || typeof cond !== "object") return value === cond;
    return Object.entries(cond).every(([op, want]: [string, any]) => {
      if (want === undefined) return true;
      if (op === "in") return want.includes(value);
      if (op === "not") return !same(value, want);
      if (op === "equals") return same(value, want);
      if (value === null) return false;
      if (op === "gte") return value >= want;
      if (op === "gt") return value > want;
      if (op === "lte") return value <= want;
      if (op === "lt") return value < want;
      throw new Error(`matches: unknown operator ${op}`);
    });
  });
}

const day = (d: string) => new Date(`${d}T00:00:00.000Z`);
const expense = (over: Record<string, unknown> = {}) => ({
  id: "exp-stock",
  tenantId: T,
  deletedAt: null,
  date: day("2026-06-05"),
  amount: 100,
  category: STOCK,
  categoryId: STOCK.id,
  customerId: "c1",
  customer: { id: "c1", businessName: "Acme" },
  vendorBillId: "bill-1",
  ...over,
});
const rent = () =>
  expense({ id: "exp-rent", amount: 40, category: RENT, categoryId: RENT.id, vendorBillId: null });
const goods = (unitCost: number, qty = 1, qtyReceived: number | null = qty) => ({
  productId: "p1",
  qty,
  unitCost,
  qtyReceived,
});
const other = (unitCost: number, qty = 1) => ({
  productId: null,
  qty,
  unitCost,
  qtyReceived: null,
});
const bill = (over: Record<string, unknown> = {}) => ({
  id: "bill-1",
  tenantId: T,
  status: "RECEIVED",
  totalOwed: 100,
  receivedDate: day("2026-06-06"),
  items: [goods(10, 10)],
  ...over,
});
const paid = (amount: number, on = "2026-06-05", over: Record<string, unknown> = {}) => ({
  id: `pay-${amount}-${on}`,
  tenantId: T,
  vendorBillId: "bill-1",
  amount,
  method: "CASH",
  paidAt: day(on),
  createdAt: day(on),
  ...over,
});

function world(rows: { expenses?: any[]; bills?: any[]; payments?: any[] }) {
  const { expenses = [expense()], bills = [bill()], payments = [] } = rows;
  const prisma = createMockPrisma();
  (prisma.getTenantId as jest.Mock).mockReturnValue(T);
  prisma.$queryRaw.mockImplementation(receivablesFromFindMany(prisma) as any);
  prisma.customer.findMany.mockImplementation(customersFromFindMany(prisma) as any);
  prisma.customer.findUnique.mockResolvedValue({ id: "c1", businessName: "Acme" });
  const table = (model: "expense" | "vendorBill" | "billPayment", all: any[]) =>
    prisma[model].findMany.mockImplementation(async ({ where, orderBy }: any) => {
      const hit = all.filter((r) => matches(r, where));
      const by = [orderBy ?? []].flat().flatMap((o: any) => Object.entries(o));
      return hit.sort((a, b) => {
        for (const [k, dir] of by)
          if (+a[k] !== +b[k]) return (+a[k] - +b[k]) * (dir === "desc" ? -1 : 1);
        return 0;
      });
    });
  table("expense", expenses);
  table("vendorBill", bills);
  table("billPayment", payments);
  prisma.expense.aggregate.mockImplementation(async ({ where }: any) => ({
    _sum: {
      amount: expenses.filter((e) => matches(e, where)).reduce((s, e) => s + e.amount, 0),
    },
  }));
  // all the goods sold in June for 150.00, at a cost of 100.00
  prisma.invoice.aggregate.mockResolvedValue({ _sum: { total: 150, taxAmount: 0 } });
  prisma.invoice.findMany.mockImplementation(async (a: any) =>
    a?.include?.items || a?.select?.items
      ? [
          {
            issueDate: day("2026-06-10"),
            items: [
              {
                productId: "p1",
                qty: 10,
                subtotal: 150,
                product: { name: "Flour", isTobacco: false },
              },
            ],
          },
        ]
      : [],
  );
  prisma.stockMovement.findMany.mockResolvedValue([
    { productId: "p1", effectiveAt: day("2026-06-05"), avgCostAfter: 10 },
  ]);
  const books: BookkeepingService = Object.assign(Object.create(BookkeepingService.prototype), {
    prisma,
  });
  const customers: CustomersService = Object.assign(Object.create(CustomersService.prototype), {
    prisma,
  });
  const out = async (from: string = JUNE[0], to: string = JUNE[1]) =>
    (await books.getCashFlow(from, to)).totalOut;
  return { prisma, books, customers, out };
}

describe("cash flow counts a stock purchase once", () => {
  it("1. bought and its bill paid: 100.00 out, not 200.00", async () => {
    expect(await world({ payments: [paid(100)] }).out()).toBe(100);
  });

  it("2. bought, bill not paid: 100.00 out", async () => {
    expect(await world({}).out()).toBe(100);
  });

  it("the bill part paid: still 100.00 out", async () => {
    expect(await world({ payments: [paid(40)] }).out()).toBe(100);
  });

  it("the bill paid in a later month: June 100.00, July nothing", async () => {
    const w = world({ payments: [paid(100, "2026-07-03")] });
    expect(await w.out()).toBe(100);
    expect(await w.out("2026-07-01", "2026-07-31")).toBe(0);
    expect(await w.out("2026-06-01", "2026-07-31")).toBe(100);
  });

  it("the bill edited to 150.00 and paid: 150.00 out, the larger of the two", async () => {
    expect(await world({ payments: [paid(150)] }).out()).toBe(150);
  });

  it("the larger bill paid in two months: what is above the expense counts on the day it was paid", async () => {
    const w = world({ payments: [paid(90, "2026-07-20"), paid(60, "2026-06-20")] });
    expect(await w.out()).toBe(100);
    expect(await w.out("2026-07-01", "2026-07-31")).toBe(50);
    expect(await w.out("2026-06-01", "2026-07-31")).toBe(150);
  });

  it("cents: 100.10 bought, 60.05 and 60.10 paid is 120.15 out", async () => {
    const w = world({
      expenses: [expense({ amount: 100.1 })],
      payments: [paid(60.05, "2026-06-06"), paid(60.1, "2026-06-07")],
    });
    expect(await w.out()).toBeCloseTo(120.15, 9);
  });

  it("credit drawn on the bill is not money and uses none of the expense up", async () => {
    const draw = paid(50, "2026-06-01", { method: "CREDIT_NOTE", supplierCreditId: "sc-1" });
    expect(await world({ payments: [draw, paid(150)] }).out()).toBe(150);
  });

  it("4. the bill voided: the expense counts, and money once paid on it is not counted again", async () => {
    const bills = [bill({ status: "VOID" })];
    expect(await world({ bills }).out()).toBe(100);
    expect(await world({ bills, payments: [paid(100)] }).out()).toBe(100);
  });

  it("the expense deleted, its bill paid: the payments count, 100.00 out", async () => {
    const gone = expense({ deletedAt: day("2026-06-09") });
    expect(await world({ expenses: [gone], payments: [paid(100)] }).out()).toBe(100);
  });

  it("5. rent and a bill with no expense are unchanged", async () => {
    const other = paid(75, "2026-06-05", { id: "pay-other", vendorBillId: "bill-2" });
    const w = world({ expenses: [rent(), expense()], payments: [other, paid(100)] });
    expect(await w.out()).toBe(40 + 75 + 100);
  });
});

describe("profit and expense reports leave a purchase out while its bill stands", () => {
  const profit = async (rows: Parameters<typeof world>[0]) => {
    const r = await world(rows).books.getProfitAndLoss(...JUNE);
    return [r.cogs, r.operatingExpenses, r.netProfit];
  };

  it("3. bought for 100.00 and sold for 150.00: profit 50.00, not -50.00", async () => {
    expect(await profit({})).toEqual([100, 0, 50]);
  });

  it("4. the bill voided or deleted: the expense counts, profit -50.00 as before", async () => {
    expect(await profit({ bills: [bill({ status: "VOID" })] })).toEqual([100, 100, -50]);
    expect(await profit({ bills: [] })).toEqual([100, 100, -50]);
  });

  it("a bill without product lines brings no goods: the whole purchase stays an expense", async () => {
    for (const items of [[], [other(100)]])
      expect(await profit({ bills: [bill({ items })] })).toEqual([100, 100, -50]);
  });

  it("goods that were never received stay an expense", async () => {
    const waiting = { receivedDate: null, items: [goods(10, 10, null)] };
    // 100.00 of older stock was sold, so profit is 150.00 - 100.00 of cost - the 100.00 paid
    expect(await profit({ bills: [bill(waiting)] })).toEqual([100, 100, -50]);
    expect(await profit({ bills: [bill({ ...waiting, status: "DRAFT" })] })).toEqual([
      100, 100, -50,
    ]);
    const older = bill({ items: [goods(10, 10, null)] }); // received before lines were counted: all of it
    expect(await profit({ bills: [older] })).toEqual([100, 0, 50]);
  });

  const stays = async (amount: number, totalOwed: number, items: unknown[]) =>
    (await profit({ expenses: [expense({ amount })], bills: [bill({ totalOwed, items })] }))[1];

  it.each([
    ["goods 100.00 and 10.00 tax", 110, 110, [goods(10, 10)], 10],
    ["50.00 freight added on the bill later", 100, 150, [goods(10, 10), other(50)], 50],
    ["60.00 goods and 40.00 other", 100, 100, [goods(6, 10), other(40)], 40],
    ["60.00 goods, the rest not written on the bill", 100, 60, [goods(6, 10)], 40],
    ["60.00 goods less a 10.00 discount", 50, 50, [goods(6, 10), other(-10)], -10],
    ["4 of 10 came in", 100, 100, [goods(10, 10, 4)], 60],
    ["one line in, one not", 100, 100, [goods(6, 10), goods(4, 10, null)], 40],
    ["4 of 10 came in, with freight and tax", 128.4, 128.4, [goods(10, 10, 4), other(20)], 88.4],
    ["cents", 110.01, 110.01, [goods(33.33), other(33.33), other(33.34)], 76.68],
    ["a cost of four decimals", 10, 10, [goods(3.3333, 3)], 0],
  ])(
    "%s: what stays and the goods received are the whole bill",
    async (_n, paid, owed, items, left) => {
      expect(await stays(paid, owed, items)).toBe(left);
      const received = items.reduce((s, i) => s + (i.qtyReceived ?? 0) * i.unitCost, 0);
      expect(left + received).toBeCloseTo(Math.max(paid, owed), 2);
    },
  );

  it("60.00 goods and 40.00 other: the 40.00 stays an expense, in every report", async () => {
    const rows = { bills: [bill({ items: [goods(6, 10), other(40)] })] };
    expect(await profit(rows)).toEqual([100, 40, 10]);
    const { books } = world(rows);
    expect((await books.getExpensesByCategoryReport(...JUNE)).grandTotal).toBe(40);
    expect((await books.getExpensesByCustomerReport(...JUNE)).data[0].totalAmount).toBe(40);
    const all = await books.getExpenseDetailsReport(...JUNE);
    expect([all.data.map((e) => e.amount), all.total]).toEqual([[40], 40]);
    const stock = await books.getExpenseDetailsReport(...JUNE, STOCK.id);
    expect([stock.data.map((e) => e.amount), stock.total]).toEqual([[40], 40]);
  });

  it("what stays is whole cents: 1.10 less 1.00 of goods is 0.10 in the list", async () => {
    const { books } = world({
      expenses: [expense({ amount: 1.1 })],
      bills: [bill({ totalOwed: 1.1, items: [goods(1)] })],
    });
    expect((await books.getExpenseDetailsReport(...JUNE)).data[0].amount).toBe(0.1);
  });

  it("60.00 goods less a 10.00 discount: cost 60.00, expenses -10.00, profit down by the 50.00 paid", async () => {
    const w = world({
      expenses: [expense({ amount: 50 })],
      bills: [bill({ totalOwed: 50, items: [goods(6, 10), other(-10)] })],
    });
    w.prisma.stockMovement.findMany.mockResolvedValue([
      { productId: "p1", effectiveAt: day("2026-06-05"), avgCostAfter: 6 },
    ]);
    const r = await w.books.getProfitAndLoss(...JUNE);
    expect([r.cogs, r.operatingExpenses, r.netProfit]).toEqual([60, -10, 150 - 50]);
  });

  it("5. rent is unchanged", async () => {
    const w = world({ expenses: [rent(), expense()] });
    const r = await w.books.getProfitAndLoss(...JUNE);
    expect([r.operatingExpenses, r.netProfit]).toEqual([40, 10]);
    expect(r.expensesByCategory).toEqual({ Rent: 40 });
  });

  it("the finance page: the month's bar, the year's total and the top expenses", async () => {
    jest.useFakeTimers({ now: new Date("2026-12-20T18:00:00.000Z"), doNotFake: ["nextTick"] });
    try {
      const later = expense({ id: "late", date: day("2026-12-28"), vendorBillId: null, amount: 7 });
      const w = world({ expenses: [rent(), expense(), later] });
      const r = await w.books.getFinanceDashboard();
      expect(r.monthlySales.data.map((m) => m.expenses)).toEqual([
        0,
        0,
        0,
        0,
        0,
        40,
        0,
        0,
        0,
        0,
        0,
        0, // a date after today is not in December's bar yet
      ]);
      expect(r.monthlySales.totalExpenses).toBe(40);
      expect(r.topExpenses).toEqual([
        { name: "Rent", amount: 40 },
        { name: "Inventory Purchase", amount: 7 },
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  it("expense details: out of the full list and of its own category's, as in the category report", async () => {
    const { books } = world({ expenses: [rent(), expense()] });
    const all = await books.getExpenseDetailsReport(...JUNE);
    expect([all.data.map((e) => e.id), all.total]).toEqual([["exp-rent"], 40]);
    const stock = await books.getExpenseDetailsReport(...JUNE, STOCK.id);
    expect([stock.data.map((e) => e.id), stock.total]).toEqual([[], 0]);
  });

  it("expenses by category and by customer", async () => {
    const { books } = world({ expenses: [rent(), expense()] });
    const byCategory = await books.getExpensesByCategoryReport(...JUNE);
    expect(byCategory.data.map((c) => [c.categoryName, c.count, c.total])).toEqual([
      ["Rent", 1, 40],
    ]);
    expect(byCategory.grandTotal).toBe(40);
    const byCustomer = await books.getExpensesByCustomerReport(...JUNE);
    expect(byCustomer.data.map((c) => [c.count, c.totalAmount])).toEqual([[1, 40]]);
  });

  it("the customer page's chart", async () => {
    jest.useFakeTimers({ now: new Date("2026-06-20T18:00:00.000Z"), doNotFake: ["nextTick"] });
    try {
      const { customers } = world({ expenses: [rent(), expense()] });
      const chart = await customers.getIncomeChart("c1");
      expect(chart.find((m) => m.month === "Jun 2026")?.expenses).toBe(40);
    } finally {
      jest.useRealTimers();
    }
  });
});

it("6. the phone dashboard is unchanged: it has no cost of goods, so the purchase counts there as an expense", async () => {
  jest.useFakeTimers({ now: new Date("2026-06-20T18:00:00.000Z"), doNotFake: ["nextTick"] });
  try {
    const r = await world({ payments: [paid(100)] }).books.getMobileDashboard();
    expect([r.expenses, r.netIncome]).toEqual([100, 50]);
  } finally {
    jest.useRealTimers();
  }
});

describe("another business's rows never decide", () => {
  it("its bill does not take our expense out", async () => {
    const { prisma } = world({ bills: [bill({ tenantId: "other" })] });
    const db = prisma as unknown as Parameters<typeof withoutBilledPurchases>[0];
    expect(await withoutBilledPurchases(db, T, [expense()])).toHaveLength(1);
  });

  it("its expense does not take our payment out", async () => {
    const { prisma } = world({ expenses: [expense({ tenantId: "other" })] });
    const db = prisma as unknown as Parameters<typeof billCashOut>[0];
    expect(await billCashOut(db, T, [paid(100)])).toBe(100);
  });
});
