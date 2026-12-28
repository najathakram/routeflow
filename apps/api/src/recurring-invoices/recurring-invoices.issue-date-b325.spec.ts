/**
 * B325 / W-3063 (SA-964 section 1): a repeating invoice carries the day its schedule names. The run passes no issueDate, so
 * `InvoicesService.create` dates it with the business's day at that moment (`startOfCalendarDay(now, zone)`, which the create
 * mock repeats here); the run must therefore only make it once that day IS the due day. This spec used to pin the fault
 * itself (a tick at 02:00Z on the 28th gives a New York business the 27th).
 * The schedule math is server-local and the servers run UTC, so the clock cases need a UTC host (CI, or TZ=UTC locally).
 */
jest.mock("../common/db-locks", () => ({
  withAdvisoryLock: async (_opts: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  }),
  LockTimeoutError: class extends Error {},
  LockUnavailableError: class extends Error {},
}));

import { Test } from "@nestjs/testing";
import { RecurringInvoicesService } from "./recurring-invoices.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { InvoicesService } from "../invoices/invoices.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { NotificationsService } from "../notifications/notifications.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { EntitlementsService } from "../billing/entitlements.service";
import { startOfCalendarDay } from "../common/calendar-date";
import { resumeSchedulesOnRestore } from "./recurring-schedule";

// A tier-3 customer; the product's tier-3 price (8.00) differs from what the template agreed (10.00).
const LIVE_PRODUCTS = [
  {
    id: "p-cola",
    unitsPerBox: null,
    isActive: true,
    pricePerUnit: "10.00",
    priceTier3: "8.00",
  },
];
const template = {
  id: "ri-1",
  customerId: "cust-tier3",
  customer: { id: "cust-tier3", pricingTier: 3 },
  frequency: "MONTHLY",
  dayOfMonth: 1,
  discount: 0,
  shippingFee: 0,
  notes: null,
  terms: null,
  autoSend: false,
  nextRunAt: new Date("2026-07-01"),
  items: [
    {
      description: "Cola",
      productId: "p-cola",
      qty: 2,
      unitPrice: "10.00",
      discount: 0,
      taxRate: 0,
      unitLabel: null,
    },
    {
      description: "Delivery fee",
      productId: null,
      qty: 1,
      unitPrice: "5.00",
      discount: 0,
      taxRate: 0,
      unitLabel: null,
    },
  ],
};

describe("B325: a recurring invoice is dated by InvoicesService.create, on the day its schedule names", () => {
  let service: RecurringInvoicesService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let invoices: { create: jest.Mock };
  let restrictions: { assertLinesSellable: jest.Mock; checkLinesSellable: jest.Mock };

  beforeEach(async () => {
    prisma = createMockPrisma();
    invoices = { create: jest.fn().mockResolvedValue({ id: "inv-1" }) };
    restrictions = {
      assertLinesSellable: jest.fn().mockResolvedValue(undefined),
      checkLinesSellable: jest.fn().mockResolvedValue({ outcome: "ALLOW", reasons: [] }),
    };
    const mod = await Test.createTestingModule({
      providers: [
        RecurringInvoicesService,
        { provide: EntitlementsService, useValue: {} },
        { provide: PrismaService, useValue: prisma },
        {
          provide: TenantContextService,
          useValue: { run: (_id: string, fn: () => Promise<unknown>) => fn() },
        },
        { provide: InvoicesService, useValue: invoices },
        { provide: SellingRestrictionsService, useValue: restrictions },
        { provide: NotificationsService, useValue: { sendToUser: jest.fn().mockResolvedValue(1) } },
      ],
    }).compile();
    service = mod.get(RecurringInvoicesService);
    prisma.invoice.update.mockResolvedValue({ id: "inv-1" });
    prisma.recurringInvoice.update.mockResolvedValue({ id: "ri-1" });
    prisma.recurringInvoice.updateMany.mockResolvedValue({ count: 1 });
    prisma.product.findMany.mockResolvedValue(LIVE_PRODUCTS);
  });

  afterEach(() => jest.useRealTimers());

  const clock = (iso: string) =>
    jest.useFakeTimers({
      now: new Date(iso),
      doNotFake: ["setTimeout", "setInterval", "setImmediate", "nextTick", "queueMicrotask"],
    });

  it("the generated invoice carries no issueDate of its own", async () => {
    clock("2026-10-28T10:00:00Z");
    await (service as any).generateInvoiceFromTemplate(template);
    expect(invoices.create.mock.calls[0][0]).not.toHaveProperty("issueDate");
  });

  const onUtcHost = new Date(2027, 0, 1).getTimezoneOffset() === 0 ? describe : describe.skip;
  onUtcHost("W-3063: due when its date has come on the business's own calendar", () => {
    const day = (d: string) => new Date(`${d}T00:00:00.000Z`);
    let row: any;
    let made: string[]; // the issue day of every invoice made

    const setup = (zone: string | null, nextRunAt: string, over: object = {}) => {
      row = { ...template, isActive: true, nextRunAt: day(nextRunAt), ...over };
      made = [];
      prisma.getTenantId.mockReturnValue("t1");
      prisma.tenant.findMany.mockResolvedValue([{ id: "t1" }]);
      prisma.tenantConfig.findUnique.mockResolvedValue({ timezone: zone });
      prisma.recurringInvoice.findUnique.mockImplementation(async () => ({ ...row }));
      prisma.recurringInvoice.findMany.mockImplementation(async (a: any) =>
        row.isActive && row.nextRunAt <= a.where.nextRunAt.lte ? [{ ...row }] : [],
      );
      prisma.recurringInvoice.updateMany.mockImplementation(async (a: any) => {
        const w = a.where;
        if (w.nextRunAt && w.nextRunAt.getTime() !== row.nextRunAt.getTime()) return { count: 0 };
        if (w.isActive !== undefined && w.isActive !== row.isActive) return { count: 0 };
        Object.assign(row, a.data);
        return { count: 1 };
      });
      invoices.create.mockImplementation(async () => {
        made.push(startOfCalendarDay(new Date(), zone).toISOString().slice(0, 10));
        return { id: "inv-1" };
      });
    };
    const tick = async (iso: string) => {
      clock(iso);
      await service.generateDueRecurringInvoices();
    };
    const next = () => row.nextRunAt.toISOString().slice(0, 10);

    // both ticks of the due day and the next midnight: one invoice, on the day, never a second
    it.each([
      ["America/New_York", 0],
      ["America/Chicago", 0],
      ["America/Los_Angeles", 0],
      ["Pacific/Honolulu", 0],
      ["Australia/Sydney", 1],
      ["Pacific/Auckland", 1],
      [null, 1],
    ])("%s, due Jan 1: one invoice, dated Jan 1", async (zone, afterMidnight) => {
      setup(zone, "2027-01-01");
      await tick("2026-12-31T10:00:00Z");
      expect(made).toEqual([]);
      await tick("2027-01-01T00:00:00Z");
      expect(made).toEqual(afterMidnight ? ["2027-01-01"] : []); // master: a US zone has ["2026-12-31"]
      await tick("2027-01-01T10:00:00Z");
      await tick("2027-01-02T00:00:00Z");
      expect(made).toEqual(["2027-01-01"]);
      expect(next()).toBe("2027-02-01");
    });

    it("Los Angeles, typed for today at 3 PM: made the same evening, and January 1 is not jumped over", async () => {
      setup("America/Los_Angeles", "2026-12-31");
      await tick("2027-01-01T00:00:00Z");
      expect(made).toEqual(["2026-12-31"]);
      expect(next()).toBe("2027-01-01"); // master: 2027-02-01
      await tick("2027-01-01T10:00:00Z");
      expect(made).toEqual(["2026-12-31", "2027-01-01"]);
      expect(next()).toBe("2027-02-01");
    });

    it("made at 00:00 before the release (its date has moved on): not made again at 10:00", async () => {
      setup("America/New_York", "2027-02-01");
      await tick("2027-01-01T10:00:00Z");
      expect(made).toEqual([]);
    });

    it("the 10:00 tick was down: the next 00:00 makes it, dated the due day", async () => {
      setup("America/Chicago", "2027-01-01");
      await tick("2027-01-02T00:00:00Z");
      expect(made).toEqual(["2027-01-01"]);
      expect(next()).toBe("2027-02-01");
    });

    it("a failed run is given back and the next tick makes it", async () => {
      setup("America/New_York", "2027-01-01");
      invoices.create.mockRejectedValueOnce(new Error("db down"));
      await tick("2027-01-01T10:00:00Z");
      expect([made, next()]).toEqual([[], "2027-01-01"]);
      await tick("2027-01-02T00:00:00Z");
      expect(made).toEqual(["2027-01-01"]);
    });

    // every tick over 14 months: each scheduled day has exactly one invoice, dated that day
    it.each([
      ["WEEKLY", { dayOfWeek: 1 }, "2027-01-04", 7],
      ["BIWEEKLY", { dayOfWeek: 1 }, "2027-01-04", 14],
      ["MONTHLY", { dayOfMonth: 31 }, "2027-01-31", 0],
    ])(
      "New York and Sydney, %s: no cycle skipped, none twice",
      async (frequency, on, first, step) => {
        const want: string[] = [];
        for (let i = 0; ; i++) {
          const d = step
            ? new Date(day(first).getTime() + i * step * 86_400_000)
            : new Date(Date.UTC(2027, i + 1, 0)); // the last day of each month
          if (d >= day("2028-03-01")) break;
          want.push(d.toISOString().slice(0, 10));
        }
        for (const zone of ["America/New_York", "Australia/Sydney"]) {
          setup(zone, first, { frequency, ...on });
          for (
            let t = day("2027-01-01").getTime();
            t < day("2028-03-01").getTime();
            t += 86_400_000
          ) {
            await tick(new Date(t).toISOString());
            await tick(new Date(t + 36_000_000).toISOString());
          }
          expect(made).toEqual(want);
        }
      },
    );

    it.each([
      [
        "America/Chicago",
        "Dec 31 at 7 PM, due Jan 1",
        "2027-01-01",
        "2027-01-01T01:00:00Z",
        "2027-01-01",
      ], // master: Feb 1
      [
        "America/Chicago",
        "Jan 1 before the 10:00 run, due Jan 1",
        "2027-01-01",
        "2027-01-01T09:00:00Z",
        "2027-01-01",
      ],
      [
        "America/Chicago",
        "Jan 1 after the run, due Jan 1: missed",
        "2027-01-01",
        "2027-01-01T11:00:00Z",
        "2027-02-01",
      ],
      [
        "America/Chicago",
        "Dec 31 at 7 PM, due Dec 1: missed",
        "2026-12-01",
        "2027-01-01T01:00:00Z",
        "2027-01-01",
      ],
      [
        "America/Chicago",
        "Jan 1 before the run, due Dec 1: missed",
        "2026-12-01",
        "2027-01-01T09:00:00Z",
        "2027-01-01",
      ],
      [
        "Australia/Sydney",
        "Jan 1 at 8 AM, due Dec 1: missed",
        "2026-12-01",
        "2026-12-31T21:00:00Z",
        "2027-01-01",
      ],
      [
        "Australia/Sydney",
        "Jan 1 at noon, due Jan 1: missed",
        "2027-01-01",
        "2027-01-01T01:00:00Z",
        "2027-02-01",
      ],
    ])("%s, resumed or its customer restored %s", async (zone, _when, due, now, expected) => {
      setup(zone, due, { isActive: false });
      clock(now);
      await service.activate("ri-1", "u1");
      expect([row.isActive, next()]).toEqual([true, expected]);

      setup(zone, due);
      const customer = { id: "c1", tenantId: "t1", deletedAt: day("2026-11-20") };
      await resumeSchedulesOnRestore(prisma, customer, "u1", new Date(now));
      expect(next()).toBe(expected);
    });

    it("New York, suspended by a selling restriction on the evening of Dec 31: resumes on Jan 1", async () => {
      setup("America/New_York", "2026-12-31");
      prisma.recurringInvoice.update.mockImplementation(async (a: any) =>
        Object.assign(row, a.data),
      );
      restrictions.checkLinesSellable.mockResolvedValueOnce({
        outcome: "BLOCK",
        reasons: [{ productId: "p-cola", productName: "Cola", ruleId: "r1" }],
      });
      await tick("2027-01-01T00:00:00Z");
      expect(made).toEqual([]);
      expect([row.isActive, next()]).toEqual([false, "2027-01-01"]); // master: 2027-02-01
    });
  });
});
