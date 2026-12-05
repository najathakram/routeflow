import { BillingNotificationService } from "../billing/billing-notification.service";
import { PaymentDueNoticeCron } from "../billing/payment-due-notice.cron";
import type { PaymentDueView, PaymentNoticeFacts } from "../billing/payment-due.service";

/**
 * AUTOPAY-1 PR-N1 spec support: the notice cron and the REAL BillingNotificationService claim path over an in-memory
 * database (the claim keeps Postgres's unique (tenantId, milestone, key)).
 */
export const DEC_9 = new Date("2026-12-09T10:00:00Z");
const DUE: PaymentDueView = {
  due: true,
  pastDue: true,
  amountCents: 9900,
  periodLabel: "December 2026",
  periodStart: "2026-12-01T12:00:00.000Z",
  cardNeeded: false,
  chargeStartsOn: null,
  cardBy: null,
};
export const CARD: Partial<PaymentDueView> = {
  due: false,
  pastDue: false,
  amountCents: 0,
  periodLabel: null,
  periodStart: null,
  cardNeeded: true,
  chargeStartsOn: "2027-01-01T12:00:00.000Z",
  cardBy: "2026-12-29T12:00:00.000Z",
};
export const noticeFacts = (
  o: Partial<Omit<PaymentNoticeFacts, "view">> & { view?: Partial<PaymentDueView> } = {},
): PaymentNoticeFacts => ({
  anchorAt: new Date("2027-01-01T12:00:00Z"),
  termsHoldUntil: new Date("2026-12-29T12:00:00Z"),
  openRfInvoiceCount: 0,
  supersededOpenCount: 0,
  supersededOpenIds: [],
  claimHeld: false,
  // Tier A: an owner-approved billing start written after the date
  billingStartOverrideAt: new Date("2026-11-30T01:00:00Z"),
  ...o,
  view: { ...DUE, ...(o.view ?? {}) },
});

/** PR-N2: the fields of `SubscriptionService.getSubscription()` the plan stages read. */
export interface PlanNoticeSubscription {
  status: string;
  planName: string;
  trialEndsAt: Date | null;
  selfPay?: { eligible: boolean; reason: string; monthly: number | null } | null;
}
/** Default: an ACTIVE business with a card (no plan stage). */
export const planSub = (o: Partial<PlanNoticeSubscription> = {}): PlanNoticeSubscription => ({
  status: "ACTIVE",
  planName: "Growth",
  trialEndsAt: null,
  selfPay: { eligible: false, reason: "live_subscription", monthly: 99 },
  ...o,
});

export function noticeHarness(
  o: {
    tenants?: {
      id: string;
      class?: string;
      status?: string;
      trialEndsAt?: Date | null;
      readOnlyReason?: string | null;
    }[];
    facts?: (tenantId: string, now: Date) => PaymentNoticeFacts | null;
    paymentDue?: { noticeFacts: (id: string, now: Date) => Promise<PaymentNoticeFacts | null> };
    switchValue?: string | Error;
    admins?: { email: string; username: string | null }[];
    delivered?: boolean;
    /** PR-N2: the subscription view the plan stages read (only when there is no catch-up notice). */
    subscription?: (tenantId: string) => PlanNoticeSubscription;
    /** PR-N2: a live Stripe subscription skips the plan stages before the view is read. */
    stripeSubId?: string | null;
    /** PR-N2: A1's `billing.activeNoCardPayNow` switch (default on, so an ACTIVE no-card view is read). */
    activeNoCard?: boolean;
    /** The subscription row per business (card / transfer payer), over `stripeSubId` when given. */
    subRow?: (tenantId: string) => { stripeSubId?: string | null; externalPayment?: boolean };
  } = {},
) {
  const tenants = (o.tenants ?? [{ id: "t1" }]).map((t) => ({
    class: "PRODUCTION",
    status: "ACTIVE",
    deletedAt: null,
    trialEndsAt: null,
    readOnlyReason: null,
    ...t,
  }));
  const claims = new Set<string>();
  const k = (d: { tenantId: string; milestone: string; key: string }) =>
    `${d.tenantId}|${d.milestone}|${d.key}`;
  const prisma: any = {
    $queryRaw: jest.fn(async () => {
      if (o.switchValue instanceof Error) throw o.switchValue;
      return o.switchValue === undefined ? [] : [{ value: o.switchValue }];
    }),
    tenant: {
      findMany: jest.fn(async (a: any) =>
        tenants
          .filter((t) =>
            Object.entries(a.where).every(([f, v]: [string, any]) =>
              v && typeof v === "object" && Array.isArray(v.in)
                ? v.in.includes((t as any)[f])
                : (t as any)[f] === v,
            ),
          )
          .sort((x, y) => x.id.localeCompare(y.id))
          .filter((t) => !a.cursor || t.id > a.cursor.id)
          .slice(0, a.take),
      ),
      findUnique: jest.fn(async () => ({ name: "Acme Retail", slug: "qa-acme" })),
    },
    billingNotificationLog: {
      create: jest.fn(async ({ data }: any) => {
        if (claims.has(k(data))) {
          throw Object.assign(new Error("duplicate key"), { code: "P2002" });
        }
        claims.add(k(data));
      }),
      delete: jest.fn(async ({ where }: any) => claims.delete(k(where.tenantId_milestone_key))),
      findUnique: jest.fn(async ({ where }: any) =>
        claims.has(k(where.tenantId_milestone_key)) ? { id: "claim" } : null,
      ),
      // #4963 M1: the batched read of pause-time self-cancel records (tenantId in, milestone equals)
      findMany: jest.fn(async ({ where }: any) =>
        [...claims]
          .map((c) => c.split("|"))
          .filter(([t, m]) => where.tenantId.in.includes(t) && m === where.milestone)
          .map(([tenantId, , key]) => ({ tenantId, key })),
      ),
    },
    auditLog: { create: jest.fn(async () => ({})) },
    user: {
      findMany: jest.fn(async () => o.admins ?? [{ email: "owner@acme.test", username: "Jamie" }]),
    },
    tenantConfig: { findUnique: jest.fn(async () => ({ timezone: "America/Chicago" })) },
    tenantSubscription: {
      findUnique: jest.fn(async (a: any) =>
        o.subRow ? o.subRow(a.where.tenantId) : { stripeSubId: o.stripeSubId ?? null },
      ),
    },
  };
  const paymentDue = o.paymentDue ?? {
    noticeFacts: jest.fn(async (id: string, now: Date) =>
      (o.facts ?? (() => noticeFacts()))(id, now),
    ),
  };
  const sendPlatform = jest.fn(async (_m: any) => ({ delivered: o.delivered ?? true }));
  const notifications = new BillingNotificationService(prisma, { sendPlatform } as any);
  const subscriptions = {
    getSubscription: jest.fn(async (id: string) => (o.subscription ?? (() => planSub()))(id)),
  };
  const activeNoCard = { isEnabled: jest.fn(async () => o.activeNoCard ?? true) };
  const ownerAlerts = { trialLockUnreadable: jest.fn(async () => undefined) };
  const cron = new PaymentDueNoticeCron(
    prisma,
    paymentDue as any,
    notifications,
    subscriptions as any,
    activeNoCard as any,
    ownerAlerts as any,
  );
  const sent = () => sendPlatform.mock.calls.map((c: any[]) => c[0]);
  return { cron, prisma, claims, sendPlatform, sent, subscriptions, activeNoCard, ownerAlerts };
}
