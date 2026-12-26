import { ConflictException, HttpException, Injectable, NotFoundException } from "@nestjs/common";
import type { PayRequestResult, PayRequestView } from "@routeflow/types";
import { hasProvenAddress } from "../auth/verification-link-eligibility";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { resolveZone } from "../common/tenant-time-zone";
import { AdminAuditAction } from "../platform-admin/audit-actions.constant";
import { PrismaService } from "../prisma/prisma.service";
import { accountAdminsOf } from "./account-admins";
import { lockTenantForLedger } from "./addon-ledger";
import {
  type PayRequestAsk,
  payRequestEmail,
  payRequestUrl,
} from "./billing-notification.templates";
import { BillingNotificationService } from "./billing-notification.service";
import { BillingService, type OfferConfirm } from "./billing.service";
import { CATCHUP_TRIAL_MIN_LEAD_MS, stubLines } from "./catchup-plan";
import { EntitlementAuthority } from "./entitlement-authority.service";
import { livePaymentsAllowed } from "./live-payments-wall";
import { writeAdminNotice } from "./manual-invoice-notice";
import {
  cardLaterMail,
  lastPayRequest,
  lastWholeDay,
  money,
  PAY_REQUEST_MILESTONE,
} from "./pay-request";
import { noticeDeadlineDay, usd } from "./payment-due-notice";
import { PaymentDueService, type PaymentNoticeFacts } from "./payment-due.service";
import { BILLING_EVENTS } from "./plan-catalog.constants";
import { PlatformPricingService } from "./platform-pricing.service";
import { RF_INVOICE_SEND_COOLDOWN_MS } from "./rf-invoice/rf-invoice.constants";
import { isSelfCancelledTrial } from "./self-checkout-eligibility";
import { SubscriptionService } from "./subscription.service";

const thenMonthly = (offer: OfferConfirm | null) =>
  offer ? `, then ${money(offer.total)} on the 1st of each month` : "";

/** Where a business stands: its sentence, and either how to ask it or why not. */
type Standing = { status: string } & ({ ask: PayRequestAsk } | { blocked: string });

/**
 * W-2917: Ask to Pay. The back office presses it and every account admin gets a mail with RouteFlow's own billing
 * address. No figure is worked out here: the price is the checkout's own lines, the dates are the ones Pay now and the
 * payment-due banner use.
 */
@Injectable()
export class PayRequestService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly subscriptions: SubscriptionService,
    private readonly paymentDue: PaymentDueService,
    private readonly billing: BillingService,
    private readonly pricing: PlatformPricingService,
    private readonly notifications: BillingNotificationService,
    private readonly authority: EntitlementAuthority,
  ) {}

  async view(tenantId: string): Promise<PayRequestView<Date>> {
    return (await this.read(tenantId)).view;
  }

  async ask(
    tenantId: string,
    actorId: string,
    body: { note?: string; anyway?: boolean } = {},
  ): Promise<PayRequestResult<Date>> {
    const { view, ask, slug, moves } = await this.read(tenantId);
    const refusal = view.blocked ?? (body.anyway ? null : view.canceled);
    if (refusal || !ask || !view.price) {
      throw new ConflictException({
        code: API_ERROR_CODES.PAY_REQUEST_NOT_POSSIBLE,
        message: refusal ?? "This business can't be asked to pay right now.",
      });
    }
    const mail = {
      planName: view.planName ?? "",
      moves,
      price: money(view.price.monthly),
      note: body.note,
      ask,
      url: payRequestUrl(slug),
    };
    const now = new Date();
    // the plan and the price are part of the record: a new price may go out at once, the same request may not
    const terms = ` ${mail.planName} ${mail.price}`;
    const key = now.toISOString() + terms;
    let alreadySentAt: Date | null = null;
    // the record and who asked, in one step under the business's row lock: two presses at once send one set
    const claim = () =>
      this.prisma.$transaction(async (tx) => {
        await lockTenantForLedger(tx, tenantId);
        const recent = await tx.billingNotificationLog.findFirst({
          where: {
            tenantId,
            milestone: PAY_REQUEST_MILESTONE,
            sentAt: { gt: new Date(now.getTime() - RF_INVOICE_SEND_COOLDOWN_MS) },
          },
          orderBy: { sentAt: "desc" },
          select: { sentAt: true, key: true },
        });
        if (recent?.key.endsWith(terms)) {
          alreadySentAt = recent.sentAt;
          return false;
        }
        await tx.billingNotificationLog.create({
          data: { tenantId, milestone: PAY_REQUEST_MILESTONE, key, sentAt: now },
        });
        await writeAdminNotice(tx, {
          tenantId,
          actorId,
          action: AdminAuditAction.TENANT_PAY_REQUESTED,
          message: `Ask to Pay pressed: ${mail.planName}, ${mail.price} a month.`,
          meta: body.note ? { note: body.note } : {},
        });
        return true;
      });
    const sent = await this.notifications.notifyPayRequest(tenantId, key, claim, (businessName) =>
      payRequestEmail({ businessName, ...mail }),
    );
    const notSent = view.to.map((a) => a.email).filter((email) => !sent.includes(email));
    return { alreadySentAt, sent, notSent: alreadySentAt ? [] : notSent };
  }

  private async read(tenantId: string) {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { name: true, slug: true, class: true, deletedAt: true },
    });
    if (!tenant || tenant.deletedAt) throw new NotFoundException("Business not found");
    const businessName = tenant.name ?? tenant.slug;
    // a business suspended a moment ago reads as suspended here too, not after the 30-second cache
    this.authority.invalidate(tenantId);
    const [sub, confirmed, to, zone, asked, selfCancels] = await Promise.all([
      this.subscriptions.getSubscription(tenantId),
      this.offer(tenantId),
      this.admins(tenantId),
      resolveZone(this.prisma, { tenantId }),
      lastPayRequest(this.prisma, tenantId),
      this.notifications.pauseSkippedSelfCancels([tenantId]),
    ]);
    const day = (d: Date | string) => noticeDeadlineDay(new Date(d), zone.zone);
    // W-3024: paid by hand, the amount is the card plan's own: priced for the day it is first charged
    const facts =
      sub.selfPay.reason === "external_payment"
        ? await this.paymentDue.noticeFacts(tenantId)
        : null;
    const offer = facts ? await this.offer(tenantId, facts.anchorAt) : confirmed;
    // W-3091: the price is the plan's after a scheduled move, so the plan's name says both plans and the day
    const move = offer?.move;
    const moves = !!move && move.at > new Date();
    const planName = moves
      ? `${sub.planName} until ${day(move.at)}. After that, ${move.planName}`
      : (move?.planName ?? sub.planName);
    const price = offer && { monthly: offer.total, source: offer.source, lines: offer.lines };
    const standing = await this.standing(tenantId, sub, offer, facts, zone.zone, day);
    const pausedCancel =
      !!sub.trialEndsAt &&
      selfCancels.has(`${tenantId}|${new Date(sub.trialEndsAt).toISOString()}`);
    let canceled: string | null = null;
    if (isSelfCancelledTrial(sub.status, sub.readOnlyReason ?? null, pausedCancel)) {
      const event = await this.prisma.billingEvent.findFirst({
        where: { tenantId, type: BILLING_EVENTS.TRIAL_CANCELLED },
        orderBy: { createdAt: "desc" },
        select: { createdAt: true },
      });
      canceled = `${businessName} canceled its trial${event ? ` on ${day(event.createdAt)}` : ""}.`;
    }
    const live = livePaymentsAllowed(tenant.class);
    // by hand too: a payment can be recorded on a plan nobody has priced, and a mail never goes out without an amount
    const needsPrice =
      live &&
      !price &&
      ("ask" in standing ||
        ["no_price", "external_payment", "trial_active"].includes(sub.selfPay.reason));
    const blocked = !live
      ? "This is a test business, so no real payment is possible."
      : needsPrice
        ? "This plan has no price yet. Set a price first."
        : "blocked" in standing
          ? standing.blocked
          : to.length === 0
            ? "No one can receive this yet. No active admin has an email address."
            : null;
    const ask = blocked === null && "ask" in standing ? standing.ask : null;
    const view: PayRequestView<Date> = {
      businessName,
      status: standing.status,
      planName,
      price,
      to,
      charge: ask?.charge ?? null,
      cardLater: "ask" in standing && standing.ask.button === "Add Card" ? standing.ask.mail : null,
      blocked,
      needsPrice,
      canceled,
      // a failed card that was fixed leaves no record of its own: a card in good standing answers the request too
      asked: asked && {
        ...asked,
        open:
          !asked.settledAt && !(sub.selfPay?.reason === "live_subscription" && blocked !== null),
      },
    };
    return { view, ask, slug: tenant.slug, moves };
  }

  /** Everyone the mail goes to (the one definition every billing mail uses), and whether they confirmed the address. */
  private async admins(tenantId: string): Promise<PayRequestView["to"]> {
    const admins = await accountAdminsOf(this.prisma, tenantId);
    const users = await this.prisma.user.findMany({
      where: { tenantId, role: "TENANT_ADMIN", email: { in: admins.map((a) => a.email) } },
      select: { id: true, email: true, status: true, emailVerifiedAt: true },
    });
    return Promise.all(
      admins.map(async ({ email, username }) => {
        const user = users.find((u) => u.email === email && u.status === "ACTIVE");
        const confirmed = !!user && (await hasProvenAddress(this.prisma, user));
        return { email, name: username ?? email, confirmed };
      }),
    );
  }

  /** The checkout's own lines, total and first charge, as the business's page confirms them. Null for a plan nobody has priced. */
  private async offer(tenantId: string, at?: Date) {
    try {
      const { source } = await this.pricing.resolveTenantPricing(tenantId);
      const offer = await this.billing.checkoutPayNowLines(tenantId, at);
      // W-3058: a special price may stay behind on today's plan, so the next plan's price says itself what it is
      return offer.total > 0 ? { ...offer, source: offer.move?.source ?? source } : null;
    } catch (err) {
      if (err instanceof HttpException) return null;
      throw err;
    }
  }

  private async standing(
    tenantId: string,
    sub: Awaited<ReturnType<SubscriptionService["getSubscription"]>>,
    offer: OfferConfirm | null,
    facts: PaymentNoticeFacts | null,
    zone: string,
    day: (d: Date | string) => string,
  ): Promise<Standing> {
    const pay = sub.selfPay;
    const first = offer && day(offer.firstChargeAt);
    const month = thenMonthly(offer);
    // Stripe counts to the second they pay, so today's figure is "about"
    const part = offer
      ? stubLines(offer.total, [], new Date(), offer.firstChargeAt).reduce((n, l) => n + l.cents, 0)
      : 0;
    const today: PayRequestAsk = {
      charge: `The card is charged about ${usd(part)} today for the days until ${first}${month}.`,
      mail: `Your card is charged the day you pay, for the days until the next 1st${month}.`,
      button: "Pay Now",
    };
    const trialEnd = sub.trialEndsAt ? day(sub.trialEndsAt) : null;
    switch (pay.reason) {
      case "trial_active": {
        if (!sub.trialEndsAt) {
          return {
            status: "On a trial with no end date. No card saved.",
            blocked: "Set the end date first, with Extend Trial.",
          };
        }
        const status = `Trial ends ${trialEnd}. No card saved.`;
        // the server's own answer, never a switch: a mail must not promise a card step that isn't open
        if (!pay.eligible || !offer) {
          return {
            status,
            blocked: `Not ready yet. They can't add a card during the trial. Ask from ${trialEnd}.`,
          };
        }
        return {
          status,
          ask: this.cardLater({
            amount: money(offer.total),
            first: offer.firstChargeAt,
            today: offer.chargesToday
              ? `${money(offer.chargesToday)} for ${offer.chargesTodayFor}`
              : null,
            trialEndsAt: new Date(sub.trialEndsAt),
            zone,
          }),
        };
      }
      case "trial_expired":
        return {
          status: `Trial ended${trialEnd ? ` ${trialEnd}` : ""}. Not paid yet.`,
          ask: today,
        };
      case "lite_payment_due":
        return { status: "Not paid yet.", ask: today };
      case "active_no_card":
      case "invoiced": {
        const open = await this.prisma.rfInvoice.findFirst({
          where: { tenantId, status: "OPEN" },
          select: { number: true },
        });
        return open
          ? {
              status: `RouteFlow invoice ${open.number} is not paid yet.`,
              blocked: `They pay invoice ${open.number}. Send that invoice again instead.`,
            }
          : {
              status: "Active. No card saved and no recorded payment.",
              ask: { ...today, charge: `No recorded payment found. ${today.charge}` },
            };
      }
      case "external_payment":
        return this.byHand(offer, facts, zone);
      case "live_subscription": {
        if (sub.pastDueInvoiceId) {
          const owed = sub.openInvoiceAmount ? `${money(sub.openInvoiceAmount)} is` : "It is";
          const line = `The last card payment didn't go through. ${owed} still not paid.`;
          return { status: line, ask: { charge: line, mail: line, button: "Pay Now" } };
        }
        const next = sub.nextCharge;
        return {
          status: next
            ? `Next payment ${money(next.amount)} on ${day(next.date)}.`
            : "Pays by card.",
          blocked: "They already pay by card. There is nothing to ask for.",
        };
      }
      case "not_reinstatable":
        return {
          status: "Locked by an admin, or canceled.",
          blocked: "This business is locked, so a payment can't open it. Change its status first.",
        };
      case "link_pending":
        return {
          status: "A payment is on its way.",
          blocked: "Wait until the payment clears. It can take a few business days.",
        };
      case "coupon_full":
        return {
          status: "A coupon covers the whole price.",
          blocked: "There is nothing to pay while the coupon runs.",
        };
      case "no_price":
        return {
          status: "This plan has no price yet.",
          blocked: "Set a price first.",
        };
      case "unavailable":
        return {
          status: "We couldn't read this business's billing just now.",
          blocked: "Try again in a moment.",
        };
      default:
        return {
          status: "This business can't pay by card right now.",
          blocked: "Check its plan and status first.",
        };
    }
  }

  /** Paid by hand: the figures and dates of the payment-due banner that business pays from. */
  private byHand(
    offer: OfferConfirm | null,
    facts: PaymentNoticeFacts | null,
    zone: string,
  ): Standing {
    // null is always a refused plan here, never "all paid": a paid-up business has a first charge ahead
    if (!facts || !offer) {
      return {
        status: "Pays another way. We can't work out what they owe.",
        blocked:
          "Record their last payment with its dates. If this message stays, check their older payments and add-ons.",
      };
    }
    const { view } = facts;
    if (view.due) {
      const due = `${usd(view.amountCents)} for ${view.periodLabel}`;
      const until = lastWholeDay(facts.termsHoldUntil, zone, new Date());
      return {
        status: `Pays another way. ${due} is not paid yet.`,
        ask: {
          charge: `The card is charged today: ${due}${thenMonthly(offer)}.`,
          mail: `${due} is charged the day you pay${thenMonthly(offer)}. ${
            until
              ? `If you pay after ${until}, the next month is added.`
              : "The next month is added within a day."
          }`,
          button: "Pay Now",
        },
      };
    }
    return {
      status: "Pays another way. No card saved.",
      ask: this.cardLater({
        amount: money(offer.total),
        first: new Date(view.chargeStartsOn!),
        today: null,
        zone,
      }),
    };
  }

  /** A card that is charged later. The sheet quotes the mail, so staff read the very promise the business gets. */
  private cardLater(
    p: Omit<Parameters<typeof cardLaterMail>[0], "holdsUntil" | "now">,
  ): PayRequestAsk {
    const holdsUntil = new Date(p.first.getTime() - CATCHUP_TRIAL_MIN_LEAD_MS);
    const mail = cardLaterMail({ ...p, holdsUntil, now: new Date() });
    return { charge: `The email says: “${mail}”`, mail, button: "Add Card" };
  }
}
