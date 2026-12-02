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

export function noticeHarness(
  o: {
    tenants?: { id: string; class?: string }[];
    facts?: (tenantId: string, now: Date) => PaymentNoticeFacts | null;
    paymentDue?: { noticeFacts: (id: string, now: Date) => Promise<PaymentNoticeFacts | null> };
    switchValue?: string | Error;
    admins?: { email: string; username: string | null }[];
    delivered?: boolean;
  } = {},
) {
  const tenants = (o.tenants ?? [{ id: "t1" }]).map((t) => ({
    class: "PRODUCTION",
    status: "ACTIVE",
    deletedAt: null,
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
          .filter((t) => Object.entries(a.where).every(([f, v]) => (t as any)[f] === v))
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
    },
    auditLog: { create: jest.fn(async () => ({})) },
    user: {
      findMany: jest.fn(async () => o.admins ?? [{ email: "owner@acme.test", username: "Jamie" }]),
    },
    tenantConfig: { findUnique: jest.fn(async () => ({ timezone: "America/Chicago" })) },
  };
  const paymentDue = o.paymentDue ?? {
    noticeFacts: jest.fn(async (id: string, now: Date) =>
      (o.facts ?? (() => noticeFacts()))(id, now),
    ),
  };
  const sendPlatform = jest.fn(async (_m: any) => ({ delivered: o.delivered ?? true }));
  const notifications = new BillingNotificationService(prisma, { sendPlatform } as any);
  const cron = new PaymentDueNoticeCron(prisma, paymentDue as any, notifications);
  const sent = () => sendPlatform.mock.calls.map((c: any[]) => c[0]);
  return { cron, prisma, claims, sendPlatform, sent };
}
