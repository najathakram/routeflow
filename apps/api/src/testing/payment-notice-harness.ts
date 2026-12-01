import { PaymentDueNoticeCron } from "../billing/payment-due-notice.cron";
import type { PaymentNoticeFacts } from "../billing/payment-due.service";

/** AUTOPAY-1 PR-N1 spec support: the notice cron over an in-memory database (claims keep the real unique key). */
export const DEC_9 = new Date("2026-12-09T10:00:00Z");
export const noticeFacts = (o: Partial<PaymentNoticeFacts> = {}): PaymentNoticeFacts => ({
  kind: "due",
  amountCents: 9900,
  periodLabel: "December 2026",
  anchorAt: new Date("2027-01-01T12:00:00Z"),
  holdUntil: new Date("2026-12-29T12:00:00Z"),
  sessionOpen: false,
  ...o,
});
/** A valid owner billing-start marker written after the Tier A date. */
export const ownerMarker = (tenantId: string, createdAt = "2026-11-30T01:00:00Z") => ({
  tenantId,
  createdAt: new Date(createdAt),
  meta: { billingStart: "2026-12-01T12:00:00.000Z" },
});

type T = { id: string; name?: string; class?: string; status?: string; deletedAt?: Date | null };

export function noticeHarness(
  o: {
    tenants?: T[];
    facts?: (tenantId: string, now: Date) => PaymentNoticeFacts | null;
    paymentDue?: { noticeFacts: (id: string, now: Date) => Promise<PaymentNoticeFacts | null> };
    base?: Record<string, any>;
    switchValue?: string | Error;
    markers?: ReturnType<typeof ownerMarker>[];
    openInvoices?: number;
    admins?: { email: string; username: string | null }[];
    delivered?: boolean;
  } = {},
) {
  const tenants = (o.tenants ?? [{ id: "t1" }]).map((t) => ({
    name: "Acme Retail",
    class: "PRODUCTION",
    status: "ACTIVE",
    deletedAt: null,
    ...t,
  }));
  const claims = new Set<string>();
  const k = (d: { tenantId: string; milestone: string; key: string }) =>
    `${d.tenantId}|${d.milestone}|${d.key}`;
  const prisma: any = {
    ...(o.base ?? {}),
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
    },
    rfInvoice: {
      ...(o.base?.rfInvoice ?? {}),
      count: jest.fn(async (a: any) => (a.where.status === "OPEN" ? (o.openInvoices ?? 0) : 0)),
    },
    billingNotificationLog: {
      create: jest.fn(async ({ data }: any) => {
        if (claims.has(k(data))) throw Object.assign(new Error("duplicate key"), { code: "P2002" });
        claims.add(k(data));
      }),
      delete: jest.fn(async ({ where }: any) => claims.delete(k(where.tenantId_milestone_key))),
    },
    auditLog: {
      findMany: jest.fn(async () => o.markers ?? tenants.map((t) => ownerMarker(t.id))),
      create: jest.fn(async () => ({})),
    },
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
  const sendPlatform = jest.fn(async () => ({ delivered: o.delivered ?? true }));
  const cron = new PaymentDueNoticeCron(prisma, paymentDue as any, { sendPlatform } as any);
  const sent = () => sendPlatform.mock.calls.map((c: any[]) => c[0]);
  return { cron, prisma, claims, sendPlatform, sent };
}
