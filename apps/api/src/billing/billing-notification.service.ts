import { Injectable, Logger } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { accountAdminsOf } from "./account-admins";
import { AUTO_LOCK_SKIP_MILESTONE_PREFIX } from "./auto-lock-gate";
import { resolveZone } from "../common/tenant-time-zone";
import { EmailService } from "../email/email.service";
import { MAIL_WALL_HOLD_CODE } from "../email/recipient-wall";
import { formatReceiptMoney, roundMoney } from "@routeflow/pricing";
import type { DowngradeNoticeDetails } from "./downgrade-customer-note";
import {
  trialEndingTemplate,
  downgradeScheduledTemplate,
  downgradeAppliedTemplate,
  upgradeConfirmedTemplate,
  cancelledTemplate,
  suspendedTemplate,
  checkoutPlanNotAppliedTemplate,
  rfInvoiceEmail,
  dunningTemplate,
  DunningEmailKind,
  TrialEndingMilestone,
  BillingEmailTemplate,
  RfInvoiceEmailInput,
  RfInvoiceEmailKind,
  billingSettingsUrl,
  paymentNoticeUrl,
} from "./billing-notification.templates";
import {
  type PaymentNotice,
  type PlanNotice,
  noticeClaim,
  noticeDeadlineDay,
  paymentNoticeEmail,
  planNoticeClaim,
  planNoticeEmail,
} from "./payment-due-notice";
import { couponCountsOn } from "./coupon-unbilled";
import { feeChangeEmail, planKeptEmail } from "./fee-change-notice";
import { PAY_REQUEST_MILESTONE } from "./pay-request";
import { formatInZone } from "./subscription-billing-extras";
import { type FirstChargeFacts, firstChargeClaim, firstChargeEmail } from "./first-charge-notice";
import { toCents } from "@routeflow/pricing";
import type { PaymentNoticeFacts } from "./payment-due.service";

// N3 (2026-09-16): sends billing-lifecycle emails to the tenant admin(s), fail-closed and
// idempotent per (tenant, milestone[, key]) via BillingNotificationLog's unique constraint.
// Every public method here NEVER throws — a notification failure (claim error, missing
// admin, send failure) is logged and swallowed so the caller's business action (plan
// change, cancellation, suspension) always succeeds regardless of email outcome.

const usd = (n: number): string => `$${roundMoney(n).toFixed(2)}`;

const isUniqueViolation = (e: unknown): boolean =>
  !!e && typeof e === "object" && (e as { code?: string }).code === "P2002";

/** What one RF-invoice email attempt came to; `skipped` = an auto kind already claimed. */
export interface RfInvoiceDeliveryResult {
  status: "sent" | "no_recipients" | "failed" | "skipped";
  /** Admins who accepted the mail: a COUNT, never an address. */
  recipients: number;
  /** Set when the mail wall held it: a test business, and no try will change that. */
  held?: true;
}

interface AdminContact {
  email: string;
  name: string;
}

/** AUTOPAY-1 PR-A4, W-3090: what a card payer is told about its price (dollars); the fields as in FeeChangeEmailInput. */
export interface FeeChangeFacts {
  /** The first save this mail tells about: two saves in a row that owe the same mail send it once. */
  version: Date;
  now: number | null;
  due: number;
  interval: "month" | "year" | null;
  partMonth: boolean;
  charged: boolean;
  /** The next-cycle day (the period end); null when unknown. */
  onDay: Date | null;
  /** W-3090: the coupons Stripe holds that count on that day, when the change read them. */
  coupons?: number;
  /** What `claimFeeChange` answered under the price lock; left out: the send claims it itself. */
  claimed?: boolean;
}

/** W-3090: the claim's key holds what was said ("version|now|due", cents), read back by `owedPriceMail`. */
const feeChangeKey = ({ version, now, due }: FeeChangeFacts) =>
  `${version.toISOString()}|${now == null ? "" : toCents(now)}|${toCents(due)}`;

@Injectable()
export class BillingNotificationService {
  private readonly logger = new Logger(BillingNotificationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly email: EmailService,
  ) {}

  /**
   * Atomic idempotency claim: `create()` races the unique (tenantId, milestone, key)
   * constraint — a caught P2002 means this exact occurrence was already claimed (sending,
   * or already sent). Returns true only for the caller that WON the claim. Any OTHER
   * error (a dead/unreachable table, a transient connection drop) also returns false —
   * erring toward "don't send" under DB trouble is simpler and avoids a duplicate-under-
   * retry, and the business action this rides alongside never depends on the claim.
   */
  private async claim(tenantId: string, milestone: string, key: string): Promise<boolean> {
    try {
      await this.prisma.billingNotificationLog.create({ data: { tenantId, milestone, key } });
      return true;
    } catch (e) {
      if (!isUniqueViolation(e)) {
        this.logger.error(
          `billing-notification claim failed for ${tenantId}/${milestone}`,
          e as Error,
        );
      }
      return false;
    }
  }

  /**
   * Fix round (Opus review of 1dba2bca, finding 2): a claim is a promise "this got emailed",
   * not "this was attempted" — EmailService does not throw on failure, it returns
   * `{delivered:false}`. With no transport configured (or down) for even an hour, every
   * claimed notification would be silently lost forever, the row never released. Deleting the
   * claim on a failed/no-recipient send lets the NEXT cron tick or event retry it. Trade-off,
   * documented here: a release that itself fails (a race with another release, a DB hiccup)
   * can let a later retry double-send — "at most twice", never zero, which is the safer
   * failure direction for a billing notification.
   */
  private async release(tenantId: string, milestone: string, key: string): Promise<void> {
    try {
      await this.prisma.billingNotificationLog.delete({
        where: { tenantId_milestone_key: { tenantId, milestone, key } },
      });
    } catch (e) {
      this.logger.error(
        `billing-notification release failed for ${tenantId}/${milestone}`,
        e as Error,
      );
    }
  }

  /** Fix round (finding 8): every ACTIVE tenant admin, not just the first — a tenant can have
   *  more than one, and all of them should hear about a billing-lifecycle event. */
  private async adminsOf(tenantId: string): Promise<AdminContact[]> {
    const admins = await accountAdminsOf(this.prisma, tenantId);
    return admins.map((a) => ({ email: a.email, name: a.username ?? a.email }));
  }

  private async businessNameOf(tenantId: string): Promise<string> {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { name: true, slug: true },
    });
    return tenant?.name ?? tenant?.slug ?? "your account";
  }

  /** Fix round (finding 9): display in the tenant's own timezone when it has a valid one (the one
   *  resolver, SA-738), else null so the date is UTC, explicitly labelled — display-only, never
   *  affects the underlying Date value or any idempotency key. */
  private async tenantTimezone(tenantId: string): Promise<string | null> {
    const { zone, fallback } = await resolveZone(this.prisma, { tenantId });
    return fallback ? null : zone;
  }

  private formatDate(d: Date, timezone: string | null): string {
    if (timezone) {
      try {
        return new Intl.DateTimeFormat("en-US", {
          year: "numeric",
          month: "short",
          day: "numeric",
          timeZone: timezone,
        }).format(d);
      } catch {
        // An invalid/unrecognised IANA zone stored on the tenant — fail safe to UTC below
        // rather than throw out of a notification path.
      }
    }
    return `${d.toISOString().slice(0, 10)} (UTC)`;
  }

  /** Sends one template per admin; returns how many admins there were and how many accepted the mail. */
  private async deliverToAdmins(
    tenantId: string,
    build: (
      admin: AdminContact,
      businessName: string,
      dateFor: (d: Date) => string,
    ) => BillingEmailTemplate | Promise<BillingEmailTemplate>,
    progress: { delivered: number; accepted?: string[] } = { delivered: 0 },
  ): Promise<{ admins: number; delivered: number; held?: true }> {
    const admins = await this.adminsOf(tenantId);
    if (!admins.length) return { admins: 0, delivered: 0 };
    const [businessName, timezone] = await Promise.all([
      this.businessNameOf(tenantId),
      this.tenantTimezone(tenantId),
    ]);
    const dateFor = (d: Date) => this.formatDate(d, timezone);
    let delivered = 0;
    let held: true | undefined;
    for (const admin of admins) {
      const tmpl = await build(admin, businessName, dateFor);
      const result = await this.email.sendPlatform({
        tenantId,
        to: admin.email,
        subject: tmpl.subject,
        html: tmpl.html,
        text: tmpl.text,
        ...(tmpl.replyTo ? { replyTo: tmpl.replyTo } : {}),
      });
      if (result.delivered) {
        delivered++;
        progress.delivered++;
        progress.accepted?.push(admin.email);
      } else if (result.holdCode === MAIL_WALL_HOLD_CODE) held = true;
    }
    return { admins: admins.length, delivered, held };
  }

  /**
   * AUTOPAY-1 PR-N1: the "pay / add your card" email to every account admin, once per tenant, stage (the reminder is
   * its own milestone), anchor and amount, through the same claim as every billing email. The link is built before
   * the claim, so a missing web base never burns one.
   */
  async notifyPaymentDue(
    tenantId: string,
    notice: PaymentNotice,
    facts: PaymentNoticeFacts,
  ): Promise<RfInvoiceDeliveryResult> {
    const { milestone, key } = noticeClaim(notice, facts);
    const billingUrl = paymentNoticeUrl();
    const { zone } = await resolveZone(this.prisma, { tenantId });
    // R-596 F3: worded as a reminder only when the first email's claim exists (a first contact inside the 72 h is not one)
    const first = noticeClaim({ ...notice, reminder: false }, facts);
    const wording = {
      ...notice,
      reminder: notice.reminder && (await this.claimed(tenantId, first)),
    };
    return this.sendIfClaimed(tenantId, milestone, key, (_admin, businessName) =>
      paymentNoticeEmail({ notice: wording, facts, businessName, zone, billingUrl }),
    );
  }

  /** #4963 M2: true when this claim was already taken (a notice went out); a failed read is false, so the walk reads on. */
  async alreadyClaimed(tenantId: string, c: { milestone: string; key: string }): Promise<boolean> {
    return this.claimed(tenantId, c);
  }

  /**
   * #4963 M1: `tenantId|trialEnd` of each self-cancel the rollout pause recorded (`recordAutoLockSkip`), for a whole
   * page in one read. Throws on a failed read; the caller fails closed.
   */
  async pauseSkippedSelfCancels(tenantIds: string[]): Promise<Set<string>> {
    if (!tenantIds.length) return new Set();
    const rows: { tenantId: string; key: string }[] =
      await this.prisma.billingNotificationLog.findMany({
        where: {
          tenantId: { in: tenantIds },
          milestone: `${AUTO_LOCK_SKIP_MILESTONE_PREFIX}trial_cancelled`,
        },
        select: { tenantId: true, key: true },
      });
    return new Set(rows.map((r) => `${r.tenantId}|${r.key}`));
  }

  /** AUTOPAY-1 PR-N2: the `trial_ended` / `no_card` email through N1's claim; the link is built before the claim. */
  async notifyPlanNotice(tenantId: string, notice: PlanNotice): Promise<RfInvoiceDeliveryResult> {
    const { milestone, key } = planNoticeClaim(notice);
    const billingUrl = billingSettingsUrl();
    return this.sendIfClaimed(tenantId, milestone, key, (_admin, businessName) =>
      planNoticeEmail({ notice, businessName, billingUrl }),
    );
  }

  /**
   * W-2917: the Ask to Pay email to every account admin. `claim` writes the record of `key` itself (with the audit row,
   * under the business's lock); a send nobody accepted takes that record away again. Returns who accepted the mail.
   */
  async notifyPayRequest(
    tenantId: string,
    key: string,
    claim: () => Promise<boolean>,
    mail: (businessName: string) => BillingEmailTemplate,
  ): Promise<string[]> {
    const accepted: string[] = [];
    const build = (_admin: AdminContact, businessName: string) => mail(businessName);
    await this.sendIfClaimed(tenantId, PAY_REQUEST_MILESTONE, key, build, claim, accepted);
    return accepted;
  }

  /** W-3090: a price mail names the plan's price; with a coupon on `day` (left out: the renewal) the card pays less. */
  private async hasCouponOn(tenantId: string, day: Date | string | null): Promise<boolean> {
    const sub = await this.prisma.tenantSubscription.findUnique({ where: { tenantId } });
    return couponCountsOn(sub, new Date(day ?? sub?.periodEnd ?? Date.now()));
  }

  /** W-3090: the record of a price mail, written under the price lock so that the next save reads it. Sends nothing. */
  claimFeeChange(tenantId: string, facts: FeeChangeFacts): Promise<boolean> {
    return this.claimAndFreeMoves(tenantId, "FEE_CHANGED", feeChangeKey(facts));
  }

  /**
   * AUTOPAY-1 PR-A4: the fee-change email to every account admin of a card payer, once per change. The next-cycle day
   * prints in the business's zone. Never throws (`sendIfClaimed`): a mail that cannot be made gives its claim back.
   */
  async notifyFeeChanged(
    tenantId: string,
    facts: FeeChangeFacts,
  ): Promise<RfInvoiceDeliveryResult> {
    return this.sendIfClaimed(
      tenantId,
      "FEE_CHANGED",
      feeChangeKey(facts),
      async (_admin, businessName) => {
        const { zone } = await resolveZone(this.prisma, { tenantId });
        const onDay = facts.onDay ? noticeDeadlineDay(facts.onDay, zone) : null;
        const stored = (await this.hasCouponOn(tenantId, facts.onDay)) ? 1 : 0;
        const coupons = Math.max(facts.coupons ?? 0, stored);
        return feeChangeEmail({ ...facts, businessName, onDay, coupons });
      },
      async () => facts.claimed ?? this.claimFeeChange(tenantId, facts),
    );
  }

  /** W-3058: the business is told something else for the day, so the next move is mailed, also one mailed before. */
  async freeMoveMails(tenantId: string) {
    await this.prisma.billingNotificationLog.deleteMany({
      where: { tenantId, milestone: "DOWNGRADE_SCHEDULED" },
    });
  }

  private async claimAndFreeMoves(tenantId: string, milestone: string, key: string) {
    await this.freeMoveMails(tenantId);
    return this.claim(tenantId, milestone, key);
  }

  /** W-3058: the business keeps its plan: the plan's price from the next date, once per keep (`version`: the row before it). */
  async notifyPlanKept(
    tenantId: string,
    facts: {
      version: Date;
      planName: string;
      price: number;
      yearly: boolean;
      from: Date;
    },
  ): Promise<RfInvoiceDeliveryResult> {
    const { zone } = await resolveZone(this.prisma, { tenantId });
    const day = formatInZone(facts.from, zone, { month: "long", day: "numeric" });
    const price = `${formatReceiptMoney(facts.price)} a ${facts.yearly ? "year" : "month"}`;
    const coupon = await this.hasCouponOn(tenantId, facts.from);
    const line = `You keep ${facts.planName}. From ${day} it is ${price}${coupon ? " before your coupon" : ""}.`;
    const key = facts.version.toISOString();
    return this.sendIfClaimed(
      tenantId,
      "PLAN_KEPT",
      key,
      (_a, name) => planKeptEmail(name, facts.planName, line),
      () => this.claimAndFreeMoves(tenantId, "PLAN_KEPT", key),
    );
  }

  /** W-2917 P3: a card that is charged later: saved, 7 days before, 1 day before (first-charge-notice.service.ts picks which). */
  async notifyFirstCharge(
    tenantId: string,
    zone: string,
    facts: FirstChargeFacts,
  ): Promise<RfInvoiceDeliveryResult> {
    const { milestone, key } = firstChargeClaim(facts);
    return this.sendIfClaimed(tenantId, milestone, key, (_admin, businessName) =>
      firstChargeEmail({ ...facts, businessName, zone }),
    );
  }

  /** Whether a claim row exists; a read error reads as no (the plain wording, never a false "Reminder"). */
  private async claimed(tenantId: string, c: { milestone: string; key: string }): Promise<boolean> {
    try {
      const row = await this.prisma.billingNotificationLog.findUnique({
        where: { tenantId_milestone_key: { tenantId, milestone: c.milestone, key: c.key } },
        select: { id: true },
      });
      return row != null;
    } catch {
      return false;
    }
  }

  private async sendIfClaimed(
    tenantId: string,
    milestone: string,
    key: string,
    build: (
      admin: AdminContact,
      businessName: string,
      dateFor: (d: Date) => string,
    ) => BillingEmailTemplate | Promise<BillingEmailTemplate>,
    claim = () => this.claim(tenantId, milestone, key),
    accepted?: string[],
  ): Promise<RfInvoiceDeliveryResult> {
    let won = false;
    const progress = { delivered: 0, accepted };
    try {
      won = await claim();
      if (!won) return { status: "skipped", recipients: 0 };
      const { admins, delivered, held } = await this.deliverToAdmins(tenantId, build, progress);
      if (!admins) {
        // Nobody to notify right now - release so a later-added admin still gets it, same
        // "a claim is a promise it was DELIVERED" rule as a failed send below.
        await this.release(tenantId, milestone, key);
        return { status: "no_recipients", recipients: 0 };
      }
      if (!delivered) {
        await this.release(tenantId, milestone, key);
        return { status: "failed", recipients: 0, ...(held && { held }) };
      }
      return { status: "sent", recipients: delivered };
    } catch (e) {
      this.logger.error(`billing-notification failed for ${tenantId}/${milestone}`, e as Error);
      // R-596 F2 (L-401): a throw after the claim with nothing delivered releases it, so the next run retries
      if (won && progress.delivered === 0) await this.release(tenantId, milestone, key);
      return { status: "failed", recipients: 0 };
    }
  }

  /**
   * RouteFlow's own invoice to a manual-pay tenant's admins (manual invoices due). `manual` is a
   * super-admin resend: no claim, the caller's cooldown is the guard. Every other kind is claim-keyed
   * "<number>:issued" / "<number>:d0|d7|d14", so a rerun of the cron sends nothing. Never throws.
   */
  async sendRfInvoice(
    invoice: RfInvoiceEmailInput & { id: string; tenantId: string },
    kind: RfInvoiceEmailKind,
  ): Promise<RfInvoiceDeliveryResult> {
    const build = (_admin: AdminContact, businessName: string) =>
      rfInvoiceEmail(kind, invoice, businessName);
    if (kind === "manual") {
      try {
        const { admins, delivered } = await this.deliverToAdmins(invoice.tenantId, build);
        if (!admins) return { status: "no_recipients", recipients: 0 };
        return delivered
          ? { status: "sent", recipients: delivered }
          : { status: "failed", recipients: 0 };
      } catch (e) {
        this.logger.error(`rf invoice send failed for ${invoice.tenantId}`, e as Error);
        return { status: "failed", recipients: 0 };
      }
    }
    const suffix = kind === "issue" ? "issued" : kind;
    return this.sendIfClaimed(invoice.tenantId, "rf-invoice", `${invoice.number}:${suffix}`, build);
  }

  async notifyTrialEnding(
    tenantId: string,
    milestone: TrialEndingMilestone,
    trialEndsAt: Date,
    canAddCard = false,
  ): Promise<void> {
    // Fix round (finding 7): key = trialEndsAt, not a bare "" — an EXTENDED trial gets a new
    // trialEndsAt value and must re-warn, not read as "already sent" forever.
    await this.sendIfClaimed(
      tenantId,
      milestone,
      trialEndsAt.toISOString(),
      (admin, businessName, dateFor) =>
        trialEndingTemplate({
          businessName,
          adminName: admin.name,
          milestone,
          trialEndsAt: dateFor(trialEndsAt),
          canAddCard,
        }),
    );
  }

  async notifyDowngradeScheduled(
    tenantId: string,
    fromPlanName: string,
    toPlanName: string,
    effectiveAt: Date,
    /** B1371 K9: what the downgrade changes besides the date. Never logins: no plan has a seat limit. */
    details?: DowngradeNoticeDetails,
  ): Promise<void> {
    // Fix round (finding 3): key includes toPlanName — a CORRECTED downgrade to a different
    // target plan at the SAME effective date (e.g. SCALE→LITE re-scheduled to SCALE→STARTER
    // before the first one applies) must not be suppressed as "already sent".
    const key = `${toPlanName}@${effectiveAt.toISOString()}`;
    await this.sendIfClaimed(
      tenantId,
      "DOWNGRADE_SCHEDULED",
      key,
      (admin, businessName, dateFor) => {
        const when = dateFor(effectiveAt);
        const detailLines: string[] = [];
        if (details?.newMonthlyPrice != null) {
          detailLines.push(
            `From ${when}, ${toPlanName} is ${usd(details.newMonthlyPrice)} a month.`,
          );
        }
        for (const a of details?.addons ?? []) {
          detailLines.push(
            `${a.name} isn't included in ${toPlanName}. From ${when}, it's billed at ${usd(a.monthlyPrice)} a month.`,
          );
        }
        if (details?.customerNote) detailLines.push(details.customerNote);
        return downgradeScheduledTemplate({
          businessName,
          adminName: admin.name,
          fromPlanName,
          toPlanName,
          effectiveAt: when,
          detailLines,
        });
      },
    );
  }

  async notifyDowngradeApplied(
    tenantId: string,
    fromPlanName: string,
    toPlanName: string,
    effectiveAt: Date,
  ): Promise<void> {
    const key = `${toPlanName}@${effectiveAt.toISOString()}`;
    await this.sendIfClaimed(tenantId, "DOWNGRADE_APPLIED", key, (admin, businessName) =>
      downgradeAppliedTemplate({ businessName, adminName: admin.name, fromPlanName, toPlanName }),
    );
  }

  /**
   * `proratedAmount` must be the server's own proration preview/quote — never recompute it.
   * Fix round (finding 6): key = toPlanName + the subscription's CURRENT periodEnd, not
   * `new Date()` — a `new Date()` key never repeats so it could never dedupe a genuine
   * double-invocation within one billing period; periodEnd is stable for the period and moves
   * naturally once billing-cron's rollCycles advances it. `periodEnd` can be null for a
   * subscription with no period set yet (upgrade() does not require one) — falls back to a
   * day-granularity key in that case.
   */
  async notifyUpgradeConfirmed(
    tenantId: string,
    fromPlanName: string,
    toPlanName: string,
    proratedAmount: number,
    periodEnd: Date | null,
  ): Promise<void> {
    const key = `${toPlanName}@${periodEnd ? periodEnd.toISOString() : new Date().toISOString().slice(0, 10)}`;
    await this.sendIfClaimed(tenantId, "UPGRADE_CONFIRMED", key, (admin, businessName) =>
      upgradeConfirmedTemplate({
        businessName,
        adminName: admin.name,
        fromPlanName,
        toPlanName,
        proratedAmount,
      }),
    );
  }

  async notifyCancelled(tenantId: string): Promise<void> {
    const key = new Date().toISOString().slice(0, 10);
    await this.sendIfClaimed(tenantId, "CANCELLED", key, (admin, businessName) =>
      cancelledTemplate({ businessName, adminName: admin.name }),
    );
  }

  async notifySuspended(tenantId: string, reason: string): Promise<void> {
    const key = new Date().toISOString().slice(0, 10);
    await this.sendIfClaimed(tenantId, "SUSPENDED", key, (admin, businessName) =>
      suspendedTemplate({ businessName, adminName: admin.name, reason }),
    );
  }

  /**
   * SA-733r7 PR-B3: one dunning email to the tenant's admins, claimed per (tenant, milestone, invoiceId) so an
   * hourly sweep (or a redelivered webhook) sends each milestone once per invoice. `skipped` = already claimed;
   * a send nobody accepted releases the claim so the next sweep retries. Never throws.
   */
  async notifyDunning(
    tenantId: string,
    milestone: string,
    key: string,
    kind: DunningEmailKind,
    extra: {
      payUrl: string | null;
      readOnlyOn?: string;
      omitLockWarning?: boolean;
      byDate?: string;
      invoiceNumber?: string | null;
      amountCents?: number | null;
      currency?: string | null;
      attempted?: boolean;
      periodLabel?: string | null;
    },
  ): Promise<RfInvoiceDeliveryResult> {
    return this.sendIfClaimed(tenantId, milestone, key, (admin, businessName) =>
      dunningTemplate({
        kind,
        businessName,
        adminName: admin.name,
        payUrl: extra.payUrl,
        readOnlyOn: extra.readOnlyOn,
        omitLockWarning: extra.omitLockWarning,
        byDate: extra.byDate,
        invoiceNumber: extra.invoiceNumber,
        amountCents: extra.amountCents,
        currency: extra.currency,
        attempted: extra.attempted,
        periodLabel: extra.periodLabel,
      }),
    );
  }

  /** The claim alone (no email): records that a milestone's notice went out inside another milestone's email. */
  recordDunningMilestone(tenantId: string, milestone: string, key: string): Promise<boolean> {
    return this.claim(tenantId, milestone, key);
  }

  /** The tenant-local date (and zone label) for a notice's calendar date. */
  async localDateLabel(tenantId: string, at: Date): Promise<string> {
    return this.formatDate(at, await this.tenantTimezone(tenantId));
  }

  /**
   * A paid Stripe checkout whose PLAN change was skipped because the tenant downgraded after the
   * session was created. Idempotent per checkout session (the key), never throws.
   */
  async notifyCheckoutPlanNotApplied(
    tenantId: string,
    requestedPlanKey: string,
    sessionId: string,
  ): Promise<void> {
    await this.sendIfClaimed(tenantId, "CHECKOUT_PLAN_SKIPPED", sessionId, (admin, businessName) =>
      checkoutPlanNotAppliedTemplate({ businessName, adminName: admin.name, requestedPlanKey }),
    );
  }
}
