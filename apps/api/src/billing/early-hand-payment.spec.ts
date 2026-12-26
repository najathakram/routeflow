/**
 * W-3061: a subscription payment recorded by hand before the paid time ends starts when it ends, or takes the place of
 * the last one. The real activation, invoice issuer and card planner on tables in memory (testing/hand-payments.ts).
 * $99 a month, times in UTC.
 */
jest.mock("../common/db-locks", () => ({
  withAdvisoryLock: async (_opts: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  }),
}));

import { handPayments } from "../testing/hand-payments";
import * as inclusion from "./addon-inclusion";
import { readCatchupMarkers } from "./catchup-markers";
import { paidEndFrom } from "./catchup-plan";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { laterPaymentsStop } = require("../../scripts/lib/billing-correct-activation-core.cjs");

afterEach(() => jest.useRealTimers());

const replace = { replaceLast: true };
/** The request of a page from before the tick box. */
const old = { lastPaymentId: undefined };
const NEW_YEAR_2028 = "2028-01-20T15:00:00.000Z";
const FEB_19 = "2027-02-19T15:00:00.000Z";

/** Paid through January 20: 30 days recorded on December 21. */
async function paidThroughJan20() {
  const b = handPayments();
  await b.pay("2026-12-21T15:00:00Z", 30);
  return b;
}
const starts = (xs: { periodStart: Date }[]) => xs.map((x) => x.periodStart.toISOString()).sort();
const open = (b: ReturnType<typeof handPayments>) =>
  starts(b.invoices.filter((i) => i.status === "OPEN") as any);

/** What the Billing tab reads. */
const preview = async (b: ReturnType<typeof handPayments>) => {
  b.service.platformPricingService = { resolveTenantPricing: async () => null };
  return (await b.service.getTenantPricing("t-acme")).handPayments;
};

/** What billing-correct-activation.mjs writes for a payment that never happened. */
const voided = (b: ReturnType<typeof handPayments>, voidsMarkerId: string) =>
  b.audits.push({
    id: `void-${voidsMarkerId}`,
    tenantId: "t-acme",
    entityType: "tenant",
    createdAt: new Date(),
    action: "TENANT_MANUAL_ACTIVATION_COVERAGE_VOID",
    meta: { voidsMarkerId, reason: "bounced" },
  });

describe("a payment recorded before the paid time ends", () => {
  it.each([
    [30, FEB_19],
    [90, "2027-04-20T15:00:00.000Z"],
    [365, NEW_YEAR_2028],
  ])("adds its %i days at the end", async (days, end) => {
    const b = await paidThroughJan20();
    await b.pay("2027-01-10T11:00:00Z", days);
    expect(b.period()).toEqual(["2027-01-20T15:00:00.000Z", end]);
    expect(b.markers()[1].meta).toMatchObject({ periodEnd: end, replaces: null });
  });

  it("two on one day both count", async () => {
    const b = await paidThroughJan20();
    await b.pay("2027-01-10T11:00:00Z", 30);
    await b.pay("2027-01-10T11:05:00Z", 30);
    expect(b.period()[1]).toBe("2027-03-21T15:00:00.000Z");
    b.at("2027-01-10T12:00:00Z");
    expect(b.card()).toMatchObject({ paidThrough: "2027-03-21T15:00:00.000Z" });
  });

  it("two people at the same moment: the one that waited for the other starts where that one ends", async () => {
    const b = handPayments();
    const lock = b.db.$queryRaw;
    b.db.$queryRaw = async () => {
      b.db.$queryRaw = lock;
      await b.pay("2027-01-10T11:00:00.050Z", 30, { paymentRef: "first" });
      return lock();
    };
    await b.pay("2027-01-10T11:00:00Z", 30, { paymentRef: "waited", lastPaymentId: null });
    expect(b.period()).toEqual(["2027-02-09T11:00:00.050Z", "2027-03-11T11:00:00.050Z"]);
  });

  it.each(["2027-01-25T14:00:00Z", "2027-02-01T14:00:00Z"])(
    "recorded %s, a day off the 1st or not, it starts at the unrounded end",
    async (at) => {
      const b = handPayments();
      await b.pay("2027-01-03T11:00:00Z", 30);
      await b.pay(at, 30);
      expect(b.period()[1]).toBe("2027-03-04T11:00:00.000Z");
    },
  );

  it("nothing covered: it starts today", async () => {
    const b = await paidThroughJan20();
    await b.pay("2027-01-25T09:00:00Z", 30);
    expect(b.period()[0]).toBe("2027-01-25T09:00:00.000Z");
  });

  it("a paid December and 90 days on January 1: no invoice before April", async () => {
    const b = handPayments();
    b.invoice("2026-12-01T12:00:00Z", "2027-01-01T12:00:00Z", "PAID");
    await b.pay("2027-01-01T10:00:00Z", 90);
    await b.nightsUntil("2027-03-15T00:00:00Z");
    expect(b.invoices).toHaveLength(1);
    await b.nightsUntil("2027-04-02T00:00:00Z");
    expect(b.invoices.slice(1).map((i) => i.periodStart.toISOString())).toEqual([
      "2027-04-01T12:00:00.000Z",
    ]);
  });

  it("300 days left and 90 more: the next invoice is for the rest of February", async () => {
    const b = handPayments();
    await b.pay("2027-01-10T15:00:00Z", 300);
    await b.pay("2027-01-10T15:30:00Z", 90);
    await b.nightsUntil("2028-02-01T00:00:00Z");
    expect(b.invoices.map((i) => i.amount)).toEqual([88.33]);
  });

  it("thirteen payments of 30 days are never billed as thirteen months or a year", async () => {
    const b = handPayments();
    for (let i = 0; i < 13; i++) await b.pay(`2027-01-10T15:${10 + i}:00Z`, 30);
    expect(b.period()[1]).toBe("2028-02-04T15:10:00.000Z");
    await b.nightsUntil("2028-02-01T00:00:00Z");
    expect(b.invoices.map((i) => i.amount)).toEqual([88.31]);
  });

  it("an open January invoice: the second period follows the first", async () => {
    const b = handPayments();
    const january = b.invoice("2027-01-01T12:00:00Z", "2027-02-01T12:00:00Z");
    await b.pay("2027-01-10T11:00:00Z", 30);
    await b.pay("2027-01-10T11:05:00Z", 30);
    expect(b.period()).toEqual(["2027-01-31T12:00:00.000Z", "2027-03-02T12:00:00.000Z"]);
    // neither payment covers all of January; both together do
    expect(january.status).toBe("VOID");
  });

  it("a paid February after the open January: what was accepted stays accepted", async () => {
    const b = handPayments();
    b.invoice("2027-01-01T12:00:00Z", "2027-02-01T12:00:00Z");
    b.invoice("2027-02-01T12:00:00Z", "2027-03-01T12:00:00Z", "PAID");
    await b.pay("2027-01-10T11:00:00Z", 28);
    await b.pay("2027-01-10T11:05:00Z", 30, { paymentRef: "2" });
    expect(b.markers()).toHaveLength(2);
  });

  it("a trial's days left count, then the next payment follows", async () => {
    const b = handPayments({ trialEndsAt: "2027-01-20T15:00:00Z" });
    await b.pay("2027-01-10T11:00:00Z", 30);
    expect(b.period()).toEqual(["2027-01-20T15:00:00.000Z", FEB_19]);
    await b.pay("2027-01-10T11:05:00Z", 30);
    expect(b.period()[1]).toBe("2027-03-21T15:00:00.000Z");
  });

  it("no id (an older page, or New business, whose row has an end date nobody was offered): it starts today", async () => {
    const b = handPayments({ trialEndsAt: "2027-01-20T15:00:00Z" });
    await b.pay("2027-01-10T11:00:00Z", 30, { lastPaymentId: undefined });
    expect(b.period()[0]).toBe("2027-01-10T11:00:00.000Z");
  });

  it("an earlier payment and this one together close an invoice", async () => {
    const b = handPayments();
    await b.pay("2027-01-10T11:00:00Z", 30);
    const february = b.invoice("2027-02-01T12:00:00Z", "2027-03-01T12:00:00Z");
    await b.pay("2027-02-05T11:00:00Z", 30);
    expect(b.period()).toEqual(["2027-02-09T11:00:00.000Z", "2027-03-11T11:00:00.000Z"]);
    expect(february.status).toBe("VOID");
  });

  it("a lower package with it: the add-ons it no longer includes are owed from today, not from January 20", async () => {
    const b = await paidThroughJan20();
    const owed = jest
      .spyOn(inclusion, "repriceAddonsLeavingInclusionTx")
      .mockResolvedValue({ repriced: [], toBill: [] });
    await b.pay("2027-01-10T15:00:00Z", 30, { plan: "LITE" });
    expect(owed.mock.calls[0][2]).toMatchObject({ dateLabel: "January 10, 2027" });
    owed.mockRestore();
  });

  it("the rest of an open month recorded after its paid days ran out: it is closed, no month stays open", async () => {
    const b = handPayments();
    const january = b.invoice("2027-01-01T12:00:00Z", "2027-02-01T12:00:00Z");
    await b.pay("2027-01-05T12:00:00Z", 30); // January 1 to January 31
    b.at("2027-02-10T12:00:00Z");
    expect((await preview(b)).covers[90].add).toMatchObject({
      windowStart: new Date("2027-01-31T12:00:00Z"),
      openAfter: [],
    });
    await b.pay("2027-02-10T12:00:00Z", 90);
    expect(b.period()).toEqual(["2027-01-31T12:00:00.000Z", "2027-05-01T12:00:00.000Z"]);
    expect(january.status).toBe("VOID");
  });

  it("the trail row of a payment, written a moment later, is not a second payment", async () => {
    const b = await paidThroughJan20();
    for (const a of b.audits) if (a.action.endsWith("ACTIVATED")) a.meta.periodStart = undefined;
    await b.pay("2027-01-10T11:00:00Z", 30);
    b.at("2027-01-10T12:00:00Z");
    expect(b.card()).toMatchObject({ paidThrough: FEB_19 });
  });
});

describe("a length corrected before the tick box existed", () => {
  /** 365 days typed on January 10, the right 30 recorded five minutes later: rows as they were written then. */
  const corrected = async () => {
    const b = handPayments();
    const row = (at: string, days: number) => {
      const start = new Date(at);
      const periodEnd = new Date(start.getTime() + days * 86_400_000).toISOString();
      const base = { tenantId: "t-acme", entityType: "tenant", createdAt: start };
      const meta = { periodStart: start.toISOString(), periodEnd, billingPeriodDays: days };
      const [m, t] = ["TENANT_MANUAL_ACTIVATION_MARKER", "TENANT_SUBSCRIPTION_ACTIVATED"];
      b.audits.push({ ...base, id: `m${days}`, action: m, meta });
      b.audits.push({ ...base, id: `t${days}`, action: t, meta: { periodEnd } });
    };
    row("2027-01-10T11:00:00Z", 365);
    row("2027-01-10T11:05:00Z", 30);
    return b;
  };

  it("the first payment after the deploy starts after the 30 days and closes the open invoice", async () => {
    const b = await corrected();
    const february = b.invoice("2027-02-01T12:00:00Z", "2027-03-01T12:00:00Z");
    await b.pay("2027-02-05T11:00:00Z", 30);
    expect(b.period()).toEqual(["2027-02-09T11:05:00.000Z", "2027-03-11T11:05:00.000Z"]);
    expect(february.status).toBe("VOID");
  });

  it("the Billing tab and the invoices go by the 30 days", async () => {
    const b = await corrected();
    b.at("2027-01-12T11:00:00Z");
    expect((await preview(b)).covers[30].add.windowStart).toEqual(new Date("2027-02-09T11:05:00Z"));
    const [periodStart, periodEnd] = [b.markers()[1].createdAt, new Date("2027-02-09T11:05:00Z")];
    const create = {
      tenantId: "t-acme",
      status: "ACTIVE",
      cycle: "MONTHLY",
      periodStart,
      periodEnd,
    };
    await b.db.tenantSubscription.upsert({ create, update: {} });
    await b.nightsUntil("2027-02-20T00:00:00Z");
    expect(open(b)[0]).toMatch(/^2027-02-09/);
  });

  it("a card waits for the year, as it did, until the correction script voids it", async () => {
    const b = await corrected();
    await b.pay("2027-02-05T11:00:00Z", 30);
    expect(await b.link()).toBe("2028-02-01T12:00:00.000Z");
    voided(b, "m365");
    expect(await b.link()).toBe("2027-04-01T12:00:00.000Z");
  });

  it("the shorter one is replaced later: the year stays out", async () => {
    const b = await corrected();
    await b.pay("2027-01-12T11:00:00Z", 90, replace);
    await b.pay("2027-01-12T12:00:00Z", 30);
    expect(b.period()[1]).toBe("2027-05-10T11:05:00.000Z");
  });

  it("an operator who restored the long one keeps it", async () => {
    const b = await corrected();
    b.audits.push({
      id: "r1",
      tenantId: "t-acme",
      entityType: "tenant",
      createdAt: new Date("2027-01-11T11:00:00Z"),
      action: "TENANT_MANUAL_ACTIVATION_COVERAGE_RESTORE",
      meta: { restoresMarkerId: "m365" },
    });
    await b.pay("2027-01-12T12:00:00Z", 30);
    expect(b.period()[1]).toBe("2028-02-09T11:00:00.000Z");
  });
});

describe("the tick: this replaces the last payment", () => {
  it.each(["2027-01-10T11:05:00Z", "2027-01-11T11:00:00Z"])(
    "365 replaced by 30 at %s ends February 19, for the card too",
    async (at) => {
      const b = await paidThroughJan20();
      await b.pay("2027-01-10T11:00:00Z", 365);
      await b.pay(at, 30, { ...replace, by: "sa-2" });
      expect(b.period()).toEqual(["2027-01-20T15:00:00.000Z", FEB_19]);
      expect(b.card()).toMatchObject({
        paidThrough: FEB_19,
        firstCharge: "2027-03-01T12:00:00.000Z",
      });
      // nothing is deleted: the old row is as it was, a new one says who and when
      const [, old] = b.markers();
      expect(old.meta).toMatchObject({ periodEnd: NEW_YEAR_2028, billingPeriodDays: 365 });
      expect(
        b.audits.find((a) => a.action === "TENANT_MANUAL_ACTIVATION_COVERAGE_VOID"),
      ).toMatchObject({
        userId: "sa-2",
        createdAt: new Date(at),
        meta: { voidsMarkerId: old.id, actor: "sa-2" },
      });
      await b.pay("2027-01-12T11:00:00Z", 30);
      expect(b.period()[1]).toBe("2027-03-21T15:00:00.000Z");
    },
  );

  it("30 replaced by 30 within ten minutes: the card pays from February 19", async () => {
    const b = await paidThroughJan20();
    await b.pay("2027-01-10T11:00:00Z", 30);
    await b.pay("2027-01-10T11:08:00Z", 30, { ...replace, paymentRef: "right" });
    b.at("2027-02-10T11:00:00Z");
    expect(b.card()).toMatchObject({ paidThrough: FEB_19, chargedNow: 34.92 });
  });

  it("replaced twice, by two people: one payment counts", async () => {
    const b = await paidThroughJan20();
    await b.pay("2027-01-10T11:00:00Z", 365);
    await b.pay("2027-01-10T11:05:00Z", 90, replace);
    await b.pay("2027-01-10T11:10:00Z", 30, { ...replace, by: "sa-2" });
    expect(b.period()[1]).toBe(FEB_19);
    expect(b.card()).toMatchObject({ paidThrough: FEB_19 });
  });

  it("365 ticked to 90 with an older invoice open again: never 2028", async () => {
    const b = handPayments();
    const april = b.invoice("2027-04-01T12:00:00Z", "2027-05-01T12:00:00Z");
    await b.pay("2027-04-11T11:00:00Z", 365);
    expect(april.status).toBe("VOID");
    await b.pay("2027-04-12T11:00:00Z", 90, replace);
    expect(b.period()).toEqual(["2027-04-01T12:00:00.000Z", "2027-06-30T12:00:00.000Z"]);
    expect(april.status).toBe("VOID");
  });

  it("an open January, 30 ticked to 90: January 1 to April 1, the invoice closed", async () => {
    const b = handPayments();
    const january = b.invoice("2027-01-01T12:00:00Z", "2027-02-01T12:00:00Z");
    await b.pay("2027-01-10T11:00:00Z", 30);
    expect(january.status).toBe("OPEN");
    await b.pay("2027-01-10T11:05:00Z", 90, replace);
    expect(b.period()).toEqual(["2027-01-01T12:00:00.000Z", "2027-04-01T12:00:00.000Z"]);
    expect(january.status).toBe("VOID");
  });

  it("90 ticked to 30 with April and May open: May is owed again", async () => {
    const b = handPayments();
    const april = b.invoice("2027-04-01T12:00:00Z", "2027-05-01T12:00:00Z");
    const may = b.invoice("2027-05-01T12:00:00Z", "2027-06-01T12:00:00Z");
    await b.pay("2027-04-26T11:00:00Z", 90);
    expect([april.status, may.status]).toEqual(["VOID", "VOID"]);
    await b.pay("2027-04-26T11:05:00Z", 30, replace);
    expect([april.status, may.status]).toEqual(["VOID", "OPEN"]);
    expect(may).toMatchObject({ amount: 99, voidedAt: null, voidReason: null });
  });

  it("a paid invoice that followed the old payment moves the added days behind it", async () => {
    const b = handPayments();
    await b.pay("2027-01-02T12:00:00Z", 30);
    b.invoice("2027-02-01T12:00:00Z", "2027-03-01T12:00:00Z", "PAID");
    await b.pay("2027-02-10T12:00:00Z", 90, replace);
    // January 2 to February 1, the paid February, then the 60 days that were added
    // the row keeps the payment's own length: with the paid month in it, it could read as a yearly plan
    expect(b.period()).toEqual(["2027-01-30T12:00:00.000Z", "2027-04-30T12:00:00.000Z"]);
    expect(b.markers()[1].meta.periodStart).toBe("2027-01-02T12:00:00.000Z");
  });

  it("is accepted for a payment whose time is over", async () => {
    const b = handPayments();
    await b.pay("2027-01-10T11:00:00Z", 365);
    await b.pay("2027-04-10T11:00:00Z", 30, replace);
    expect(b.period()[1]).toBe("2027-02-09T11:00:00.000Z");
  });

  it("the payment is no longer the last one: nothing is recorded, both are named", async () => {
    const b = await paidThroughJan20();
    await b.pay("2027-01-10T11:00:00Z", 365);
    const seen = { lastPaymentId: b.markers()[1].id };
    await b.pay("2027-01-10T11:05:00Z", 30, replace);
    await b.pay("2027-01-10T11:10:00Z", 30, { paymentRef: "real" });
    await expect(b.pay("2027-01-10T11:20:00Z", 30, { ...replace, ...seen })).rejects.toMatchObject({
      status: 409,
      response: {
        code: "ACTIVATION_LAST_PAYMENT_CHANGED",
        seen: { days: 365, recordedAt: new Date("2027-01-10T11:00:00Z") },
        last: { days: 30, recordedAt: new Date("2027-01-10T11:10:00Z") },
      },
    });
    expect(b.markers()).toHaveLength(4);
    expect(b.period()[1]).toBe("2027-03-21T15:00:00.000Z");
  });

  it("pressed twice, it is recorded once", async () => {
    const b = await paidThroughJan20();
    await b.pay("2027-01-10T11:00:00Z", 365);
    const tick = { ...replace, lastPaymentId: b.markers()[1].id };
    await b.pay("2027-01-10T11:05:00Z", 30, tick);
    expect(await b.pay("2027-01-10T11:05:02Z", 30, tick)).toMatchObject({ repeated: true });
    expect(b.markers()).toHaveLength(3);
  });
});

describe("round 2: an older month left open", () => {
  /** April, May and June open on June 10; 90 days typed by mistake, 30 in their place. */
  const june10 = async () => {
    const b = handPayments();
    const months = ["04", "05", "06"].map((m) =>
      b.invoice(`2027-${m}-01T12:00:00Z`, `2027-0${+m + 1}-01T12:00:00Z`),
    );
    await b.pay("2027-06-10T10:00:00Z", 90);
    await b.pay("2027-06-10T10:05:00Z", 30, replace);
    expect(months.map((i) => i.status)).toEqual(["VOID", "OPEN", "OPEN"]);
    return { b, months };
  };

  it.each([
    [30, "2027-06-01", "2027-07-01", ["VOID", "OPEN", "VOID"]],
    [90, "2027-05-01", "2027-07-30", ["VOID", "VOID", "VOID"]],
    [180, "2027-05-01", "2027-10-28", ["VOID", "VOID", "VOID"]],
    [365, "2027-05-01", "2028-04-30", ["VOID", "VOID", "VOID"]],
  ])("June 10, after the box, a real %i days: recorded from %s", async (days, from, to, after) => {
    const { b, months } = await june10();
    await b.pay("2027-06-10T10:30:00Z", days, { paymentRef: "real" });
    expect(b.period().map((d) => d.slice(0, 10))).toEqual([from, to]);
    expect(months.map((i) => i.status)).toEqual(after);
  });

  it("what the page says before Record: June is covered, May stays open", async () => {
    const { b } = await june10();
    expect((await preview(b)).covers[30].add).toMatchObject({
      windowStart: new Date("2027-06-01T12:00:00Z"),
      windowEnd: new Date("2027-07-01T12:00:00Z"),
      openAfter: [{ periodStart: new Date("2027-05-01T12:00:00Z") }],
    });
  });

  it("January open, 30 days on March 10: the page and the record say March 10, not January", async () => {
    const b = handPayments();
    const january = b.invoice("2027-01-01T12:00:00Z", "2027-02-01T12:00:00Z");
    b.at("2027-03-10T10:00:00Z");
    const { add } = (await preview(b)).covers[30];
    await b.pay("2027-03-10T10:00:00Z", 30);
    expect(b.period()).toEqual(["2027-03-10T10:00:00.000Z", "2027-04-09T10:00:00.000Z"]);
    expect([add.windowStart, add.windowEnd].map((d) => d.toISOString())).toEqual(b.period());
    expect([january.status, add.openAfter.length]).toEqual(["OPEN", 1]);
  });

  it("a later payment covers April: 365 days don't run over it, March stays open", async () => {
    const b = handPayments();
    b.invoice("2027-03-11T12:00:00Z", "2027-04-01T12:00:00Z");
    b.invoice("2027-04-01T12:00:00Z", "2027-05-01T12:00:00Z");
    await b.pay("2027-04-15T12:00:00Z", 30);
    await b.pay("2027-04-18T12:00:00Z", 365);
    expect(b.markers().map((m) => m.meta.periodStart.slice(0, 10))).toEqual([
      "2027-04-01",
      "2027-05-01",
    ]);
    expect(open(b)).toEqual(["2027-03-11T12:00:00.000Z"]);
  });

  it("two payments on January 26, the paid February ahead: no day is paid twice", async () => {
    const b = handPayments();
    b.invoice("2027-02-01T12:00:00Z", "2027-03-01T12:00:00Z");
    await b.pay("2027-01-26T12:00:00Z", 30); // February 1 to March 3
    await b.pay("2027-01-26T12:05:00Z", 30, { paymentRef: "2" });
    // five days and 23:55 hours before February, the rest behind March 3
    expect(b.markers()[1].meta).toMatchObject({
      periodStart: "2027-01-26T12:05:00.000Z",
      periodEnd: "2027-03-27T12:05:00.000Z",
    });
  });

  it("no month fits and a paid one is ahead: from today, its days behind the paid month", async () => {
    const b = handPayments();
    b.invoice("2027-01-01T12:00:00Z", "2027-02-01T12:00:00Z");
    b.invoice("2027-02-01T12:00:00Z", "2027-03-01T12:00:00Z", "PAID");
    await b.pay("2027-01-22T12:00:00Z", 90);
    // ten days of January, February was paid, then the other 80
    expect(b.markers()[0].meta).toMatchObject({
      periodStart: "2027-01-22T12:00:00.000Z",
      periodEnd: "2027-05-20T12:00:00.000Z",
    });
  });

  it("a card checkout is open: the page says why nothing can be recorded, in the words Record answers", async () => {
    const b = await paidThroughJan20();
    b.subs[0].catchupState = "SESSION_OPEN";
    const { refused } = await preview(b);
    expect(refused).toMatch(/^A card checkout is open/);
    await expect(b.pay("2027-01-10T11:00:00Z", 30)).rejects.toThrow(refused);
  });

  it.each([
    ["2027-09-29T23:32:00Z", 90],
    ["2027-09-29T23:37:00Z", 30],
  ])("history 117: at %s, %i days are recorded", async (at, days) => {
    const b = handPayments();
    await b.pay("2027-04-22T12:00:00Z", 30);
    await b.nightsUntil("2027-07-23T12:00:00Z");
    await b.pay("2027-07-23T12:00:00Z", 90); // May 22 to August 20, three invoices closed
    await b.nightsUntil("2027-09-14T12:00:00Z");
    b.invoices.find((i) => i.periodStart.toISOString().startsWith("2027-08-20"))!.status = "PAID";
    await b.pay("2027-09-14T12:00:00Z", 30, replace); // it ends June 21: June and July are open again
    await b.nightsUntil(at);
    const { add } = (await preview(b)).covers[days];
    await b.pay(at, days, { paymentRef: "real" });
    expect(add.windowStart.toISOString()).toBe("2027-09-01T12:00:00.000Z");
    expect(b.markers().at(-1)!.meta.periodStart).toBe("2027-09-01T12:00:00.000Z");
    expect(starts(add.openAfter)).toEqual(open(b));
    expect(open(b).map((d) => d.slice(0, 7))).toEqual(
      expect.arrayContaining(["2027-06", "2027-07"]),
    );
  });
});

describe("round 2: a request without an id starts as it always did", () => {
  it("365 typed, then 30: it ends February 9, 2027, and the next payment follows it", async () => {
    const b = handPayments();
    await b.pay("2027-01-10T11:00:00Z", 365, old);
    await b.pay("2027-01-10T11:05:00Z", 30, old);
    expect(b.period()[1]).toBe("2027-02-09T11:05:00.000Z");
    await b.pay("2027-01-12T11:00:00Z", 30, { paymentRef: "2" });
    expect(b.period()[1]).toBe("2027-03-11T11:05:00.000Z");
  });

  it("its record doesn't say how it was meant, so the older rule reads it", async () => {
    const b = await paidThroughJan20();
    await b.pay("2027-01-10T11:00:00Z", 30, old);
    expect(b.markers()[1].meta).not.toHaveProperty("replaces");
    expect(b.markers()[0].meta.replaces).toBeNull();
  });

  it("paid through January 20: 30 days on January 10 end February 9", async () => {
    const b = await paidThroughJan20();
    await b.pay("2027-01-10T11:00:00Z", 30, old);
    expect(b.period()[1]).toBe("2027-02-09T11:00:00.000Z");
  });

  it("the oldest open invoice is too long ago: refused, as it was", async () => {
    const b = handPayments();
    b.invoice("2027-01-01T12:00:00Z", "2027-02-01T12:00:00Z");
    await expect(b.pay("2027-03-10T10:00:00Z", 30, old)).rejects.toMatchObject({
      response: { code: "ACTIVATION_PERIOD_ALREADY_ENDED", minDays: 68 },
    });
  });

  // the dates of end-card-billing.w2917.db.spec.ts, which needs Postgres
  it.each([
    [90, "2027-04-01T12:00:00.000Z"],
    [365, "2028-01-01T12:00:00.000Z"],
  ])(
    "%i days, then 30 the next day: the card still waits for the longer one, %s",
    async (days, first) => {
      const b = handPayments();
      await b.pay("2026-12-23T08:00:00Z", days, old);
      await b.pay("2026-12-24T08:00:00Z", 30, { ...old, paymentRef: "2" });
      expect(b.period()[1]).toBe("2027-01-23T08:00:00.000Z");
      expect(b.card()).toMatchObject({ firstCharge: first });
      expect(await b.link()).toBe(first);
    },
  );

  it("90 days, then 30, and the script voids the 90: only the 30 days count, from the day they were recorded", async () => {
    const b = handPayments();
    await b.pay("2026-12-23T08:00:00Z", 90, old);
    await b.pay("2026-12-24T08:00:00Z", 30, { ...old, paymentRef: "2" });
    voided(b, b.markers()[0].id);
    expect(await b.link()).toBe("2027-02-01T12:00:00.000Z");
  });

  it("a wrong 30 voided, the right 90 recorded five minutes later: April 1", async () => {
    const b = handPayments();
    await b.pay("2026-12-23T08:00:00Z", 30, old);
    voided(b, b.markers()[0].id);
    await b.pay("2026-12-23T08:05:00Z", 90, { ...old, paymentRef: "2" });
    expect(await b.link()).toBe("2027-04-01T12:00:00.000Z");
  });

  it("90 days on January 1 and a real 30 on February 1: a card added February 10 is charged nothing now", async () => {
    const b = handPayments();
    await b.pay("2027-01-01T12:00:00Z", 90, old);
    await b.pay("2027-02-01T12:00:00Z", 30, { ...old, paymentRef: "2" });
    b.at("2027-02-10T12:00:00Z");
    expect(b.card()).toMatchObject({ chargedNow: 0, firstCharge: "2027-04-01T12:00:00.000Z" });
  });
});

it("90 and 30 days: paid through April 22, the card is first charged on May 1", async () => {
  const b = handPayments();
  await b.pay("2026-12-23T08:00:00Z", 90);
  await b.pay("2026-12-24T08:00:00Z", 30, { paymentRef: "2" });
  expect(b.period()[1]).toBe("2027-04-22T08:00:00.000Z");
  expect(await b.link()).toBe("2027-05-01T12:00:00.000Z");
});

/** What the correction script answers for these payments: the text that stops it, or null. */
const stop = (b: ReturnType<typeof handPayments>, ...ids: string[]) =>
  laterPaymentsStop({
    rows: b.audits,
    read: readCatchupMarkers(b.audits as any, true).markers,
    ids,
    paidEnd: (at: Date) => paidEndFrom(at, b.invoices.filter((i) => i.status === "PAID") as any),
  });

type B = ReturnType<typeof handPayments>;
const FEB = ["2027-02-01T12:00:00Z", "2027-03-01T12:00:00Z"] as const;
const paidFor = (b: B) => {
  const m = b.markers().filter((x) => !b.audits.some((a) => a.meta?.voidsMarkerId === x.id));
  return m.map((x) => [x.meta.periodStart, x.meta.periodEnd].map((d) => d.slice(0, 10)).join(" "));
};

describe("round 3: the correction script and a payment that has a later one behind it", () => {
  /** The payments, then the later one's days, what both steps leave as paid, and the two invoices after it. */
  const rows: [string, (b: B) => Promise<unknown>, string, number, string, string[]][] = [
    [
      "90 and 30 days",
      async (b) => {
        await b.pay("2026-12-23T08:00:00Z", 90);
        await b.pay("2026-12-24T08:00:00Z", 30, { paymentRef: "later" });
      },
      "2026-12-24T08:10:00Z",
      30,
      "2026-12-23 2027-01-22",
      ["2027-01-22 2027-02-01", "2027-02-01 2027-03-01"],
    ],
    [
      "February open, 30 and 30 days",
      async (b) => {
        b.invoice(...FEB);
        await b.pay("2027-01-26T12:00:00Z", 30);
        await b.pay("2027-01-26T13:00:00Z", 30, { paymentRef: "later" });
      },
      "2027-01-26T13:10:00Z",
      30,
      "2027-02-01 2027-03-03",
      ["2027-03-03 2027-04-01", "2027-04-01 2027-05-01"],
    ],
    [
      "February open, 90 and 30 days",
      async (b) => {
        b.invoice(...FEB);
        await b.pay("2027-01-26T12:00:00Z", 90);
        await b.pay("2027-01-26T13:00:00Z", 30, { paymentRef: "later" });
      },
      "2027-01-26T13:10:00Z",
      30,
      "2027-02-01 2027-03-03",
      ["2027-03-03 2027-04-01", "2027-04-01 2027-05-01"],
    ],
    [
      "February paid, 30 made 90 with the box, then 90 more", // January 2 to 31 and March 1 to April 29
      async (b) => {
        b.invoice(...FEB, "PAID");
        await b.pay("2027-01-02T12:00:00Z", 30);
        await b.pay("2027-02-10T12:00:00Z", 90, { ...replace, paymentRef: "box" });
        await b.pay("2027-02-11T12:00:00Z", 90, { paymentRef: "later" });
      },
      "2027-02-11T12:10:00Z",
      90,
      "2027-01-02 2027-04-30",
      ["2027-05-01 2027-06-01", "2027-06-01 2027-07-01"],
    ],
  ];

  describe.each(rows)("%s", (_name, setup, today, days, paid, invoices) => {
    it.each([0, 20])("both steps %i days later: every day is billed once", async (wait) => {
      const b = handPayments();
      await setup(b);
      const at = Date.parse(today) + wait * 86_400_000;
      await b.nightsUntil(new Date(at).toISOString());
      const [wrong, later] = b.markers().slice(-2);
      const before = b.invoices.length;
      expect(stop(b, wrong.id)).toContain(`--void-coverage ${later.id} only.`);
      expect(stop(b, later.id)).toBeNull();

      voided(b, later.id);
      expect((await preview(b)).last.id).toBe(wrong.id);
      const tick = { ...replace, lastPaymentId: wrong.id, paymentRef: "later" };
      await b.pay(new Date(at + 60_000).toISOString(), days, tick);
      expect(paidFor(b)).toEqual([paid]);
      expect(b.period()[1].slice(0, 10)).toBe(paid.slice(11));

      await b.nightsUntil(`${invoices[1].slice(0, 10)}T13:00:00Z`);
      expect(
        b.invoices
          .slice(before)
          .map((x) =>
            [x.periodStart, x.periodEnd].map((d) => d.toISOString().slice(0, 10)).join(" "),
          ),
      ).toEqual(expect.arrayContaining(invoices));
      expect(b.invoices.slice(before).filter((x) => x.status === "OPEN")).toHaveLength(2);
    });
  });

  it("names every later payment, and records them again in their order", async () => {
    const b = handPayments();
    await b.pay("2026-12-23T08:00:00Z", 90);
    await b.pay("2026-12-24T08:00:00Z", 30, { paymentRef: "2" });
    await b.pay("2026-12-25T08:00:00Z", 30, { paymentRef: "3" });
    const [a, two, three] = b.markers().map((m) => m.id);
    expect(stop(b, a)!.split("\n").slice(1)).toEqual([
      `  to void       ${a} (recorded 2026-12-23, 90 days, 2026-12-23 to 2027-03-23)`,
      `  later         ${two} (recorded 2026-12-24, 30 days, 2027-03-23 to 2027-04-22)`,
      `  later         ${three} (recorded 2026-12-25, 30 days, 2027-04-22 to 2027-05-22)`,
      `  1. Run this tool with --void-coverage ${two} --void-coverage ${three} only.`,
      `  2. On the Billing tab tick "This replaces the payment recorded ..." (the one of 2026-12-23) and record again ${two}, then without the tick ${three}.`,
      "  Do both steps today.",
    ]);
    expect(stop(b, a, two)).toContain(`and record again ${three}.`);
    expect(stop(b, a, two, three)).toBeNull();
    expect(stop(b, two, three)).toBeNull();
  });

  it.each<[string, (b: B) => Promise<unknown>]>([
    [
      "recorded after the first one ran out",
      (b) => b.pay("2027-06-10T08:00:00Z", 30, { paymentRef: "2" }),
    ],
    [
      "from a page without an id",
      (b) => b.pay("2027-01-10T08:00:00Z", 90, { ...old, paymentRef: "2" }),
    ],
  ])("a later payment %s doesn't stop the void", async (_name, second) => {
    const b = handPayments();
    await b.pay("2026-12-23T08:00:00Z", 90);
    await second(b);
    expect(stop(b, b.markers()[0].id)).toBeNull();
  });

  it("one placed wholly before it, or by the paid months after it, does not stop the void", async () => {
    const b = handPayments();
    b.invoice("2027-03-01T12:00:00Z", "2027-03-31T12:00:00Z");
    await b.pay("2027-01-02T12:00:00Z", 30);
    await b.pay("2027-01-03T12:00:00Z", 30, { paymentRef: "2" });
    expect(paidFor(b)).toEqual(["2027-03-01 2027-03-31", "2027-01-03 2027-02-02"]);
    expect(stop(b, b.markers()[0].id)).toBeNull();

    const c = handPayments();
    await c.pay("2027-01-20T12:00:00Z", 30);
    c.invoice("2027-02-19T12:00:00Z", "2027-06-01T12:00:00Z", "PAID");
    await c.pay("2027-05-10T12:00:00Z", 30, { paymentRef: "2" });
    expect(paidFor(c)[1]).toBe("2027-06-01 2027-07-01");
    expect(stop(c, c.markers()[0].id)).toBeNull();
  });

  it("a year typed before the box, 30 days after it: the year can be voided with a new payment behind the 30", async () => {
    const b = handPayments();
    await b.pay("2027-01-10T11:00:00Z", 365, old);
    await b.pay("2027-01-10T11:05:00Z", 30, { ...old, paymentRef: "2" });
    await b.pay("2027-01-12T11:00:00Z", 30, { paymentRef: "3" });
    const [year, thirty] = b.markers().map((m) => m.id);
    expect(stop(b, year)).toBeNull();
    expect(stop(b, thirty)).toContain("Do both steps today.");
  });

  it("an old record without dates neither stops the void nor breaks it", async () => {
    const b = handPayments();
    await b.pay("2026-12-23T08:00:00Z", 90);
    await b.pay("2026-12-24T08:00:00Z", 30, { paymentRef: "2" });
    b.audits.unshift({ ...b.markers()[0], id: "legacy", meta: null });
    expect(stop(b, "legacy")).toBeNull();
  });

  it("a later payment behind a paid February stops the void of the one before it", async () => {
    const b = handPayments();
    b.invoice(...FEB, "PAID");
    await b.pay("2027-01-02T12:00:00Z", 30);
    await b.pay("2027-01-03T12:00:00Z", 30, { paymentRef: "2" });
    expect(paidFor(b)[1]).toBe("2027-03-01 2027-03-31");
    expect(stop(b, b.markers()[0].id)).toContain("Do both steps today.");
  });

  it("an anchor behind a paid month: the later payment stops the void of the one before that month", async () => {
    const b = handPayments();
    await b.pay("2027-01-20T12:00:00Z", 30); // to February 19
    b.invoice("2027-02-10T12:00:00Z", "2027-03-01T12:00:00Z");
    b.invoice("2027-02-19T12:00:00Z", "2027-04-01T12:00:00Z", "PAID");
    await b.pay("2027-04-10T12:00:00Z", 30, { paymentRef: "2" });
    expect(paidFor(b)[1]).toBe("2027-04-01 2027-05-01");
    expect(stop(b, b.markers()[0].id)).toContain("Do both steps today.");
  });

  /** January to April open on March 28: 90 days close January to March, 30 more close April. */
  const april = async () => {
    const b = handPayments();
    for (const m of [1, 2, 3, 4])
      b.invoice(`2027-0${m}-01T12:00:00Z`, `2027-0${m + 1}-01T12:00:00Z`);
    await b.pay("2027-03-28T12:00:00Z", 90);
    await b.pay("2027-03-28T13:00:00Z", 30, { paymentRef: "later" });
    expect([paidFor(b), open(b)]).toEqual([["2027-01-01 2027-04-01", "2027-04-01 2027-05-01"], []]);
    voided(b, b.markers()[1].id);
    b.at("2027-03-28T13:10:00Z");
    return b;
  };

  it("stopped after step 1: the page says until when it is paid and what is open", async () => {
    const b = await april();
    const { add, replace: box } = (await preview(b)).covers[30];
    expect(add.windowStart).toEqual(new Date("2027-04-01T12:00:00Z")); // paid until then
    expect(add.openAfter).toEqual([]);
    expect(open(b)).toEqual([]);
    expect(starts(box.openAfter).map((d) => d.slice(5, 7))).toEqual(["01", "02", "03", "04"]);
  });

  it("step 2 also opens the invoice the later payment had closed", async () => {
    const b = await april();
    const { replace: box } = (await preview(b)).covers[30];
    const tick = { ...replace, lastPaymentId: b.markers()[0].id, paymentRef: "later" };
    await b.pay("2027-03-28T13:15:00Z", 30, tick);
    expect(paidFor(b)).toEqual(["2027-01-01 2027-01-31"]);
    expect(open(b).map((d) => d.slice(5, 7))).toEqual(["01", "02", "03", "04"]);
    expect(starts(box.openAfter)).toEqual(open(b));
    await b.nightsUntil("2027-05-03T12:00:00Z");
    expect(b.invoices.slice(4).map((x) => x.periodStart.toISOString().slice(0, 10))).toEqual([
      "2027-05-01",
    ]);
  });

  it("an invoice a person voided stays void: May is billed once, April opens", async () => {
    const b = handPayments();
    const [, , , , may] = [1, 2, 3, 4, 5].map((m) =>
      b.invoice(`2027-0${m}-01T12:00:00Z`, `2027-0${m + 1}-01T12:00:00Z`),
    );
    await b.pay("2027-03-28T12:00:00Z", 90);
    await b.pay("2027-03-28T13:00:00Z", 90, { paymentRef: "2" });
    await b.pay("2027-03-28T13:05:00Z", 30, { ...replace, paymentRef: "3" });
    expect(open(b).map((d) => d.slice(5, 7))).toEqual(["05"]);
    Object.assign(may, { status: "VOID", voidReason: "Wrong amount" });
    b.invoice("2027-05-01T12:00:00Z", "2027-06-01T12:00:00Z"); // the corrected one
    voided(b, b.markers()[2].id);
    b.at("2027-04-27T12:00:00Z");
    const { replace: box } = (await preview(b)).covers[30];
    const tick = { ...replace, lastPaymentId: b.markers()[0].id, paymentRef: "4" };
    await b.pay("2027-04-27T12:00:00Z", 30, tick);
    expect(open(b).map((d) => d.slice(5, 7))).toEqual(["01", "02", "03", "04", "05"]);
    expect(starts(box.openAfter)).toEqual(open(b));
    expect(may).toMatchObject({ status: "VOID", voidReason: "Wrong amount" });
  });
});

describe("round 3: the box offers the last payment that still counts", () => {
  const three = async () => {
    const b = handPayments();
    await b.pay("2026-12-23T08:00:00Z", 90, { paymentRef: "1" });
    await b.pay("2026-12-24T08:00:00Z", 30, { paymentRef: "2" });
    await b.pay("2026-12-25T08:00:00Z", 30, { paymentRef: "3" });
    b.at("2026-12-26T08:00:00Z");
    return { b, ids: b.markers().map((m) => m.id) };
  };
  const refusedFor = (last: unknown) => ({
    response: { code: "ACTIVATION_LAST_PAYMENT_CHANGED", last },
  });

  it.each([
    ["none", 0, 2],
    ["the last one", 1, 1],
    ["the last two", 2, 0],
  ])("voided: %s", async (_name, gone, offered) => {
    const { b, ids } = await three();
    for (const id of ids.slice(3 - gone)) voided(b, id);
    const hand = await preview(b);
    expect([hand.last.id, hand.lastPaymentId]).toEqual([ids[offered], ids[2]]);
    await b.pay("2026-12-26T08:00:00Z", 30, { ...replace, lastPaymentId: ids[offered] });
    expect(b.markers().at(-1)!.meta).toMatchObject({
      replaces: ids[offered],
      periodStart: hand.covers[30].replace.windowStart.toISOString(),
    });
    // whatever counts was recorded before it and ends where it starts
    expect(paidFor(b)).toHaveLength(offered + 1);
  });

  it("none left: no box, and a page that still has one is refused", async () => {
    const { b, ids } = await three();
    for (const id of ids) voided(b, id);
    const hand = await preview(b);
    expect([hand.last, hand.covers[30].replace]).toEqual([null, null]);
    await expect(
      b.pay("2026-12-26T08:00:00Z", 30, { ...replace, lastPaymentId: ids[2] }),
    ).rejects.toMatchObject(refusedFor(null));
    await b.pay("2026-12-26T08:00:00Z", 30, { paymentRef: "4" });
    expect(paidFor(b)).toEqual(["2026-12-26 2027-01-25"]);
  });

  it("a payment with one that counts behind it can't be replaced, before or after a void", async () => {
    const { b, ids } = await three();
    const tick = (id: string) =>
      b.pay("2026-12-26T08:00:00Z", 30, { ...replace, lastPaymentId: id });
    for (const id of [ids[0], ids[1]])
      await expect(tick(id)).rejects.toMatchObject(refusedFor({ id: ids[2] }));
    voided(b, ids[2]);
    await expect(tick(ids[0])).rejects.toMatchObject(refusedFor({ id: ids[1] }));
    await expect(tick(ids[2])).rejects.toMatchObject(refusedFor({ id: ids[1] })); // a stale page
    expect(b.markers()).toHaveLength(3);
  });

  it("the box opens nothing that a payment before it closed", async () => {
    const b = handPayments();
    const january = b.invoice("2027-01-01T12:00:00Z", "2027-01-31T12:00:00Z");
    await b.pay("2027-01-10T12:00:00Z", 30, { paymentRef: "1" });
    await b.pay("2027-05-10T12:00:00Z", 90, { paymentRef: "2" });
    b.at("2027-05-10T12:05:00Z");
    expect((await preview(b)).covers[30].replace.openAfter).toEqual([]);
    await b.pay("2027-05-10T12:05:00Z", 30, { ...replace, paymentRef: "3" });
    expect(january.status).toBe("VOID");
  });

  it("two staff at once on the older one: one is recorded, the other is told; a double click counts once", async () => {
    const { b, ids } = await three();
    voided(b, ids[2]);
    const tick = { ...replace, lastPaymentId: ids[1] };
    await b.pay("2026-12-26T08:00:00Z", 60, { ...tick, paymentRef: "A" });
    const [now] = b.markers().slice(-1);
    await expect(
      b.pay("2026-12-26T08:00:00Z", 30, { ...tick, paymentRef: "B", by: "sa-2" }),
    ).rejects.toMatchObject(refusedFor({ id: now.id }));
    const again = await b.pay("2026-12-26T08:09:00Z", 60, { ...tick, paymentRef: "A" });
    expect(again).toMatchObject({ repeated: true, lastPaymentId: now.id });
    expect(b.markers()).toHaveLength(4);
  });

  it("a replacement the script voided, the old payment restored: the same replacement is recorded, not called a repeat", async () => {
    const b = handPayments();
    await b.pay("2026-12-23T08:00:00Z", 90);
    const [old90] = b.markers();
    const tick = { ...replace, lastPaymentId: old90.id, paymentRef: "2" };
    await b.pay("2026-12-23T08:05:00Z", 30, tick);
    b.at("2026-12-24T08:00:00Z");
    voided(b, b.markers()[1].id);
    b.audits.push({
      ...b.audits.at(-1)!,
      id: "restore",
      action: "TENANT_MANUAL_ACTIVATION_COVERAGE_RESTORE",
      meta: { restoresMarkerId: old90.id },
    });
    const again = await b.pay("2026-12-24T08:05:00Z", 30, tick);
    expect(again.repeated).toBeFalsy();
    expect(b.markers()).toHaveLength(3);
  });
});

describe("the same payment recorded twice", () => {
  it.each(["2027-01-10T11:03:00Z", "2027-01-12T11:00:00Z"])(
    "from the page that did not see the first, at %s: already recorded",
    async (at) => {
      const b = await paidThroughJan20();
      const page = { lastPaymentId: b.markers()[0].id, paymentRef: "CHQ-1" };
      await b.pay("2027-01-10T11:00:00Z", 30, page);
      const again = await b.pay(at, 30, page);
      expect(again).toMatchObject({
        repeated: true,
        recordedAt: new Date("2027-01-10T11:00:00Z"),
        lastPaymentId: b.markers()[1].id,
      });
      expect(b.period()[1]).toBe(FEB_19);
      // "Record another one" sends the id it was given
      await b.pay(at, 30, { ...page, lastPaymentId: again.lastPaymentId });
      expect(b.period()[1]).toBe("2027-03-21T15:00:00.000Z");
    },
  );
});

describe("the invoice issuer", () => {
  it("December paid, two payments of 90 on January 1: bills nothing", async () => {
    const b = handPayments();
    b.invoice("2026-12-01T12:00:00Z", "2027-01-01T12:00:00Z", "PAID");
    await b.pay("2027-01-01T10:00:00Z", 90);
    await b.pay("2027-01-01T10:10:00Z", 90);
    await b.nightsUntil("2027-06-15T00:00:00Z");
    expect(b.invoices).toHaveLength(1);
  });

  it("December paid, 90 days that start and end 22 hours after the 1st: bills nothing", async () => {
    const b = handPayments();
    b.invoice("2026-12-01T12:00:00Z", "2027-01-01T12:00:00Z", "PAID");
    await b.pay("2027-01-02T10:00:00Z", 90);
    await b.nightsUntil("2027-03-15T00:00:00Z");
    expect(b.invoices).toHaveLength(1);
  });

  it("90 days on December 20 and 30 on January 1: bills nothing", async () => {
    const b = handPayments();
    await b.pay("2026-12-20T11:00:00Z", 90);
    await b.pay("2027-01-01T11:00:00Z", 30);
    await b.nightsUntil("2027-04-01T00:00:00Z");
    expect(open(b)).toEqual([]);
  });

  it("a period only partly paid is still billed", async () => {
    const b = handPayments();
    await b.pay("2027-01-02T12:00:00Z", 30);
    await b.nightsUntil("2027-01-28T00:00:00Z");
    expect(open(b)).toEqual(["2027-02-01T12:00:00.000Z"]);
  });

  const day = (d: Date) => d.toISOString().slice(0, 10);
  const billedSince = (b: ReturnType<typeof handPayments>, at: string) =>
    b.invoices
      .filter((i) => i.issuedAt > new Date(at))
      .map((i) => [day(i.periodStart), day(i.periodEnd), i.amount]);

  it("a month whose first days are paid by an older payment: only the other days are billed", async () => {
    const b = handPayments();
    b.invoice("2027-02-01T12:00:00Z", "2027-03-01T12:00:00Z");
    await b.pay("2027-01-26T12:00:00Z", 30, old); // February 1 to March 3
    await b.pay("2027-01-26T12:05:00Z", 30, { ...old, paymentRef: "2" }); // January 26 to February 25
    await b.nightsUntil("2027-03-10T00:00:00Z");
    expect(billedSince(b, "2027-01-26T12:05:00Z")).toEqual([["2027-03-03", "2027-04-01", 92.61]]);
  });

  // W-3146: the nightly roll passes over the days between the new end and today, as before the box existed
  it.each([
    [365, "2027-01-10T11:00:00Z", "2027-04-10T11:00:00Z", "2027-05-01"], // February 9 to May 1: 81 days
    [90, "2027-01-10T11:00:00Z", "2027-03-05T11:00:00Z", "2027-04-01"], // February 9 to April 1: 51 days
  ])("%i days of %s made 30 on %s: the next invoice starts %s", async (days, first, tick, next) => {
    const b = handPayments();
    await b.pay(first, days);
    await b.pay(tick, 30, replace);
    await b.nightsUntil("2027-05-02T00:00:00Z");
    expect(billedSince(b, tick)[0]).toEqual([
      next,
      next.replace(/-0(\d)-/, (_, m) => `-0${+m + 1}-`),
      99,
    ]);
  });
});

describe("calendars", () => {
  it.each([
    [
      "the clock change in Chicago and New York",
      "2027-02-20T04:30:00Z",
      "2027-04-21T04:30:00.000Z",
    ],
    ["Sydney, already the next day", "2027-03-20T22:00:00Z", "2027-05-19T22:00:00.000Z"],
    ["the end of a month", "2027-01-31T23:59:00Z", "2027-04-01T23:59:00.000Z"],
    ["a leap day", "2028-01-31T10:00:00Z", "2028-03-31T10:00:00.000Z"],
  ])("%s: 30 and 30 days are 60 days", async (_name, first, end) => {
    const b = handPayments();
    await b.pay(first, 30);
    await b.pay(new Date(Date.parse(first) + 86_400_000).toISOString(), 30, { paymentRef: "2" });
    expect(b.period()[1]).toBe(end);
  });
});

describe("what the Billing tab shows before Record", () => {
  it("the last payment, and the days a new one would cover, added or in its place", async () => {
    const b = await paidThroughJan20();
    await b.pay("2027-01-10T11:00:00Z", 365);
    b.at("2027-01-10T12:00:00Z");
    const p = await preview(b);
    expect(p).toMatchObject({
      lastPaymentId: b.markers()[1].id,
      last: { recordedAt: new Date("2027-01-10T11:00:00Z"), days: 365 },
    });
    expect(p.covers[30].replace.windowEnd.toISOString()).toBe(FEB_19);
    await b.pay("2027-01-10T12:00:00Z", 90);
    const [start, end] = b.period();
    expect(p.covers[90].add).toMatchObject({
      windowStart: new Date(start),
      windowEnd: new Date(end),
      openAfter: [],
    });
  });

  const month = (b: ReturnType<typeof handPayments>, m: number, status?: string) =>
    b.invoice(`2027-0${m}-01T12:00:00Z`, `2027-0${m + 1}-01T12:00:00Z`, status);

  it("March to June open, 90 days typed June 10, made 30 with the box: March, May and June are open after it", async () => {
    const b = handPayments();
    for (const m of [3, 4, 5, 6]) month(b, m);
    await b.pay("2027-06-10T10:00:00Z", 90); // April 1 to June 30: April and May closed
    expect(open(b).map((d) => d.slice(5, 7))).toEqual(["03", "06"]);
    b.at("2027-06-10T10:05:00Z");
    const { replace: box } = (await preview(b)).covers[30];
    await b.pay("2027-06-10T10:05:00Z", 30, replace);
    expect(open(b).map((d) => d.slice(5, 7))).toEqual(["03", "05", "06"]);
    expect(starts(box.openAfter)).toEqual(open(b));
  });

  it("June and July open, 30 days on July 10: July ends a day after them and stays open too", async () => {
    const b = handPayments();
    for (const m of [6, 7]) month(b, m);
    b.at("2027-07-10T10:00:00Z");
    const { add } = (await preview(b)).covers[30];
    await b.pay("2027-07-10T10:00:00Z", 30);
    expect(open(b).map((d) => d.slice(5, 7))).toEqual(["06", "07"]);
    expect(starts(add.openAfter)).toEqual(open(b));
  });

  it("an invoice the old payment closed and someone paid since is not open after the box, nor one voided by hand", async () => {
    const b = handPayments();
    const [, may] = [4, 5, 6].map((m) => month(b, m));
    await b.pay("2027-06-10T10:00:00Z", 90);
    may.status = "PAID";
    month(b, 2, "VOID");
    b.at("2027-06-10T10:05:00Z");
    const { replace: box } = (await preview(b)).covers[30];
    await b.pay("2027-06-10T10:05:00Z", 30, replace);
    expect(open(b).map((d) => d.slice(5, 7))).toEqual(["06"]);
    expect(starts(box.openAfter)).toEqual(open(b));
  });

  it("a payment whose time is over: the days in its place, also when all of them are past", async () => {
    const b = handPayments();
    await b.pay("2027-01-10T11:00:00Z", 365);
    b.at("2027-04-10T11:00:00Z");
    expect((await preview(b)).covers[30].replace).toMatchObject({
      windowStart: new Date("2027-01-10T11:00:00Z"),
      windowEnd: new Date("2027-02-09T11:00:00Z"),
    });
  });

  it("nothing recorded yet: no payment to replace", async () => {
    const b = handPayments();
    b.at("2027-01-10T12:00:00Z");
    expect(await preview(b)).toMatchObject({
      lastPaymentId: null,
      last: null,
      covers: { 30: { replace: null } },
    });
  });
});

it("a voided invoice covers nothing, and reading the payments changes no row", async () => {
  const b = handPayments();
  await b.pay("2027-01-02T12:00:00Z", 365, old);
  await b.pay("2027-01-02T12:05:00Z", 30, { ...old, paymentRef: "2" });
  const rows = JSON.stringify(b.audits);
  readCatchupMarkers(b.audits as any, true);
  expect(JSON.stringify(b.audits)).toBe(rows);

  const c = handPayments();
  await c.pay("2027-01-02T12:00:00Z", 30);
  c.invoice(...FEB, "VOID");
  expect(await c.link()).toBe("2027-02-01T12:00:00.000Z");
});

describe("the business around the payment", () => {
  it("a scheduled move stays, and the first invoice after the paid time is at the new package's price", async () => {
    const b = await paidThroughJan20();
    const move = { downgradeToPlanKey: "LITE", downgradeEffectiveAt: new Date("2027-01-20") };
    Object.assign(b.subs[0], move);
    await b.pay("2027-01-10T11:00:00Z", 30);
    expect(b.subs[0]).toMatchObject(move);
    await b.nightsUntil("2027-02-20T00:00:00Z");
    // February 19 to March 1 at $49, not $99
    expect(b.invoices.map((i) => i.amount)).toEqual([17.28]);
  });

  it("suspended, or set to cancel, with days left: it is active again and the days left still count", async () => {
    const b = await paidThroughJan20();
    b.business.status = "SUSPENDED";
    b.subs[0].cancelAtPeriodEnd = true;
    await b.pay("2027-01-10T11:00:00Z", 30);
    expect(b.business.status).toBe("ACTIVE");
    expect(b.subs[0]).toMatchObject({ cancelAtPeriodEnd: false, periodEnd: new Date(FEB_19) });
  });

  it("a special price: the invoice after the last paid day is at it", async () => {
    const b = handPayments({ monthly: 60 });
    await b.pay("2027-01-10T15:00:00Z", 30);
    await b.pay("2027-01-11T15:00:00Z", 30, { paymentRef: "2" });
    await b.nightsUntil("2027-03-06T00:00:00Z");
    // March 11 to April 1
    expect(b.invoices.map((i) => i.amount)).toEqual([40.4]);
  });
});

/** Payments minutes, weeks or months apart, some put right within the day or later, some invoices paid: 300 seeded histories. */
describe("300 histories", () => {
  const DAY = 86_400_000;
  const random = (seed: number) => () => {
    seed = (Math.imul(seed, 48271) >>> 0) % 2147483647;
    return seed / 2147483647;
  };
  type Span = { periodStart: Date; periodEnd: Date };
  const days = (xs: Span[]) => xs.reduce((s, x) => s + (+x.periodEnd - +x.periodStart) / DAY, 0);
  const union = (xs: Span[]) => {
    let [sum, end] = [0, 0];
    for (const x of [...xs].sort((a, b) => +a.periodStart - +b.periodStart)) {
      sum += Math.max(0, +x.periodEnd - Math.max(+x.periodStart, end)) / DAY;
      end = Math.max(end, +x.periodEnd);
    }
    return sum;
  };

  it("no day is paid or billed twice, and none is left out", async () => {
    const wrong: unknown[] = [];
    for (let seed = 1; seed <= 300; seed++) {
      const r = random(seed * 7919);
      const date = () => new Date(t).toISOString();
      let t = Date.parse("2027-01-01") + Math.floor(r() * 400 * 1440) * 60_000;
      const trialEndsAt = r() < 0.2 ? new Date(t + r() * 14 * DAY).toISOString() : undefined;
      const b = handPayments({ trialEndsAt });
      const counts: number[] = [];
      let late = false;
      for (let i = 0; i < 1 + r() * 3; i++) {
        const soon = r() < 0.4;
        if (i) t += 180_000 + Math.floor(r() * (soon ? 0.9 : 70) * DAY);
        await b.nightsUntil(date(), 4);
        const due = b.invoices.find((x) => x.status === "OPEN" && !x.needsReview);
        if (due && r() < 0.4) due.status = "PAID";
        const replaceLast = counts.length > 0 && r() < (soon ? 0.5 : 0.15);
        late ||= replaceLast && !soon;
        const length = [30, 30, 90, 180, 365][Math.floor(r() * 5)];
        b.at(date());
        const hand = await preview(b);
        expect(hand.last?.id ?? null).toBe(hand.lastPaymentId); // nothing voided by the script: the last one
        const covers = hand.covers[length][replaceLast ? "replace" : "add"];
        // no payment is refused, and the page said before what was recorded
        await b.pay(date(), length, { paymentRef: String(i), replaceLast });
        const { periodStart, periodEnd } = b.markers().at(-1)!.meta;
        expect([covers.windowStart, covers.windowEnd]).toEqual(
          [periodStart, periodEnd].map((d) => new Date(d)),
        );
        expect(starts(covers.openAfter)).toEqual(open(b));
        if (replaceLast) counts.pop();
        counts.push(b.markers().length - 1);
      }
      await b.nightsUntil(new Date(t + 10 * DAY).toISOString(), 4);
      const end = Math.max(t, +b.subs[0].periodEnd);
      if (end > t + 20 * DAY) b.at(new Date(end - 10 * DAY)); // nothing is due in between
      await b.nightsUntil(new Date(end + 40 * DAY).toISOString(), 4);

      const payments = counts.map((i) => b.markers()[i].meta);
      const paid = payments.map((m) => ({
        periodStart: new Date(m.periodStart),
        periodEnd: new Date(m.periodEnd),
      }));
      const invoices = b.invoices.filter((i) => i.status !== "VOID") as unknown as Span[];
      // an open invoice that a payment covers in part waits for a person, as before
      const firm = b.invoices.filter((i) => i.status === "PAID" || !i.needsReview);
      const billed = firm.filter((i) => i.status !== "VOID") as unknown as Span[];
      const bought = payments.reduce((s, m) => s + m.billingPeriodDays, 0);
      const twice = bought + days(billed) - union([...paid, ...billed]);
      const all = [...paid, ...invoices];
      const [from, to] = [
        Math.min(...all.map((x) => +x.periodStart)),
        Math.max(...all.map((x) => +x.periodEnd)),
      ];
      const leftOut = (to - from) / DAY - union(all);
      // an end within a day of the 1st is the 1st: that day (here of two ends at most) is not billed or given back
      // a payment cut short after its new end leaves days to a person (W-3146)
      if (Math.abs(twice) > 1.01 || (leftOut > 2.01 && !late)) wrong.push({ seed, twice, leftOut });
    }
    expect(wrong).toEqual([]);
  }, 60_000);
});
