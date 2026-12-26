/** W-3064: one payment stands in the same month on every page, report and export that counts money by date. */
import { StatementService } from "../buyer/statement.service";
import { dateWhereMatches } from "../common/testing/date-where-match";
import { CustomersService } from "../customers/customers.service";
import { exportPayments, listAllPayments } from "../invoices/payment-list-query";
import { createMockPrisma } from "../testing/prisma-mock";
import { customersFromFindMany, receivablesFromFindMany } from "../testing/receivables-raw-rows";
import { BookkeepingService } from "./bookkeeping.service";

const pay = (id: string, amount: number, paidAt: string) => ({
  id,
  paymentNumber: id,
  amount,
  method: "CASH",
  status: "PAID",
  reference: null,
  paidAt: new Date(paidAt),
  settledAt: null,
  createdAt: new Date(paidAt),
  invoice: { id: "i1", invoiceNumber: "INV-1", customer: { id: "c1", businessName: "Acme" } },
});
const PAYMENTS = [
  pay("typed-nov-1", 7, "2026-11-01T00:00:00.000Z"),
  pay("sydney-dec-1-9am", 20, "2026-11-30T22:00:00.000Z"),
  pay("typed-dec-1", 30, "2026-12-01T00:00:00.000Z"),
  pay("chicago-nov-30-8pm", 100, "2026-12-01T02:00:00.000Z"),
];

function world(timezone: string | null) {
  const prisma = createMockPrisma();
  prisma.$queryRaw.mockImplementation(receivablesFromFindMany(prisma) as any);
  prisma.customer.findMany.mockImplementation(customersFromFindMany(prisma) as any);
  prisma.tenantConfig.findUnique.mockResolvedValue({ timezone });
  prisma.customer.findFirst.mockResolvedValue({ id: "c1", businessName: "Acme" });
  prisma.customer.findUnique.mockResolvedValue({ id: "c1", businessName: "Acme" });
  prisma.invoice.findMany.mockResolvedValue([]);
  const matching = ({ where }: any) => PAYMENTS.filter((p) => dateWhereMatches(p, where));
  prisma.invoicePayment.findMany.mockImplementation(async (a: any) => matching(a));
  prisma.invoicePayment.aggregate.mockImplementation(async (a: any) => ({
    _sum: { amount: matching(a).reduce((s, p) => s + p.amount, 0) },
  }));
  const books = Object.assign(Object.create(BookkeepingService.prototype), { prisma });
  const customers = Object.assign(Object.create(CustomersService.prototype), { prisma });
  const list = { prisma: prisma as any, resolveTenantInvoiceDefaults: async () => ({ timezone }) };
  return { prisma, books, customers, list };
}

/** What each place says was received in `month` (2026-11 or 2026-12). */
async function received(timezone: string | null, month: "2026-11" | "2026-12") {
  const { prisma, books, customers, list } = world(timezone);
  const [from, to] = [`${month}-01`, month === "2026-11" ? "2026-11-30" : "2026-12-31"];
  const range = { dateFrom: from, dateTo: to };
  const label = month === "2026-11" ? "Nov 2026" : "Dec 2026";
  const csv = (await exportPayments(list, range)).split("\n").slice(1);
  expect(csv.every((l) => l.split(",")[1].startsWith(month))).toBe(true); // the printed day too
  const statement = await new StatementService(prisma as any).buildMonthlyStatement("c1", month);
  return {
    dashboardBar: (await books.getFinanceDashboard()).monthlySales.data[Number(month.slice(5)) - 1]
      .receipts,
    cashFlow: (await books.getCashFlow(from, to)).totalIn,
    paymentsReceived: (await books.getPaymentsReceivedReport(from, to)).total,
    paymentsList: (await listAllPayments(list, range)).summary.totalReceived,
    paymentsExport: csv.reduce((s, l) => s + Number(l.split(",")[8]), 0),
    customerStatement: statement.payments,
    incomeChart: (await customers.getIncomeChart("c1")).find((m: any) => m.month === label).income,
  };
}

describe("a payment's month is the same everywhere (W-3064)", () => {
  afterEach(() => jest.useRealTimers());

  it.each([
    ["America/Chicago", 127, 30], // 8 PM on Nov 30 is November
    ["Australia/Sydney", 7, 150], // 9 AM on Dec 1 is December
    [null, 27, 130], // no zone: the UTC month, as before
  ])("%s: November %d, December %d", async (zone, november, december) => {
    jest.useFakeTimers({ now: new Date("2026-12-20T18:00:00.000Z"), doNotFake: ["nextTick"] });
    for (const [month, amount] of [
      ["2026-11", november] as const,
      ["2026-12", december] as const,
    ]) {
      const places = await received(zone, month);
      expect(places).toEqual(Object.fromEntries(Object.keys(places).map((k) => [k, amount])));
    }
  });

  it("at 8:30 PM on Nov 30 in Chicago the dashboard's Today and This month hold that payment", async () => {
    jest.useFakeTimers({ now: new Date("2026-12-01T02:30:00.000Z"), doNotFake: ["nextTick"] });
    const { summaryTable, monthlySales } =
      await world("America/Chicago").books.getFinanceDashboard();
    expect(summaryTable.today.receipts).toBe(120); // 4 PM and 8 PM
    expect(summaryTable.thisMonth.receipts).toBe(127);
    expect(monthlySales.data[10].receipts).toBe(127);
  });
});
