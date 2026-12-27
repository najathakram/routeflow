import { annualPrice } from "../billing/billing-math";
import {
  effectiveCycle,
  nextBillingWindow,
  snapToBoundary,
} from "../billing/rf-invoice/calendar-windows";
import { coveredFromNow, readCatchupMarkers } from "../billing/catchup-markers";
import { planCatchup, trialEndFor } from "../billing/catchup-plan";
import { RfInvoiceBuilder } from "../billing/rf-invoice/rf-invoice-builder";
import { isStale, RfInvoiceIssuerService } from "../billing/rf-invoice/rf-invoice-issuer.service";
import { PlatformAdminService } from "../platform-admin/platform-admin.service";
import { pinWallClock } from "./pin-clock";

/**
 * One business paid by hand, on tables in memory: the REAL activation, invoice issuer and card planner, with the clock
 * pinned to each step. Prices and the package catalog are fixed ($99 a month). A spec that uses it mocks
 * `common/db-locks` and calls `jest.useRealTimers()` in an `afterEach`.
 */
type Row = Record<string, any>;

const TENANT = "t-acme";
const DAY = 86_400_000;

function test(cur: any, want: any): boolean {
  const num = (v: any) => (v instanceof Date ? v.getTime() : v);
  if (want === null) return cur == null;
  if (typeof want !== "object" || want instanceof Date) return num(cur) === num(want);
  if ("path" in want) return cur?.[want.path[0]] === want.equals;
  return Object.entries(want).every(([op, v]: [string, any]) => {
    if (op === "not") return !test(cur, v);
    if (op === "in") return v.includes(cur);
    if (op === "startsWith") return String(cur).startsWith(v);
    if (cur == null) return false;
    if (op === "lt") return num(cur) < num(v);
    if (op === "lte") return num(cur) <= num(v);
    if (op === "gt") return num(cur) > num(v);
    if (op === "gte") return num(cur) >= num(v);
    throw new Error(`hand-payments: where operator ${op} is not supported`);
  });
}

function table(rows: Row[], prefix: string) {
  const hits = ({ where = {}, orderBy }: Row = {}) => {
    const { AND, OR, ...plain } = where;
    if (OR) throw new Error("hand-payments: OR is not supported");
    const found = rows.filter((r) =>
      [plain, ...(AND ?? [])].every((w: Row) =>
        Object.entries(w).every(([k, v]) => v === undefined || test(r[k], v)),
      ),
    );
    const [[key, dir]] = Object.entries([orderBy ?? {}].flat()[0]).concat([["", ""]]);
    const sign = dir === "desc" ? -1 : 1;
    return key ? found.sort((a, b) => sign * (Number(a[key]) - Number(b[key]))) : found;
  };
  return {
    findFirst: async (a: Row) => hits(a)[0] ?? null,
    findUnique: async (a: Row) => hits(a)[0] ?? null,
    findMany: async (a: Row) => hits(a).map((r) => ({ ...r })),
    create: async ({ data }: Row) => {
      const row = { id: `${prefix}${rows.length + 1}`, createdAt: new Date(), ...data };
      rows.push(row);
      return row;
    },
    updateMany: async ({ data, ...a }: Row) => {
      const found = hits(a);
      for (const r of found) Object.assign(r, data);
      return { count: found.length };
    },
  };
}

export function handPayments(seed: { trialEndsAt?: string; monthly?: number } = {}) {
  const business: Row = {
    id: TENANT,
    slug: "acme",
    name: "Acme",
    plan: "STARTER",
    status: seed.trialEndsAt ? "TRIAL" : "ACTIVE",
    readOnlyReason: null,
    trialEndsAt: seed.trialEndsAt ? new Date(seed.trialEndsAt) : null,
    class: "PRODUCTION",
    deletedAt: null,
    planVersionId: "v1",
    subscription: null,
  };
  const subs: Row[] = [];
  const invoices: Row[] = [];
  const audits: Row[] = [];
  const db: Row = {
    tenant: {
      ...table([business], "t"),
      findUniqueOrThrow: async () => ({
        ...business,
        subscription: subs[0] ? { ...subs[0] } : null, // as read, not as written later
      }),
    },
    tenantSubscription: {
      ...table(subs, "s"),
      upsert: async ({ create, update }: Row) => {
        if (subs[0]) return Object.assign(subs[0], update);
        subs.push({ stripeSubId: null, cancelAtPeriodEnd: false, tenant: business, ...create });
      },
    },
    rfInvoice: table(invoices, "i"),
    auditLog: {
      ...table(audits, "a"),
      // a JSON column keeps no dates
      create: ({ data }: Row) =>
        table(audits, "a").create({
          data: { ...data, meta: JSON.parse(JSON.stringify(data.meta ?? null)) },
        }),
    },
    tenantAddon: { findMany: async () => [] },
    $queryRaw: async () => [{ now: new Date() }],
    $executeRaw: async () => 0,
  };
  db.$transaction = async (fn: (tx: Row) => unknown) => fn(db);

  const definition = { planKey: "STARTER", name: "Starter", monthlyPrice: seed.monthly ?? 99 };
  const lite = { planKey: "LITE", name: "Lite", monthlyPrice: 49 };
  const version = { id: "v1", definitions: [definition, lite], addonSkus: [] };
  const collaborators: Row = {
    planCatalogService: {
      getPublishedVersion: async () => version,
      getVersionForTenant: async () => version,
    },
    planTransition: {
      isEnabled: async () => false,
      transactionOptions: () => undefined,
      invalidateCaches: () => undefined,
    },
    tenantStatusGuard: { invalidate: () => undefined },
    billingEventService: { emit: async () => ({}) },
    mrrService: { priceSubscription: () => 0 },
    // the best-effort trail, a moment after the payment
    auditService: { log: async (data: Row) => db.auditLog.create({ data }) },
  };
  const service: Row = Object.assign(Object.create(PlatformAdminService.prototype), {
    prisma: db,
    ...collaborators,
  });
  const price = { planKey: "STARTER", planName: "Starter", monthly: definition.monthlyPrice };
  const pricing: any = {
    // a scheduled move is to Lite, $49
    resolveScheduledMove: async (_id: string, from: Date) =>
      subs[0]?.downgradeToPlanKey && subs[0].downgradeEffectiveAt <= from
        ? { ...price, planKey: "LITE", monthly: 49, annual: 490 }
        : null,
    resolveTenantPricing: async () => ({ ...price, annual: annualPrice(price.monthly) }),
  };
  const issuer = new RfInvoiceIssuerService(
    db as any,
    new RfInvoiceBuilder(db as any, pricing),
    { sendAuto: async () => undefined } as any,
    {} as any,
  );

  /**
   * One night: the roll of an ended period (`rollCycles`, one step), then the invoices that are due (`runIssueDue`, which
   * skips a business whose period ended over a day ago). `every`: the nights left out since the last one roll too.
   */
  const night = async (every: number) => {
    const [sub] = subs;
    const now = new Date();
    if (!sub) return;
    for (let i = 0; i < every && sub.periodEnd < now; i++) {
      const cycle = effectiveCycle(sub.cycle, sub.periodStart, sub.periodEnd);
      Object.assign(sub, nextBillingWindow(sub.periodEnd, cycle));
    }
    if (isStale(sub as any, now)) return;
    for (const w of await issuer.windowsFor(sub as any, now)) {
      await issuer.issuePeriod(sub as any, w, now);
    }
  };
  /** The payments' own rows, oldest first. */
  const markers = () => audits.filter((a) => a.action === "TENANT_MANUAL_ACTIVATION_MARKER");
  let clock = 0;
  const at = (iso: string | Date) => {
    if (clock) jest.setSystemTime(new Date(iso));
    else pinWallClock(new Date(iso).toISOString());
    clock = new Date(iso).getTime();
  };

  return {
    subs,
    invoices,
    audits,
    business,
    service,
    db,
    at,
    /** Every night at 00:20Z after the clock, up to `iso` (`every`: only each nth night, for long histories). */
    async nightsUntil(iso: string, every = 1) {
      const end = Date.parse(iso);
      const first = Math.floor(clock / DAY) * DAY + 20 * 60_000;
      for (let t = first; t <= end; t += every * DAY) {
        if (t <= clock) continue;
        at(new Date(t));
        await night(every);
      }
      at(iso);
    },
    /** A payment recorded at `iso` on a page just opened; `opts` go into the request (`by`: the person). */
    pay(iso: string, days: number, { by = "sa-1", ...opts }: Row = {}) {
      at(iso);
      const lastPaymentId = markers().at(-1)?.id ?? null;
      const dto = { billingPeriodDays: days, paymentMethod: "Check", lastPaymentId, ...opts };
      return service.activateManualSubscription(TENANT, dto, by);
    },
    invoice(start: string, end: string, status = "OPEN") {
      const row = {
        id: `x${invoices.length + 1}`,
        number: `RF-2027-${invoices.length + 1}`,
        tenantId: TENANT,
        status,
        amount: 99,
        periodStart: new Date(start),
        periodEnd: new Date(end),
        periodKey: new Date(start).toISOString(),
      };
      invoices.push(row);
      return row;
    },
    markers,
    period: () => [subs[0].periodStart, subs[0].periodEnd].map((d: Date) => d.toISOString()),
    /** What "Add a card" reads: paid through, and what is charged at once. */
    card() {
      const { activations } = readCatchupMarkers(audits as any);
      const plan = planCatchup({
        now: new Date(),
        monthly: definition.monthlyPrice,
        addons: [],
        invoices: invoices as any,
        manual: { activations },
      });
      return plan.ok
        ? {
            paidThrough: plan.paidThrough.toISOString(),
            chargedNow: plan.stub.totalCents / 100,
            firstCharge: plan.anchorAt.toISOString(),
          }
        : plan;
    },
    /** The ordinary link: the day it first charges what is paid by hand, null when nothing covers today. */
    async link() {
      const { until } = await coveredFromNow(db as any, TENANT);
      return until && trialEndFor({ start: snapToBoundary(until), now: new Date() }).toISOString();
    },
  };
}
