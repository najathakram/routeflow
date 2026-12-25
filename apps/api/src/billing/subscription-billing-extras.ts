import { Injectable, Logger, Optional } from "@nestjs/common";
import { fromCents, toCents } from "@routeflow/pricing";
import {
  deriveBillingState,
  outstandingCents,
  owedInvoices,
  payableInvoices,
  type BillingState,
  type OpenInvoiceFact,
} from "./billing-state";
import { PrismaService } from "../prisma/prisma.service";
import { isInternalEmail } from "../common/internal-email";
import { isOwed } from "./dunning-core";
import { DUNNING_PAUSE_HOURS, DUNNING_FALLBACK_ZONE, HOUR_MS } from "./dunning-config";
import { dunningZone } from "./dunning-zone";
import { StripeService } from "./stripe.service";
import { EntitlementAuthority } from "./entitlement-authority.service";
import { PlatformPricingService } from "./platform-pricing.service";
import { CHECKOUT_ADDON_EXPAND, stripeAddonItemIds } from "./stripe-addon-items";
import { stripeBaseItem } from "./stripe-period";
import { stripeProductId } from "./stripe-product";

/**
 * SA-733r6 (B4): the facts the subscription view adds so the web banner and the Billing card render from ONE read.
 *  - `billingContactEmail` (SA-776): the e-mail of the OLDEST ACTIVE TENANT_ADMIN that has a real one - a fixed,
 *    stated rule (a per-branch contact can replace the rule behind this one field later). There is NO contact name: the User model has no
 *    display-name column and a username is never shown (the field this replaced was the username). An internal
 *    sentinel address (`no-email+...@placeholder.local`) is never sent;
 *  - `openInvoiceAmount`: the `pastDueInvoiceId` invoice's amount remaining, in dollars (Stripe cents via `fromCents`);
 *  - `paymentMethodSummary` / `nextCharge`: the autopay card and what the next renewal charges;
 *  - `pastDueMonthLabel` / `graceEndsLabel` / `nextCharge.dateLabel`: calendar labels formatted HERE in the TENANT's
 *    zone (SA-738), so the web renders them verbatim and never re-derives a date in the browser's zone.
 *
 * Stripe is read through the existing StripeService, cached per tenant (the web polls the view every 30-60 s) and
 * bounded by a timeout; any Stripe failure yields null for that field - the banner then says less, the view never throws.
 */

const INVOICE_TTL_MS = 60_000;
const CARD_TTL_MS = 5 * 60_000;
const RETURN_QUIET_MS = 10_000;
/** An interactive Stripe read never holds the request longer than this (the #2476 cap for the portal route). */
export const INTERACTIVE_STRIPE_REQUEST = { timeoutMs: 8_000, maxNetworkRetries: 1 } as const;

export interface PaymentMethodSummary {
  brand: string;
  last4: string;
  expMonth: number;
  expYear: number;
}

/** SA-777: Stripe lists at most this many open invoices for the card (it sums what is owed, it never pages). */
export const OPEN_INVOICE_LIST_CAP = 10;

export interface BillingViewExtras {
  billingContactEmail: string | null;
  openInvoiceAmount: number | null;
  paymentMethodSummary: PaymentMethodSummary | null;
  nextCharge: { amount: number; date: string; dateLabel: string } | null;
  pastDueMonthLabel: string | null;
  graceEndsLabel: string | null;
  /**
   * SA-777 - present ONLY when Stripe answered: on a timeout / outage / no customer they are OMITTED (never zeroed:
   * a zero amount or "current" would be a claim the server cannot make). `outstandingTotal` is dollars from integer
   * cents (`fromCents`); `payNowUrl` is the OLDEST owed invoice's hosted page, omitted while a payment is processing.
   */
  outstandingTotal?: number;
  billingState?: BillingState;
  paymentProcessing?: boolean;
  /** "Oct 15", formatted in the TENANT's zone: when the oldest owed invoice fell due / went overdue. */
  openInvoiceDueLabel?: string;
  /** SA-1150 S9: the same moment as the label, an ISO instant (a date, not money). */
  openInvoiceDueAt?: string;
  payNowUrl?: string;
  /** What `payNowUrl` collects (that one invoice's amount remaining, dollars): the Pay button's own figure. */
  payNowAmount?: number;
  /** How many open invoices `outstandingTotal` sums (the card names it when it exceeds `payNowAmount`). */
  openInvoiceCount?: number;
  /** How many of those are already settling (a bank debit): "Total open ... (1 processing)". */
  settlingCount?: number;
}

export interface BillingExtrasSubscription {
  pastDueSince?: Date | null;
  pastDueInvoiceId?: string | null;
  stripeCustomerId?: string | null;
  /** The real column (platform.prisma `stripeSubId`). */
  stripeSubId?: string | null;
  periodEnd?: Date | null;
  downgradeToPlanKey?: string | null;
}

export const EMPTY_BILLING_VIEW_EXTRAS: BillingViewExtras = {
  billingContactEmail: null,
  openInvoiceAmount: null,
  paymentMethodSummary: null,
  nextCharge: null,
  pastDueMonthLabel: null,
  graceEndsLabel: null,
};

/**
 * The ONE predicate for "this role sees Stripe money" (SA-1150 1a): a TENANT_ADMIN, or a SUPER_ADMIN acting in a tenant.
 * The role trim below and the billing status (GET /billing/status) both call it.
 */
export function seesBillingMoney(role: string | null | undefined): boolean {
  return role === "TENANT_ADMIN" || role === "SUPER_ADMIN";
}

/** The role trim (S3): only a role that `seesBillingMoney` sees the card, the next charge and the amount. */
export function trimBillingViewForRole<T extends Partial<BillingViewExtras>>(
  view: T & { couponCoversAll?: boolean },
  role: string | null | undefined,
): T {
  if (seesBillingMoney(role)) return view;
  // SA-777: an operator keeps the state and the date label (no money) and loses the amount and the pay link.
  const {
    outstandingTotal: _amount,
    payNowUrl: _pay,
    payNowAmount: _payAmount,
    openInvoiceCount: _count,
    settlingCount: _settling,
    couponCoversAll: _coupon,
    ...rest
  } = view;
  return { ...rest, paymentMethodSummary: null, nextCharge: null, openInvoiceAmount: null } as T;
}

/** SA-777: the view's state fields, only the ones that are present (a spread leaves an absent one out). */
export function pickStateFacts(e: Partial<BillingViewExtras>): Partial<BillingViewExtras> {
  const out: Partial<BillingViewExtras> = {};
  if (e.billingState !== undefined) out.billingState = e.billingState;
  if (e.outstandingTotal !== undefined) out.outstandingTotal = e.outstandingTotal;
  if (e.paymentProcessing !== undefined) out.paymentProcessing = e.paymentProcessing;
  if (e.openInvoiceDueLabel !== undefined) out.openInvoiceDueLabel = e.openInvoiceDueLabel;
  if (e.openInvoiceDueAt !== undefined) out.openInvoiceDueAt = e.openInvoiceDueAt;
  if (e.payNowUrl !== undefined) out.payNowUrl = e.payNowUrl;
  if (e.payNowAmount !== undefined) out.payNowAmount = e.payNowAmount;
  if (e.openInvoiceCount !== undefined) out.openInvoiceCount = e.openInvoiceCount;
  if (e.settlingCount !== undefined) out.settlingCount = e.settlingCount;
  return out;
}

interface Cached<T> {
  value: T;
  expiresAt: number;
}

/** Rejects (so the caller's catch answers null) when a Stripe read hangs. */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const cut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("stripe read timed out")), ms);
  });
  return Promise.race([p, cut]).finally(() => clearTimeout(timer));
}

export function formatInZone(at: Date, zone: string, opts: Intl.DateTimeFormatOptions): string {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: zone, ...opts }).format(at);
  } catch {
    return new Intl.DateTimeFormat("en-US", { timeZone: DUNNING_FALLBACK_ZONE, ...opts }).format(
      at,
    );
  }
}
const monthLabel = (at: Date, zone: string) => formatInZone(at, zone, { month: "long" });
const dayLabel = (at: Date, zone: string) =>
  formatInZone(at, zone, { month: "short", day: "numeric" });

@Injectable()
export class SubscriptionBillingExtras {
  private readonly logger = new Logger(SubscriptionBillingExtras.name);
  private readonly cache = new Map<string, Cached<unknown>>();
  /** Bumped by {@link forget}: a read that began before it must not store its old answer. */
  private readonly generation = new Map<string, number>();
  private readonly returnedAt = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripe: StripeService,
    @Optional() private readonly authority?: EntitlementAuthority,
    @Optional() private readonly pricing?: PlatformPricingService,
  ) {}

  async read(
    tenantId: string,
    sub: BillingExtrasSubscription | null | undefined,
  ): Promise<BillingViewExtras> {
    const [billingContactEmail, openInvoiceAmount, card, zone, open] = await Promise.all([
      this.contactEmail(tenantId),
      this.openAmount(sub?.pastDueInvoiceId ?? null),
      this.cardAndNextCharge(tenantId, sub),
      dunningZone(this.prisma, tenantId),
      this.openInvoices(tenantId, sub?.stripeCustomerId ?? null, sub?.pastDueInvoiceId ?? null),
    ]);
    const since = sub?.pastDueInvoiceId ? (sub.pastDueSince ?? null) : null;
    return {
      billingContactEmail,
      openInvoiceAmount,
      ...this.stateFacts(open, since, zone),
      paymentMethodSummary: card.paymentMethodSummary,
      nextCharge: card.nextCharge
        ? { ...card.nextCharge, dateLabel: dayLabel(new Date(card.nextCharge.date), zone) }
        : null,
      pastDueMonthLabel: since ? monthLabel(since, zone) : null,
      graceEndsLabel: since
        ? dayLabel(new Date(since.getTime() + DUNNING_PAUSE_HOURS * HOUR_MS), zone)
        : null,
    };
  }

  /**
   * Something changed for this business (our own write, a Stripe message, the return from Stripe): drop every stored
   * answer about it, so the next read asks again. Per server process: another replica keeps its own until it expires.
   */
  forget(tenantId: string): void {
    this.generation.set(tenantId, (this.generation.get(tenantId) ?? 0) + 1);
    for (const key of this.cache.keys()) {
      if (key.startsWith(`card:${tenantId}:`) || key.startsWith(`open:${tenantId}:`))
        this.cache.delete(key);
    }
    this.authority?.invalidate(tenantId); // the trial end and status too (30 s answer)
  }

  /** The return from Stripe: a second return within seconds reuses the answer. */
  forgetOnReturn(tenantId: string): void {
    if (Date.now() - (this.returnedAt.get(tenantId) ?? 0) < RETURN_QUIET_MS) return;
    this.returnedAt.set(tenantId, Date.now());
    this.forget(tenantId);
  }

  /** {@link forget} for the business a Stripe event is about. Never throws: clearing must not fail a webhook. */
  async forgetForStripeEvent(event: any): Promise<void> {
    try {
      const object = event?.data?.object;
      let tenantId: string | undefined = object?.metadata?.tenantId;
      const customer = object?.object === "customer" ? object.id : object?.customer;
      const customerId = typeof customer === "string" ? customer : customer?.id;
      if (!tenantId && customerId) {
        const sub = await this.prisma.tenantSubscription.findFirst({
          where: { stripeCustomerId: customerId },
          select: { tenantId: true },
        });
        tenantId = sub?.tenantId;
      }
      if (tenantId) this.forget(tenantId);
    } catch (err) {
      this.logger.warn(`could not clear billing answers: ${(err as Error).message}`);
    }
  }

  /**
   * The hosted invoice page for the admin's Pay button. Null unless Stripe still shows the invoice as OWED (B3's one
   * predicate: `open` with an amount remaining) - a paid / void / written-off invoice must never get a pay link.
   */
  async hostedInvoiceUrl(invoiceId: string): Promise<string | null> {
    if (!this.stripe.isConfigured) return null;
    try {
      const facts = await withTimeout(
        this.stripe.getInvoiceFacts(invoiceId),
        INTERACTIVE_STRIPE_REQUEST.timeoutMs,
      );
      return isOwed(facts) ? (facts.hostedInvoiceUrl ?? null) : null;
    } catch {
      return null;
    }
  }

  private async contactEmail(tenantId: string): Promise<string | null> {
    try {
      // Oldest active admin first; one whose address is blank or an internal sentinel is passed over for the next.
      const admins = await this.prisma.user.findMany({
        where: { tenantId, role: "TENANT_ADMIN", status: "ACTIVE", deletedAt: null },
        orderBy: { createdAt: "asc" },
        select: { email: true },
        take: 25,
      });
      for (const a of admins) {
        const email = a.email?.trim();
        if (email && !isInternalEmail(email)) return email;
      }
      return null;
    } catch (err) {
      this.logger.warn(`billing contact lookup failed for ${tenantId}: ${(err as Error).message}`);
      return null;
    }
  }

  /**
   * SA-777: the customer's open invoices as facts, or null when they could not be read (no customer, Stripe not
   * configured, a timeout or any Stripe failure). Cached 60 s on SUCCESS only: a failure is never remembered as
   * "nothing owed". The customer id is the tenant row's (the caller passes `sub.stripeCustomerId`).
   */
  private async openInvoices(
    tenantId: string,
    customerId: string | null,
    marker: string | null,
  ): Promise<OpenInvoiceFact[] | null> {
    if (!customerId || !this.stripe.isConfigured) return null;
    // The dunning marker is part of the key: a payment (marker cleared) or a new failure (marker stamped) reads fresh
    // facts on every replica instead of pairing the new marker with up-to-60-s-old "nothing open".
    const key = `open:${tenantId}:${marker ?? "-"}`;
    const hit = this.cache.get(key) as Cached<OpenInvoiceFact[] | null> | undefined;
    if (hit && hit.expiresAt > Date.now()) return hit.value;
    const generation = this.generation.get(tenantId);
    try {
      const facts = await withTimeout(
        (async () => {
          const { rows, hasMore } = await this.stripe.listOpenCustomerInvoices(
            customerId,
            OPEN_INVOICE_LIST_CAP,
            INTERACTIVE_STRIPE_REQUEST,
          );
          // The cap cut the list (the OLDEST are dropped) or an invoice is not USD: the total would be wrong, so
          // say nothing (omit) rather than under-report or mis-print another currency as dollars.
          if (hasMore || rows.some((r) => r.currency && String(r.currency).toLowerCase() !== "usd"))
            return null;
          return Promise.all(
            rows.map(async (r): Promise<OpenInvoiceFact> => {
              // a bank debit's PaymentIntent can still be `processing`: only the per-invoice facts expand it
              const f = await this.stripe.getInvoiceFacts(String(r.id));
              return {
                amountRemainingCents: Number.isFinite(r.amount_remaining)
                  ? r.amount_remaining
                  : (f.amountRemaining ?? Math.max(0, f.amountDue - f.amountPaid)),
                attemptCount: Number.isFinite(r.attempt_count) ? r.attempt_count : f.attemptCount,
                dueDateSec: typeof r.due_date === "number" ? r.due_date : null,
                paymentProcessing: f.paymentProcessing,
                hostedInvoiceUrl:
                  typeof r.hosted_invoice_url === "string"
                    ? r.hosted_invoice_url
                    : (f.hostedInvoiceUrl ?? null),
                createdSec: Number.isFinite(r.created) ? r.created : 0,
              };
            }),
          );
        })(),
        INTERACTIVE_STRIPE_REQUEST.timeoutMs,
      );
      if (this.generation.get(tenantId) === generation) {
        this.cache.set(key, { value: facts, expiresAt: Date.now() + INVOICE_TTL_MS });
      }
      return facts;
    } catch (err) {
      this.logger.warn(`open invoices read failed for ${tenantId}: ${(err as Error).message}`);
      return null;
    }
  }

  /** The SA-777 view fields: all omitted when `open` is null (the UI hides the amount and never says "current"). */
  private stateFacts(
    open: OpenInvoiceFact[] | null,
    since: Date | null,
    zone: string,
  ): Pick<
    BillingViewExtras,
    | "outstandingTotal"
    | "billingState"
    | "paymentProcessing"
    | "openInvoiceDueLabel"
    | "openInvoiceDueAt"
    | "payNowUrl"
    | "payNowAmount"
    | "openInvoiceCount"
    | "settlingCount"
  > {
    if (!open) return {};
    const owed = owedInvoices(open);
    const billingState = deriveBillingState(open, new Date());
    // Pay goes to the oldest invoice that can still be paid (never one that is already settling)
    const target = payableInvoices(open)[0];
    const oldest = owed[0];
    // "overdue since" is the dunning clock's date when it has one; "due by" is the invoice's own due date
    // the date sits next to the amount Pay collects, so it is the PAY TARGET's own (never a settling invoice's)
    const dated = target ?? oldest;
    const dueAt =
      billingState === "overdue" && since
        ? since
        : dated
          ? new Date((dated.dueDateSec ?? dated.createdSec) * 1000)
          : null;
    return {
      outstandingTotal: fromCents(outstandingCents(open)),
      openInvoiceCount: owed.length,
      settlingCount: owed.filter((i) => i.paymentProcessing).length,
      billingState,
      paymentProcessing: billingState === "processing",
      ...(oldest && dueAt && dueAt.getTime() > 0
        ? { openInvoiceDueLabel: dayLabel(dueAt, zone), openInvoiceDueAt: dueAt.toISOString() }
        : {}),
      ...(target?.hostedInvoiceUrl ? { payNowUrl: target.hostedInvoiceUrl } : {}),
      ...(target ? { payNowAmount: fromCents(target.amountRemainingCents) } : {}),
    };
  }

  private async openAmount(invoiceId: string | null): Promise<number | null> {
    if (!invoiceId || !this.stripe.isConfigured) return null;
    // keyed by invoice id, which `forget` leaves alone
    return this.cached(`inv:${invoiceId}`, INVOICE_TTL_MS, null, async () => {
      try {
        const facts = await withTimeout(
          this.stripe.getInvoiceFacts(invoiceId),
          INTERACTIVE_STRIPE_REQUEST.timeoutMs,
        );
        if (!isOwed(facts)) return null;
        const remaining = facts.amountRemaining ?? Math.max(0, facts.amountDue - facts.amountPaid);
        return fromCents(remaining);
      } catch (err) {
        this.logger.warn(`open invoice read failed: ${(err as Error).message}`);
        return null;
      }
    });
  }

  private async cardAndNextCharge(
    tenantId: string,
    sub: BillingExtrasSubscription | null | undefined,
  ): Promise<{
    paymentMethodSummary: PaymentMethodSummary | null;
    nextCharge: { amount: number; date: string } | null;
  }> {
    const none = { paymentMethodSummary: null, nextCharge: null };
    if (!sub?.stripeCustomerId || !this.stripe.isConfigured) return none;
    const customerId = sub.stripeCustomerId;
    const subId = sub.stripeSubId ?? null;
    const periodEnd = sub.periodEnd ?? null;
    // W-3058: a move due by that day is charged at its own price, on the card only in the last 48 hours
    const waiting =
      subId && periodEnd && sub.downgradeToPlanKey
        ? this.pricing?.scheduledPrice(tenantId, periodEnd)
        : null;
    const figure = await Promise.resolve(waiting).then(
      (move) => move?.monthly ?? "",
      () => "unread",
    );
    return this.cached(`card:${tenantId}:${figure}`, CARD_TTL_MS, tenantId, async () => {
      let paymentMethodSummary: PaymentMethodSummary | null = null;
      let nextCharge: { amount: number; date: string } | null = null;
      try {
        paymentMethodSummary = await withTimeout(
          this.stripe.getDefaultCardSummary(customerId, subId),
          INTERACTIVE_STRIPE_REQUEST.timeoutMs,
        );
      } catch (err) {
        this.logger.warn(`card read failed for ${tenantId}: ${(err as Error).message}`);
      }
      if (subId && periodEnd) {
        try {
          const move = await waiting; // unread: the amount is left out, never the page
          const preview = await withTimeout(
            move ? this.previewWith(tenantId, subId, move) : this.stripe.previewNextInvoice(subId),
            INTERACTIVE_STRIPE_REQUEST.timeoutMs,
          );
          const due = preview?.amount_due;
          if (Number.isInteger(due) && due > 0) {
            nextCharge = { amount: fromCents(due), date: periodEnd.toISOString() };
          }
        } catch (err) {
          this.logger.warn(`next charge read failed for ${tenantId}: ${(err as Error).message}`);
        }
      }
      return { paymentMethodSummary, nextCharge };
    });
  }

  /** Stripe's own sum of the next bill (add-ons, coupon, tax) with the move's price on the card. A yearly item keeps its own. */
  private async previewWith(
    tenantId: string,
    subId: string,
    move: { planKey: string; monthly: number },
  ) {
    const stripeSub = await this.stripe.getSubscription(subId, { expand: CHECKOUT_ADDON_EXPAND });
    const addonIds = await stripeAddonItemIds(this.prisma, tenantId, stripeSub);
    const base = stripeBaseItem(stripeSub, addonIds);
    if (!base || addonIds.has(base.id) || base.price?.recurring?.interval !== "month")
      return this.stripe.previewNextInvoice(subId);
    return this.stripe.previewNextInvoice(subId, [
      {
        id: base.id,
        price_data: {
          currency: base.price.currency ?? "usd",
          product: stripeProductId("plan", move.planKey),
          recurring: { interval: "month" },
          unit_amount: toCents(move.monthly),
        },
      },
    ]);
  }

  private async cached<T>(
    key: string,
    ttlMs: number,
    tenantId: string | null,
    load: () => Promise<T>,
  ): Promise<T> {
    const now = Date.now();
    const hit = this.cache.get(key) as Cached<T> | undefined;
    if (hit && hit.expiresAt > now) return hit.value;
    const generation = this.generation.get(tenantId ?? "");
    const value = await load();
    if (this.generation.get(tenantId ?? "") !== generation) return value;
    this.cache.set(key, { value, expiresAt: now + ttlMs });
    if (this.cache.size > 500) {
      for (const [k, v] of this.cache) if (v.expiresAt <= now) this.cache.delete(k);
    }
    return value;
  }
}
