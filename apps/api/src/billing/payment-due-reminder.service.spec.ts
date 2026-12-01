// `@LeaderCron` wraps every cron tick in a Postgres advisory lock (common/cron-lock.ts). These specs invoke the tick
// directly and have no database, so the lock is a PASS-THROUGH here: it must still call the body.
jest.mock("../common/db-locks", () => ({
  withAdvisoryLock: jest.fn(async (_opts: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  })),
  LockTimeoutError: class extends Error {},
  LockUnavailableError: class extends Error {},
}));

import { readFileSync, existsSync } from "fs";
import { join } from "path";

/**
 * PR-N (card autopay): the job that makes RouteFlow tell a tenant its catch-up is due, so nobody sends links by hand.
 * One leader-only cron tick (`@LeaderCron`, never a bare `@Cron(`) walks the ACTIVE PRODUCTION tenants, asks
 * `PaymentDueService.reminder` (the banner's own planner read) and hands anything due to
 * `BillingNotificationService.notifyPaymentDue`, whose claim log caps it to one email per due period.
 */
const SERVICE_FILE = join(__dirname, "payment-due-reminder.service.ts");

/** Loaded per test so a missing file is a per-test red, not a suite crash. */
function load(): any {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require("./payment-due-reminder.service").PaymentDueReminderService;
}

const PAY = {
  kind: "pay",
  amountCents: 31000,
  periodLabel: "December 2026",
  periodStart: "2026-12-01T12:00:00.000Z",
  pastDue: true,
  payBy: "2026-12-29T12:00:00.000Z",
};
const CARD = {
  kind: "card",
  cardBy: "2026-12-29T12:00:00.000Z",
  chargeStartsOn: "2027-01-01T12:00:00.000Z",
};

function make(
  tenants: { id: string }[],
  reminders: Record<string, unknown>,
  o: { notifyThrowsFor?: string } = {},
) {
  const prisma: any = {
    forSystem: jest.fn((_reason: string, fn: () => unknown) => fn()),
    tenant: { findMany: jest.fn().mockResolvedValue(tenants) },
  };
  const paymentDue = {
    reminder: jest.fn(async (id: string) => {
      const r = reminders[id];
      if (r instanceof Error) throw r;
      return r ?? null;
    }),
  };
  const billingNotification = {
    notifyPaymentDue: jest.fn(async (id: string) => {
      if (id === o.notifyThrowsFor) throw new Error("boom");
      return { status: "sent", recipients: 1 };
    }),
  };
  const Svc = load();
  const svc = new Svc(prisma, paymentDue, billingNotification);
  return { svc, prisma, paymentDue, billingNotification };
}

/** The tick, whatever the builder names it: the one method decorated with @LeaderCron. */
function tickName(): string {
  const src = readFileSync(SERVICE_FILE, "utf8");
  const m = src.match(/@LeaderCron\([^)]*\)\s*\n\s*async\s+(\w+)\s*\(/);
  if (!m)
    throw new Error("no @LeaderCron-decorated async method in payment-due-reminder.service.ts");
  return m[1];
}

describe("PR-N: the payment-due reminder job is a leader-only cron", () => {
  it("REG-PRN-18 the file exists and its tick is @LeaderCron with a billing name, never a bare @Cron(", () => {
    expect(existsSync(SERVICE_FILE)).toBe(true);
    const src = readFileSync(SERVICE_FILE, "utf8");
    expect(src).toMatch(/@LeaderCron\([^,]+,\s*"billing-[a-z-]+\.[A-Za-z0-9]+"\)/);
    expect(src).not.toMatch(/@Cron\(/);
  });

  it("REG-PRN-19 the job is registered in the billing module (a provider nobody lists never ticks)", () => {
    const mod = readFileSync(join(__dirname, "billing.module.ts"), "utf8");
    expect(mod).toMatch(/\bPaymentDueReminderService\b/);
  });
});

describe("PR-N: one tick", () => {
  it("REG-PRN-20 reads only ACTIVE PRODUCTION tenants that are not deleted, under forSystem", async () => {
    const { svc, prisma } = make([], {});
    await svc[tickName()]();
    expect(prisma.forSystem).toHaveBeenCalledTimes(1);
    const where = prisma.tenant.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ class: "PRODUCTION", status: "ACTIVE", deletedAt: null });
  });

  it("REG-PRN-21 a due tenant and a card-needed tenant are each notified with their own reminder; a quiet one is not", async () => {
    const { svc, billingNotification } = make(
      [{ id: "t-pay" }, { id: "t-card" }, { id: "t-quiet" }],
      {
        "t-pay": PAY,
        "t-card": CARD,
      },
    );
    await svc[tickName()]();
    expect(billingNotification.notifyPaymentDue.mock.calls).toEqual([
      ["t-pay", PAY],
      ["t-card", CARD],
    ]);
  });

  it("REG-PRN-22 every tenant in one tick is read at the same instant", async () => {
    const { svc, paymentDue } = make([{ id: "a" }, { id: "b" }], {});
    await svc[tickName()]();
    const [[, nowA], [, nowB]] = paymentDue.reminder.mock.calls as unknown as [string, Date][];
    expect(nowA).toBeInstanceOf(Date);
    expect(nowB).toBe(nowA);
  });

  it("REG-PRN-23 one tenant failing (a planner throw or a send throw) never stops the others", async () => {
    const { svc, billingNotification } = make(
      [{ id: "t-bad-read" }, { id: "t-bad-send" }, { id: "t-ok" }],
      { "t-bad-read": new Error("planner down"), "t-bad-send": PAY, "t-ok": CARD },
      { notifyThrowsFor: "t-bad-send" },
    );
    await expect(svc[tickName()]()).resolves.not.toThrow();
    expect(billingNotification.notifyPaymentDue).toHaveBeenCalledWith("t-ok", CARD);
  });
});
