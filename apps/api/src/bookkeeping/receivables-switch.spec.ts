/**
 * SA-1551 (row 38) R2: the bookkeeping readers on the ONE receivables reader. The red tests T1-T6 of the ruling (section
 * 8), the B331 close-out probe, and the wire contract every client reads (keys as shipped, new keys additive).
 *
 * `prisma.$queryRaw` answers the reader's statement from invoice fixtures (`receivablesQueryRaw`), so the REAL mapper and
 * `summarizeReceivables` run; `receivables-switch.db.spec.ts` proves the same cases on Postgres. Acme dummy data only.
 */
jest.mock("@anthropic-ai/sdk", () => ({ __esModule: true, default: jest.fn() }));
jest.mock("../invoices/invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../vendor-bills/vendor-bills.service", () => ({ VendorBillsService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { BookkeepingService } from "./bookkeeping.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { pinWallClock } from "../testing/pin-clock";
import { receivablesQueryRaw, type ReceivableFixture } from "../testing/receivables-raw-rows";

const day = (d: string) => new Date(`${d}T00:00:00.000Z`);
const CUSTOMER = { id: "c1", businessName: "Acme Deli", contactName: null, phone: null };

describe("SA-1551 R2: bookkeeping reads receivables through readReceivables", () => {
  let prisma: ReturnType<typeof createMockPrisma>;
  let service: BookkeepingService;

  beforeEach(() => {
    prisma = createMockPrisma();
    const unused = {} as any;
    service = new BookkeepingService(prisma as any, unused, unused, unused, unused, unused);
    jest.spyOn(prisma, "getTenantId").mockReturnValue("t1");
    prisma.tenantConfig.findUnique.mockResolvedValue(null); // UTC tenant unless a case sets a zone
    prisma.invoice.aggregate.mockResolvedValue({ _sum: { total: 0, taxAmount: 0 } });
    prisma.creditNote.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
    prisma.return.aggregate.mockResolvedValue({ _sum: { refundAmount: 0 } });
    prisma.invoicePayment.aggregate.mockResolvedValue({ _sum: { amount: 0 } });
    prisma.customer.findMany.mockResolvedValue([CUSTOMER]);
    pinWallClock("2026-11-30T18:00:00.000Z"); // the UTC tenant's 2026-11-30
  });
  afterEach(() => jest.useRealTimers());

  /** Seeds both reads: the reader's statement and the ORM read the Customer Balance Summary keeps. */
  function seed(invoices: ReceivableFixture[]) {
    prisma.$queryRaw.mockImplementation(receivablesQueryRaw(invoices) as any);
    prisma.invoice.findMany.mockResolvedValue(
      invoices.map((inv) => ({ customerId: "c1", customer: CUSTOMER, ...inv })),
    );
  }

  const sent = (
    id: string,
    total: number,
    due: string | null,
    extra: Partial<ReceivableFixture> = {},
  ) =>
    ({
      id,
      customerId: "c1",
      status: "SENT",
      total,
      dueDate: due ? day(due) : null,
      issueDate: day("2026-08-01"),
      payments: [],
      ...extra,
    }) as ReceivableFixture;
  // T1 / T6: a DRAFT on a DELIVERED order (the SA-1164 receivable draft)
  const deliveredDraft = (id: string, total: number, extra: Partial<ReceivableFixture> = {}) =>
    sent(id, total, "2026-09-01", { status: "DRAFT", orderStatus: "DELIVERED", ...extra });

  const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id).sort();

  it("T1: a delivered DRAFT of 50.00 is not in Current or the aging total; it is its own line", async () => {
    seed([deliveredDraft("d1", 50)]);
    const report: any = await service.getArAgingInvoices();
    expect(report.totals.current).toBe(0);
    expect(report.totals.total).toBe(0);
    expect(report.buckets.current).toEqual([]);
    expect(report.deliveredNotInvoiced).toBe(50);
    expect(ids(report.deliveredInvoices)).toEqual(["d1"]);
    const { arAging } = await service.getFinanceDashboard();
    expect(arAging.total).toBe(0);
    expect(arAging.overdue).toBe(0);
    expect(arAging.over30).toBe(0);
    expect(arAging.deliveredNotInvoiced).toBe(50);
  });

  it("T2: SENT 100.00, 40 days late, is 31-60 on both the dashboard and the report", async () => {
    seed([sent("s1", 100, "2026-10-21")]);
    const { arAging } = await service.getFinanceDashboard();
    expect(arAging.days31_60).toBe(100);
    expect(arAging.days1_30).toBe(0);
    expect(arAging.overdue).toBe(100);
    expect(arAging.over30).toBe(100); // 40 days late is more than 30
    expect(arAging).not.toHaveProperty("days31_45"); // W-1492 PR-3: the 15-day keys are gone
    const report: any = await service.getArAgingInvoices();
    expect(ids(report.buckets.days31_60)).toEqual(["s1"]);
    expect(report.totals.days31_60).toBe(100);
  });

  it("T3: a VIEWED invoice 10 days late appears in aging details, 1-30, 100.00", async () => {
    seed([sent("v1", 100, "2026-11-20", { status: "VIEWED" })]);
    const { data } = await service.getArAgingDetails();
    expect(data).toEqual([
      expect.objectContaining({ id: "v1", status: "VIEWED", ageDays: 10, balance: 100 }),
    ]);
    const report: any = await service.getArAgingInvoices();
    expect(ids(report.buckets.days1_30)).toEqual(["v1"]);
  });

  it("T4: the dashboard aging total equals the report total, with a delivered draft present", async () => {
    seed([
      deliveredDraft("d1", 50),
      sent("s1", 100, "2026-10-21"),
      sent("s2", 30.1, "2026-12-15"),
      sent("s3", 0.2, "2026-06-01", { status: "OVERDUE" }),
    ]);
    const { arAging } = await service.getFinanceDashboard();
    const report: any = await service.getArAgingInvoices();
    expect(arAging.total).toBe(130.3);
    expect(report.totals.total).toBe(arAging.total);
    expect(
      arAging.current +
        arAging.days1_30 +
        arAging.days31_60 +
        arAging.days61_90 +
        arAging.days90plus,
    ).toBeCloseTo(arAging.total, 2);
    expect((await service.getSummary()).outstandingReceivables).toBe(130.3);
    expect((await service.getMobileDashboard()).totalOutstanding).toBe(130.3);
  });

  it("T5: an imported OVERDUE with no due date, issued 120 days ago, reads Current everywhere; details age 0", async () => {
    seed([sent("o1", 80, null, { status: "OVERDUE", issueDate: day("2026-08-02") })]);
    const { data } = await service.getArAgingDetails();
    expect(data).toEqual([expect.objectContaining({ id: "o1", ageDays: 0, balance: 80 })]);
    const report: any = await service.getArAgingInvoices();
    expect(ids(report.buckets.current)).toEqual(["o1"]);
    const { arAging } = await service.getFinanceDashboard();
    expect(arAging.current).toBe(80);
    expect(arAging.days1_30).toBe(0);
  });

  it("T6: a reopened PAID-to-DRAFT invoice, total raised 100 to 120 with 100 paid, shows delivered 20.00 and owed 0", async () => {
    seed([
      deliveredDraft("r1", 120, {
        sentAt: day("2026-08-01"),
        payments: [{ amount: 100, status: "PAID" }],
      }),
    ]);
    const report: any = await service.getArAgingInvoices();
    expect(report.deliveredNotInvoiced).toBe(20);
    expect(report.deliveredInvoices).toEqual([expect.objectContaining({ id: "r1", balance: 20 })]);
    expect(report.totals.total).toBe(0);
    const [row] = ((await service.getCustomerBalanceSummary()) as any).data;
    expect(row).toMatchObject({ balance: 20, deliveredNotInvoiced: 20, overdue: 0 });
  });

  it("B331 close-out probe: at 19:00 Chicago on 09-09 (UTC is already 09-10), due 09-09 and 09-10 are not late", async () => {
    pinWallClock("2026-09-10T00:00:00.000Z");
    prisma.tenantConfig.findUnique.mockResolvedValue({ timezone: "America/Chicago" });
    seed([sent("due-today", 40, "2026-09-09"), sent("due-tomorrow", 60, "2026-09-10")]);
    const report: any = await service.getArAgingInvoices();
    expect(ids(report.buckets.current)).toEqual(["due-today", "due-tomorrow"]);
    const { arAging } = await service.getFinanceDashboard();
    expect(arAging).toMatchObject({ current: 100, days1_30: 0 });
    const { data } = await service.getArAgingDetails();
    expect(data.map((r: any) => r.ageDays)).toEqual([0, 0]);
  });

  it("R-609: a period's due is what is still owed on the invoices issued in it; a delivered draft is never due", async () => {
    seed([
      sent("last-month", 100, "2026-12-15", { issueDate: day("2026-10-15") }),
      sent("today", 40, "2026-12-30", { issueDate: day("2026-11-30") }),
      deliveredDraft("draft-today", 50, { issueDate: day("2026-11-30") }),
    ]);
    const { today, thisMonth, thisYear } = ((await service.getFinanceDashboard()) as any)
      .summaryTable;
    expect(today.due).toBe(40); // not 140 (the October invoice is not today's), not 90 (the draft is not owed)
    expect(thisMonth.due).toBe(40);
    expect(thisYear.due).toBe(140);
  });

  it("W-2737: a sent invoice dated after today is in no period's due yet, as it is in no period's sales", async () => {
    seed([
      sent("today", 50, "2026-12-30", { issueDate: day("2026-11-30") }),
      sent("tomorrow", 7, "2027-01-30", { issueDate: day("2026-12-01") }),
      sent("next-year", 500, "2027-02-05", { issueDate: day("2027-01-05") }),
    ]);
    const { arAging, summaryTable } = (await service.getFinanceDashboard()) as any;
    const due = Object.entries<any>(summaryTable).map(([period, row]) => [period, row.due]);
    expect(Object.fromEntries(due)).toEqual({
      today: 50,
      thisWeek: 50,
      thisMonth: 50,
      thisQuarter: 50,
      thisYear: 50,
    });
    expect(arAging.total).toBe(557); // still owed, so still in the aging
  });

  it("R-609: a customer's invoiceCount counts invoices that still owe (owed + delivered), never a draft on an open order", async () => {
    seed([
      sent("owed", 100, "2026-12-15", { issueDate: day("2026-11-01") }),
      deliveredDraft("delivered", 50),
      sent("open-order-draft", 70, null, { status: "DRAFT", orderStatus: "CONFIRMED" }),
    ]);
    const { data } = (await service.getCustomerBalanceSummary()) as any;
    expect(data[0]).toMatchObject({ invoiceCount: 2, balance: 150, deliveredNotInvoiced: 50 });
  });

  it("aging details: the issue-date window and the customer filter still apply, newest issue first", async () => {
    seed([
      sent("a", 10, "2026-11-01", { issueDate: day("2026-10-01") }),
      sent("b", 20, "2026-11-01", { issueDate: day("2026-10-20") }),
      sent("c", 30, "2026-11-01", { issueDate: day("2026-11-05") }),
      sent("z", 40, "2026-11-01", { issueDate: day("2026-09-30") }), // R-609: the day before `from`
    ]);
    const { data } = await service.getArAgingDetails("2026-10-01", "2026-10-31");
    // both bounds: z (before) and c (after) stay out; the rows keep the statement's order (no sort in memory)
    expect(data.map((r: any) => r.id)).toEqual(["a", "b"]);
    await service.getArAgingDetails(undefined, undefined, "c1");
    // the last receivables statement, known by what it reads (the emailed read, W-3600, has an ORDER BY too, W-3620)
    const statement = prisma.$queryRaw.mock.calls
      .map((c) => c[0] as { sql: string; values?: unknown[] })
      .filter((q) => q.sql.includes('"i"."issueDate"') && q.sql.includes("ORDER BY"))
      .at(-1)!;
    expect(statement.values).toEqual(expect.arrayContaining([["c1"]])); // one bound customer array
    // newest issue first, the invoice number as tiebreak, in SQL (the db spec reads the real order)
    expect(statement.sql.replace(/\s+/g, " ")).toContain(
      'ORDER BY "i"."issueDate" DESC, "i"."invoiceNumber" ASC',
    );
  });

  describe("wire contract (keys as shipped; new keys are additive)", () => {
    beforeEach(() =>
      seed([
        deliveredDraft("d1", 50),
        sent("s1", 100, "2026-10-21", {
          expectedPaymentMethod: "CHECK",
          depositPercent: 50,
          depositDueDate: day("2026-10-01"),
        }),
      ]),
    );

    it("AR aging report", async () => {
      const report: any = await service.getArAgingInvoices();
      expect(Object.keys(report).sort()).toEqual(
        [
          "buckets",
          "byCustomer",
          "columns",
          "customerRows",
          "deliveredInvoices",
          "deliveredNotInvoiced",
          "depositOverdue",
          "intervalDays",
          "toCollectByCustomer",
          "totals",
        ].sort(),
      );
      const keys = ["current", "days1_30", "days31_60", "days61_90", "days90plus"];
      expect(Object.keys(report.buckets)).toEqual(keys);
      expect(Object.keys(report.totals)).toEqual([...keys, "total"]);
      expect(Object.keys(report.buckets.days31_60[0]).sort()).toEqual(
        [
          "id",
          "invoiceNumber",
          "customer",
          "total",
          "balance",
          "dueDate",
          "status",
          "depositAmount",
          "depositDueDate",
          "depositOverdue",
          "toCollect",
        ].sort(),
      );
      expect(report.buckets.days31_60[0]).toMatchObject({
        customer: { id: "c1", businessName: "Acme Deli" },
        depositAmount: 50,
        depositOverdue: true,
        toCollect: "TO_COLLECT",
      });
      expect(report.depositOverdue).toEqual({ count: 1, outstanding: 50 });
      expect(report.toCollectByCustomer).toEqual([
        { customerId: "c1", businessName: "Acme Deli", count: 1, balance: 100 },
      ]);
      expect(report.byCustomer).toEqual({
        c1: { owed: 100, overdue: 100, deliveredNotInvoiced: 50, openBalance: 150 },
      });
      expect(report.columns).toEqual([
        { key: "current", fromDay: 0, toDay: 0 },
        { key: "days1_30", fromDay: 1, toDay: 30 },
        { key: "days31_60", fromDay: 31, toDay: 60 },
        { key: "days61_90", fromDay: 61, toDay: 90 },
        { key: "days90plus", fromDay: 91, toDay: null },
      ]);
      // W-1503 R2w: the Summary's rows are the reader's, with the delivered draft in no bucket
      expect(report.customerRows).toEqual([
        {
          customerId: "c1",
          businessName: "Acme Deli",
          buckets: { days31_60: 100 },
          owed: 100,
          depositOverdue: true,
        },
      ]);
    });

    it("interval 15: column keys equal the totals keys, rows' cells use column keys, and rows sum to the total", async () => {
      const report: any = await service.getArAgingInvoices(15);
      const keys = report.columns.map((c: { key: string }) => c.key);
      expect(Object.keys(report.totals)).toEqual([...keys, "total"]);
      let sum = 0;
      for (const r of report.customerRows) {
        for (const k of Object.keys(r.buckets)) expect(keys).toContain(k);
        sum += r.owed;
      }
      expect(Math.round(sum * 100)).toBe(Math.round(report.totals.total * 100));
    });

    it.each([
      [15, ["current", "days1_15", "days16_30", "days31_45", "days45plus"]],
      [30, ["current", "days1_30", "days31_60", "days61_90", "days90plus"]],
      [60, ["current", "days1_60", "days61_120", "days121_180", "days180plus"]],
    ])("shipped bucket key names are byte-identical at interval %i", async (n, names) => {
      const report: any = await service.getArAgingInvoices(n as number);
      expect(Object.keys(report.buckets)).toEqual(names);
      expect(report.columns.map((c: { key: string }) => c.key)).toEqual(names);
    });

    it("finance dashboard arAging", async () => {
      const { arAging } = await service.getFinanceDashboard();
      expect(Object.keys(arAging).sort()).toEqual(
        [
          "total",
          "overdue",
          "over30",
          "current",
          "days1_30",
          "days31_60",
          "days61_90",
          "days90plus",
          "deliveredNotInvoiced",
          "topOwers",
          "oldestOverdue",
        ].sort(),
      );
    });

    it("aging details rows", async () => {
      const { data, totals } = (await service.getArAgingDetails()) as any;
      expect(totals).toEqual({ amount: 100, balance: 100 }); // the footer, summed in cents on the server
      expect(Object.keys(data[0]).sort()).toEqual(
        [
          "id",
          "date",
          "dueDate",
          "invoiceNumber",
          "status",
          "emailed",
          "customerName",
          "customerId",
          "ageDays",
          "amount",
          "balance",
          "toCollect",
        ].sort(),
      );
      expect(data[0]).toMatchObject({
        customerName: "Acme Deli",
        amount: 100,
        toCollect: "TO_COLLECT",
      });
    });

    it("customer balance summary rows: delivered gets its own column; the signed closing balance stays", async () => {
      const { data, totals } = (await service.getCustomerBalanceSummary()) as any;
      expect(totals).toEqual({ balance: 150, overdue: 100 }); // the footer, from the one reader
      expect(Object.keys(data[0]).sort()).toEqual(
        [
          "customerId",
          "businessName",
          "contactName",
          "phone",
          "invoiceCount",
          "balance",
          "overdue",
          "deliveredNotInvoiced",
          "invoicedAmount",
          "receivedAmount",
          "closingBalance",
          "indicator",
        ].sort(),
      );
      expect(data[0]).toMatchObject({
        balance: 150,
        overdue: 100,
        deliveredNotInvoiced: 50,
        invoiceCount: 2,
        invoicedAmount: 150,
        receivedAmount: 0,
        closingBalance: 150,
        indicator: "Dr",
      });
    });

    it("summary and mobile dashboard keep their keys", async () => {
      expect(Object.keys(await service.getSummary()).sort()).toEqual(
        [
          "totalRevenue",
          "grossRevenue",
          "creditNotes",
          "externalRefunds",
          "outstandingReceivables",
          "paymentsThisWeek",
          "overdueCount",
        ].sort(),
      );
      expect(Object.keys(await service.getMobileDashboard()).sort()).toEqual(
        [
          "revenue",
          "expenses",
          "netIncome",
          "totalInvoiced",
          "totalCollected",
          "totalOutstanding",
        ].sort(),
      );
    });
  });
});
