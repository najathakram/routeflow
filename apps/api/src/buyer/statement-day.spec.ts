/** W-3064: the monthly statement and the customer's income chart count money on the business's own day. */
import { CustomersService } from "../customers/customers.service";
import { dateWhereMatches } from "../common/testing/date-where-match";
import { createMockPrisma } from "../testing/prisma-mock";
import { StatementService } from "./statement.service";

const pay = (id: string, amount: number, paidAt: string, settledAt: string | null = null) => ({
  id,
  amount,
  method: "CASH",
  status: "PAID",
  reference: null,
  paidAt: new Date(paidAt),
  settledAt: settledAt ? new Date(settledAt) : null,
  invoice: { invoiceNumber: "INV-1" },
});
// 8 PM Chicago on 30 Nov is 02:00Z on 1 Dec; a typed 1 Dec is exactly 00:00Z.
const EVENING = pay("evening", 100, "2026-12-01T02:00:00.000Z");
const TYPED_DEC_1 = pay("typed", 30, "2026-12-01T00:00:00.000Z");
const TYPED_NOV_1 = pay("first", 7, "2026-11-01T00:00:00.000Z");
const CLEARED_EVENING = pay("check", 5, "2026-10-02T15:00:00.000Z", "2026-12-01T03:00:00.000Z");
const PAYMENTS = [EVENING, TYPED_DEC_1, TYPED_NOV_1, CLEARED_EVENING];

function mockPrisma(timezone: string | null) {
  const prisma = createMockPrisma();
  prisma.tenantConfig.findUnique.mockResolvedValue({ timezone });
  prisma.customer.findFirst.mockResolvedValue({ id: "c1", businessName: "Acme" });
  prisma.customer.findUnique.mockResolvedValue({ id: "c1", businessName: "Acme" });
  prisma.invoice.findMany.mockResolvedValue([
    {
      id: "i1",
      invoiceNumber: "INV-1",
      total: 500,
      status: "SENT",
      issueDate: new Date("2026-10-01T00:00:00.000Z"),
      payments: PAYMENTS,
    },
  ]);
  prisma.invoicePayment.findMany.mockImplementation(async ({ where }: any) =>
    PAYMENTS.filter((p) => dateWhereMatches(p, where)),
  );
  prisma.creditNote.findMany.mockResolvedValue([]);
  return prisma;
}
const statement = async (zone: string | null, month: string) =>
  new StatementService(mockPrisma(zone) as any).buildMonthlyStatement("c1", month);
const figures = (s: Awaited<ReturnType<typeof statement>>) => [
  s.opening,
  s.payments,
  s.adjustments,
  s.closing,
];
const days = (s: Awaited<ReturnType<typeof statement>>) =>
  s.lineItems.filter((l) => l.type === "PAYMENT").map((l) => `${l.date.slice(0, 10)} ${l.amount}`);

describe("the monthly statement (W-3064)", () => {
  it("W-3625: written off on 20 Nov and taken back on 5 Dec: nothing owed at the end of Nov, all of it after Dec", async () => {
    const prisma = mockPrisma("America/Chicago");
    const [i1] = await prisma.invoice.findMany();
    prisma.invoicePayment.findMany.mockResolvedValue([]);
    prisma.invoice.findMany.mockResolvedValue([
      {
        ...i1,
        payments: [],
        writeOffEvents: [
          { amount: 500, at: new Date("2026-11-20T15:00:00.000Z") },
          { amount: -500, at: new Date("2026-12-05T15:00:00.000Z") },
        ],
      },
    ]);
    const month = async (m: string) => {
      const s = await new StatementService(prisma as any).buildMonthlyStatement("c1", m);
      return [s.opening, s.closing];
    };
    expect(await month("2026-10")).toEqual([0, 500]);
    expect(await month("2026-11")).toEqual([500, 0]);
    expect(await month("2026-12")).toEqual([0, 500]);
  });

  it("Chicago: money taken on the evening of 30 Nov is in November, a typed 1 Dec in December", async () => {
    const nov = await statement("America/Chicago", "2026-11");
    expect(figures(nov)).toEqual([500, 112, 0, 388]);
    expect(days(nov)).toEqual(["2026-11-01 -7", "2026-11-30 -100", "2026-11-30 -5"]);

    const dec = await statement("America/Chicago", "2026-12");
    expect(figures(dec)).toEqual([388, 30, 0, 358]);
    expect(days(dec)).toEqual(["2026-12-01 -30"]);
  });

  it("no zone: the UTC month, as before", async () => {
    expect(figures(await statement(null, "2026-11"))).toEqual([500, 7, 0, 493]);
    expect(figures(await statement(null, "2026-12"))).toEqual([493, 135, 0, 358]);
  });

  it("the month list ends on the business's month", async () => {
    const prisma = mockPrisma("America/Chicago");
    prisma.invoice.findFirst.mockResolvedValue({ issueDate: new Date("2026-10-01T00:00:00.000Z") });
    const list = await new StatementService(prisma as any).listAvailableMonths(
      "c1",
      new Date("2026-12-01T02:00:00.000Z"),
    );
    expect(list.months).toEqual(["2026-11", "2026-10"]);
  });
});

describe("the customer's income chart (W-3064)", () => {
  afterEach(() => jest.useRealTimers());

  const chart = async (zone: string | null, now: string) => {
    jest.useFakeTimers({ now: new Date(now) });
    const prisma = mockPrisma(zone);
    prisma.expense.findMany.mockImplementation(async ({ where }: any) =>
      [{ amount: 9, date: new Date("2026-12-01T00:00:00.000Z") }].filter((e) =>
        dateWhereMatches(e, where),
      ),
    );
    const service = Object.assign(Object.create(CustomersService.prototype), { prisma });
    return (await service.getIncomeChart("c1")).map(
      (m: { month: string; income: number; expenses: number }) =>
        `${m.month} ${m.income} ${m.expenses}`,
    );
  };

  it("Chicago: the same months as the statement, and an expense keeps its date", async () => {
    expect(await chart("America/Chicago", "2026-12-10T18:00:00.000Z")).toEqual([
      "Jul 2026 0 0",
      "Aug 2026 0 0",
      "Sep 2026 0 0",
      "Oct 2026 0 0",
      "Nov 2026 112 0",
      "Dec 2026 30 9",
    ]);
  });

  it("on the evening of 30 Nov the last bar is November, over the turn of the year too", async () => {
    expect((await chart("America/Chicago", "2026-12-01T02:30:00.000Z")).at(-1)).toBe(
      "Nov 2026 112 0",
    );
    expect(
      (await chart("America/Chicago", "2027-01-20T18:00:00.000Z")).map((m: string) =>
        m.slice(0, 8),
      ),
    ).toEqual(["Aug 2026", "Sep 2026", "Oct 2026", "Nov 2026", "Dec 2026", "Jan 2027"]);
  });
});
