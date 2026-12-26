import {
  BadRequestException,
  ConflictException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Logger,
  Optional,
  Param,
  Post,
  Query,
  ServiceUnavailableException,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { ApiTags, ApiOperation, ApiBearerAuth } from "@nestjs/swagger";
import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  IsArray,
  IsISO8601,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from "class-validator";
import { toCents } from "@routeflow/pricing";
import type {
  CheckoutPickLine,
  CheckoutRequest,
  CheckoutShown,
  CheckoutStart,
  SelfPayView,
} from "@routeflow/types";
import { asPaymentServiceError } from "./payment-service-unreachable";
import { ForgetBillingAnswers } from "./forget-billing-answers.interceptor";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { Roles } from "../auth/decorators/roles.decorator";
import { NoImpersonation } from "../auth/decorators/no-impersonation.decorator";
import { CurrentUser } from "../auth/decorators/current-user.decorator";
import { SubscriptionService } from "./subscription.service";
import { INTERACTIVE_STRIPE_REQUEST, trimBillingViewForRole } from "./subscription-billing-extras";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { ProrationService } from "./proration.service";
import { SubscriptionMutationService, cardFirstUnavailable } from "./subscription-mutation.service";
import { BillingService } from "./billing.service";
import { BillingPaymentsService } from "./billing-payments.service";
import { isLivePaymentsRefusal } from "./live-payments-wall";
import { QuoteDto } from "./dto/quote.dto";
import { SubscribeDto, UpgradeDto, DowngradeDto, EnableAddonDto } from "./dto/mutation.dto";
import { webBaseUrl } from "../config/web-base-url";
import {
  API_BILLING_CANCEL_PATH,
  API_BILLING_RETURN_PATHS,
  billingReturnUrl,
} from "./billing-return-paths";
import { selfPayForViewer } from "./self-checkout-eligibility";
import { CardFirstFlagService } from "./card-first-flag.service";
import { PLAN_PICK_OFF_MESSAGE, planGateRefusal } from "./self-serve-plan-gate";
import { sameInstant } from "./catchup-session-terms";
import { assertRouteAdmission } from "./checkout-admission";
import { IsOptionalNotNull } from "../common/validators/optional-not-null";

import { PermissionBase } from "../auth/permissions/permission.decorators";
/** W2 fix round: one line a confirm listed (name, quantity, the line's month). Only compared, never priced. */
export class CheckoutShownLineDto implements CheckoutPickLine {
  @IsString()
  @MaxLength(200)
  name: string;

  @IsInt()
  @Min(1)
  quantity: number;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  monthly: number;
}

/**
 * AUTOPAY-1 PR-1 (red team 6, the `payment-due/pay` contract; SA C4): the terms the confirm SHOWED. `monthly` is
 * the PLAN's monthly as shown: `selfPay.monthly` for a bodyless Pay now, the quote's `change.monthly` for a plan pick.
 * `firstFullChargeAt` is `selfPay.firstFullChargeAt` or `change.firstChargeAt`. W2 fix round: `checkoutLines` is every
 * line the confirm listed (plan and add-ons), compared line by line with the lines the session would bill. Only
 * COMPARED with the server's fresh terms, never used for pricing. Every key is required (null where the confirm showed
 * none), so a half-filled body cannot match by omission.
 */
export class CheckoutShownTermsDto implements CheckoutShown {
  @ValidateIf((_o, v) => v !== null)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  monthly: number | null;

  @ValidateIf((_o, v) => v !== null)
  @IsISO8601({ strict: true })
  firstFullChargeAt: string | null;

  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => CheckoutShownLineDto)
  checkoutLines: CheckoutShownLineDto[];

  /** W-2917 P3: the dollars a trial's confirm said are taken today. Absent reads as 0. */
  @IsOptionalNotNull()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  chargesToday?: number;
}

/** The one 409 for shown terms that no longer hold: nothing is opened. */
const termsChanged = () =>
  new ConflictException({
    code: API_ERROR_CODES.PAYMENT_TERMS_CHANGED,
    message: "The price, the lines or the first charge date changed since this page loaded.",
  });

/** One line as compared: its name, its quantity and its month in whole cents. */
const lineKey = (l: CheckoutPickLine) => JSON.stringify([l.name, l.quantity, toCents(l.monthly)]);

/** Do the shown terms equal the server's fresh terms (cents, the same instant, the same lines in order)? */
function shownTermsHold(
  shown: CheckoutShownTermsDto,
  fresh: {
    monthly: number | null;
    firstFullChargeAt: Date | string | null;
    lines: CheckoutPickLine[];
    chargesToday?: number;
  },
): boolean {
  const cents = (v: number | null) => (v == null ? null : toCents(v));
  const iso = (v: Date | string | null) => (v == null ? null : new Date(v).toISOString());
  const shownLines = Array.isArray(shown.checkoutLines) ? shown.checkoutLines : null;
  return (
    cents(shown.monthly) === cents(fresh.monthly) &&
    sameInstant(shown.firstFullChargeAt, iso(fresh.firstFullChargeAt)) &&
    // a page that did not say "today" may only open a page that takes nothing today
    (shown.chargesToday ?? 0) === (fresh.chargesToday ?? 0) &&
    shownLines !== null &&
    shownLines.length === fresh.lines.length &&
    shownLines.every((l, i) => lineKey(l) === lineKey(fresh.lines[i]))
  );
}

/**
 * SA-1547 card-first: the checkout body. A plan KEY, and (AUTOPAY-1 PR-1) the shown terms; nothing else: the global
 * pipe's `forbidNonWhitelisted` makes a price, an interval or an add-on a 400 (inside `shown` too). Which keys may be
 * picked is the published catalog's call (`readPickTerms`).
 */
export class CheckoutPlanPickDto implements CheckoutRequest {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  planKey?: string;

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => CheckoutShownTermsDto)
  shown?: CheckoutShownTermsDto;
}

interface AuthUser {
  tenantId: string | null;
  sub?: string;
  /** The token's role (checkout's admission reads it on the quote's CHECKOUT answer). */
  role?: string;
  /** The platform admin's id in a support session (the token's `impersonatedBy`). */
  impersonatedBy?: string;
}

/**
 * Tenant self-service billing (settings-billing + choose-plan). Authenticated
 * operators/admins only. Reads + quotes + the subscribe/upgrade/downgrade/cancel and
 * add-on enable/disable mutations. (Public pricing lives on GET /billing/plans.)
 *
 * SA-778: every mutating route except `quote` (read-like, no state change) carries
 * `@NoImpersonation("billing")`, so a support session can see these pages but not act on them.
 * billing-support-session.pin.spec.ts fails the build when a new mutation lacks it.
 * The quote's CHECKOUT answer is the exception inside `quote`: it checks checkout's own admission
 * (`checkout-admission.ts`), so it refuses whoever the checkout route refuses.
 */
@ApiTags("billing")
@ApiBearerAuth()
@Controller("billing")
@UseInterceptors(ForgetBillingAnswers)
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.OPERATOR)
export class SettingsBillingController {
  private readonly logger = new Logger(SettingsBillingController.name);

  constructor(
    private readonly subscription: SubscriptionService,
    private readonly proration: ProrationService,
    private readonly mutations: SubscriptionMutationService,
    private readonly billing: BillingService,
    private readonly payments: BillingPaymentsService,
    // SA-774: the dark platform switch for card-first (absent or off = today's behaviour).
    @Optional() private readonly cardFirst?: CardFirstFlagService,
  ) {}

  /**
   * These are TENANT self-service views. A platform SUPER_ADMIN satisfies
   * @Roles(OPERATOR) via the role hierarchy but carries no tenant context — reject
   * it explicitly rather than laundering a null tenantId into the query layer (500).
   */
  private tenantIdOf(user: AuthUser): string {
    if (!user.tenantId) {
      throw new ForbiddenException("This billing view requires a tenant context.");
    }
    return user.tenantId;
  }

  @PermissionBase("cross-cutting lookup other areas need (spec-operator-permissions §4.3)")
  @Get("subscription")
  @ApiOperation({ summary: "The tenant's current plan, add-ons and renewal state" })
  async getSubscription(
    @CurrentUser() user: AuthUser & { role?: string },
    // the return from Stripe asks once with `fresh=1`; polls never do
    @Query("fresh") fresh?: string,
  ) {
    // S3: the card, the next charge and the amount are a workspace admin's; an operator keeps the contact's e-mail (who to ask) and the owed marker only.
    const view = await this.subscription.getSubscription(this.tenantIdOf(user), {
      fresh: fresh === "1",
    });
    // SA-1547: Pay now is offered to a workspace admin only, never from a support session (the route refuses one).
    const selfPay = view.selfPay
      ? selfPayForViewer(view.selfPay, {
          role: user.role,
          impersonated: Boolean(user.impersonatedBy),
        })
      : undefined;
    // W2 fix round (after R-666): while Pay now is offered to this viewer, its confirm lists the lines the bodyless session
    // bills, from the checkout's own line builder (never the add-on rows at catalog price). A failed read leaves them null
    // (no confirm), never a failed page.
    const shaped = selfPay
      ? {
          ...view,
          selfPay: selfPay.eligible ? { ...selfPay, ...(await this.payNowLinesOf(user)) } : selfPay,
        }
      : view;
    return trimBillingViewForRole(shaped, user.role);
  }

  @PermissionBase("cross-cutting lookup other areas need (spec-operator-permissions §4.3)")
  @Get("usage")
  @ApiOperation({ summary: "Current-cycle meter usage (seats/routes/scans/msgs)" })
  getUsage(@CurrentUser() user: AuthUser) {
    return this.subscription.getUsage(this.tenantIdOf(user));
  }

  @PermissionBase("cross-cutting lookup other areas need (spec-operator-permissions §4.3)")
  @Get("recommendation")
  @ApiOperation({ summary: "Usage-fit plan recommendation for choose-plan" })
  getRecommendation(@CurrentUser() user: AuthUser) {
    return this.subscription.getRecommendation(this.tenantIdOf(user));
  }

  @PermissionBase("cross-cutting lookup other areas need (spec-operator-permissions §4.3)")
  @Post("quote")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Price a plan + add-on selection at a cycle (choose-plan)" })
  async quote(@CurrentUser() user: AuthUser, @Body() dto: QuoteDto) {
    // No role gate here beyond the class-level @Roles(OPERATOR): a SUPER_ADMIN satisfies that
    // via the role hierarchy but carries no tenant context, so the plan-change preview is
    // simply skipped (`change: null`) rather than 403ing a legitimate quote read.
    const quote = await this.proration.quote(dto);
    const change = user.tenantId
      ? await this.mutations.planChangePreview(user.tenantId, dto.planKey, dto.cycle)
      : null;
    // AUTOPAY-1 PR-1: the server names the route. Card-first ON, a pick the gate sends to Checkout (a business with no
    // card subscription) is paid there: CHECKOUT, with the anchor the session would bill the first full fee on.
    // OFF (or no switch) it stays SUBSCRIBE; an UPGRADE / DOWNGRADE is a card payer's instant switch and is never renamed.
    // C3: `monthly` is the figure the pick session bills (the session's own read: the pinned version and own fee for the
    // plan it is on), never `subtotalMonthly` (the published catalog). Every other action carries both as null.
    // W2 fix round: `checkoutLines` is every line the session bills, the plan's and each add-on's, from the builder the
    // session uses (`checkoutPickLines`); the confirm lists exactly these. Only CHECKOUT carries it.
    // W2.12: the switch is read once. Unreadable and the pick would go to Checkout: PR-G's 503 (its one thrower), with
    // nothing else read; unreadable and anything else quotes exactly as the flag off.
    const flag =
      user.tenantId && change?.action === "SUBSCRIBE" && this.cardFirst
        ? await this.cardFirst.read()
        : "off";
    if (user.tenantId && flag !== "off") {
      const outcome = await this.mutations.planGateOutcome(user.tenantId, "subscribe");
      if (outcome?.kind === "CHECKOUT") {
        // checkout's admission first, in its guards' order: whoever createCheckout refuses gets that refusal here
        this.assertCheckoutAdmission(user);
        if (flag === "unknown") throw cardFirstUnavailable();
        // AUTOPAY-1 W2 (SA on R-644): only where checkout itself would admit the pick. Its own admission, not a copy: a
        // refusal there is the quote's answer (the same 403 reason or coded refusal), with no figure and no date.
        await this.checkoutGate(user, dto.planKey);
        const pick = await this.billing.checkoutPickLines(user.tenantId, dto.planKey);
        return {
          ...quote,
          change: {
            ...change,
            action: "CHECKOUT",
            monthly: pick.monthly,
            checkoutLines: pick.lines,
            checkoutTotal: pick.total,
            firstChargeAt: pick.firstChargeAt,
          },
        };
      }
    }
    return { ...quote, change: change && { ...change, monthly: null, firstChargeAt: null } };
  }

  @PermissionBase("cross-cutting lookup other areas need (spec-operator-permissions §4.3)")
  @Get("proration-preview")
  @ApiOperation({ summary: "Mid-cycle prorated charge to enable an add-on today" })
  async prorationPreview(@CurrentUser() user: AuthUser, @Query("sku") sku: string) {
    const tenantId = this.tenantIdOf(user);
    // `proratedToday` is an ESTIMATE: Stripe's own proration (returned by the enable call) is the
    // authoritative figure. The preview must agree with what enable will DO:
    //  - refused (annual subscription / the plan already includes the add-on): `billing: "REFUSED"`,
    //    `billed: false`, no charge figure, and `refusal` = the SAME `{ code, message }` enable throws;
    //  - UNBILLED (free pilot / Stripe not configured): the add-on is included at no charge, so
    //    there is NO `proratedToday` (null), and the UI must not promise a charge.
    // SA-690: `trial` is true while the tenant's status is TRIAL — the add-on is then on at no
    // charge now and is billed on the card checkout, so the confirm sheet says that instead of a charge.
    const [preview, billing, refusal, trial] = await Promise.all([
      this.proration.prorationPreview(tenantId, sku),
      this.mutations.addonBillingMode(tenantId),
      this.mutations.addonEnableRefusal(tenantId, sku),
      this.mutations.isTrialTenant(tenantId),
    ]);
    if (refusal) {
      return {
        ...preview,
        proratedToday: null,
        billing: "REFUSED",
        billed: false,
        refusal,
        trial,
      };
    }
    // `billing`: STRIPE (card, prorated) | MANUAL (appears on the owner's next invoice) | UNBILLED
    // (free pilot). `billed` is kept for clients that only need "does this cost money".
    const billed = billing !== "UNBILLED";
    return {
      ...preview,
      proratedToday: billed ? preview.proratedToday : null,
      billing,
      billed,
      refusal: null,
      trial,
    };
  }

  @Get("export")
  @Roles(UserRole.TENANT_ADMIN)
  @ApiOperation({ summary: "Export billing data (works while READ_ONLY)" })
  export(@CurrentUser() user: AuthUser) {
    return this.subscription.getExport(this.tenantIdOf(user));
  }

  /**
   * SA-1146 B-4: the Payments list (paid card invoices + RouteFlow invoices, newest first, 12 a page). The tenant is
   * the token's; `cursor` is only a position the service decodes. A read, so a support session may see it.
   */
  @Get("payments")
  @Roles(UserRole.TENANT_ADMIN)
  @ApiOperation({ summary: "Payments list: paid card and RouteFlow invoices, newest first" })
  listPayments(@CurrentUser() user: AuthUser, @Query("cursor") cursor?: string) {
    return this.payments.list(this.tenantIdOf(user), cursor ?? null);
  }

  // ─── Mutations (money-moving — TENANT_ADMIN only, not plain OPERATOR) ────────

  @Post("subscribe")
  @HttpCode(HttpStatus.OK)
  @Roles(UserRole.TENANT_ADMIN)
  @NoImpersonation("billing")
  @ApiOperation({ summary: "Commit a subscription / convert a trial by picking a plan" })
  subscribe(@CurrentUser() user: AuthUser, @Body() dto: SubscribeDto) {
    return this.mutations.subscribe(this.tenantIdOf(user), dto, user.sub);
  }

  @Post("subscription")
  @HttpCode(HttpStatus.OK)
  @Roles(UserRole.TENANT_ADMIN)
  @NoImpersonation("billing")
  @ApiOperation({ summary: "Upgrade to a higher plan (instant + prorated)" })
  upgrade(@CurrentUser() user: AuthUser, @Body() dto: UpgradeDto) {
    return this.mutations.upgrade(this.tenantIdOf(user), dto.planKey, user.sub);
  }

  @Post("subscription/downgrade")
  @HttpCode(HttpStatus.OK)
  @Roles(UserRole.TENANT_ADMIN)
  @NoImpersonation("billing")
  @ApiOperation({ summary: "Schedule a downgrade at period end (nothing deleted)" })
  downgrade(@CurrentUser() user: AuthUser, @Body() dto: DowngradeDto) {
    return this.mutations.downgrade(
      this.tenantIdOf(user),
      dto.targetPlanKey,
      dto.retainedUserIds ?? [],
      user.sub,
    );
  }

  @Post("subscription/cancel")
  @HttpCode(HttpStatus.OK)
  @Roles(UserRole.TENANT_ADMIN)
  @NoImpersonation("billing")
  @ApiOperation({ summary: "Schedule cancellation at period end" })
  cancel(@CurrentUser() user: AuthUser) {
    return this.mutations.cancel(this.tenantIdOf(user), user.sub);
  }

  @Post("subscription/resume")
  @HttpCode(HttpStatus.OK)
  @Roles(UserRole.TENANT_ADMIN)
  @NoImpersonation("billing")
  @ApiOperation({ summary: "Undo a scheduled cancellation" })
  resume(@CurrentUser() user: AuthUser) {
    return this.mutations.resume(this.tenantIdOf(user), user.sub);
  }

  /**
   * R2.9 / SA-1547: Pay now. A Stripe Checkout session for the tenant's pinned plan/price, offered only when the
   * server's own verdict (`selfPay.eligible`, self-checkout-eligibility.ts) says so: an invited LITE business that is not
   * ACTIVE, or a trial-expired READ_ONLY one. A TRIAL with days left adds its card and is charged after the trial (W-2917 P3). The body is optional and takes a
   * plan KEY only (card-first chunk 2): the session is built from that published self-serve plan under the checkout's one
   * hold (nothing is written until it is paid), and the price, interval and add-ons are always the server's. With card-first ON a TRIAL business that picks
   * pays now, like any other pick (nothing is written before payment). Switching plans for a card payer still goes through subscribe/upgrade/downgrade.
   */
  @Post("subscription/checkout")
  @HttpCode(HttpStatus.OK)
  @Roles(UserRole.TENANT_ADMIN)
  @NoImpersonation("billing")
  @ApiOperation({
    summary: "Start a Stripe Checkout session for the tenant's own plan (or a picked one)",
  })
  async createCheckout(@CurrentUser() user: AuthUser, @Body() dto?: CheckoutPlanPickDto) {
    const tenantId = this.tenantIdOf(user);
    const planKey = dto?.planKey;
    // AUTOPAY-1 PR-1 (C5): the shown terms are compared inside the gate, so on BOTH paths before any session is created
    // or reused (a pick's gate runs under the hold, before the slot lists or opens a session)
    const judge = async () => {
      const selfPay = await this.checkoutGate(user, planKey);
      if (dto?.shown) await this.assertShownTermsHold(tenantId, planKey, selfPay, dto.shown);
      return selfPay;
    };
    const gate = async () => {
      await judge();
    };
    const reach = (session: Promise<CheckoutStart>) =>
      session.catch((err: unknown) => {
        throw asPaymentServiceError(err);
      });
    // a plan pick runs the gate itself, under the checkout's hold (and early), after the wall; no pick: as before
    if (planKey)
      return reach(
        this.billing.createCheckoutSession(tenantId, {
          surface: "TENANT_SELF",
          pick: { planKey, gate },
        }),
      );
    const selfPay = await judge();
    // AUTOPAY-1 PR-A1 fix 1: only a Pay now opened under the active_no_card verdict is marked (it books the ledger move).
    // AUTOPAY-1 W1 (item 9): the compare above is the fast refusal (nothing created); the same compare runs again under
    // the hold against a fresh pinned read, so a fee written in between is a 409 too. No shown terms, no recheck.
    const shown = dto?.shown;
    return reach(
      this.billing.createCheckoutSession(tenantId, {
        surface: "TENANT_SELF",
        ...(selfPay?.eligible && selfPay.reason === "active_no_card"
          ? { payNow: "active_no_card" as const }
          : {}),
        ...(shown ? { verify: () => this.assertPinnedTermsHold(tenantId, shown) } : {}),
      }),
    );
  }

  /** W-2917: the browser is back from the pay page. No input: the business is the signed-in one, its sessions are Stripe's. */
  @Post("checkout/finish")
  @HttpCode(HttpStatus.OK)
  @Roles(UserRole.TENANT_ADMIN)
  @NoImpersonation("billing")
  @ApiOperation({ summary: "Apply the business's own finished checkout after the pay page" })
  finishCheckout(@CurrentUser() user: AuthUser) {
    return this.billing.finishCheckout(this.tenantIdOf(user));
  }

  /**
   * AUTOPAY-1 W1 (item 9), fix 1 S4: a bodyless Pay now's shown terms against ONE fresh read under the checkout's hold:
   * the monthly and the lines the session bills (`checkoutPayNowLines`, read-only, no lock of its own, no Stripe call) and
   * the anchor now. An add-on line added or a clock across the 1st since the gate is a 409, before any session.
   */
  private async assertPinnedTermsHold(tenantId: string, shown: CheckoutShownTermsDto) {
    const { firstChargeAt, ...fresh } = await this.billing.checkoutPayNowLines(tenantId);
    if (!shownTermsHold(shown, { ...fresh, firstFullChargeAt: firstChargeAt }))
      throw termsChanged();
  }

  /**
   * AUTOPAY-1 PR-1 (C4/C5, the `payment-due/pay` contract): the confirm's terms must still hold, else 409
   * PAYMENT_TERMS_CHANGED and nothing is opened. Fresh terms: a pick's are the quote's own reads (`checkoutPickLines`
   * and the anchor); a bodyless Pay now's are `selfPay`'s monthly and anchor and `checkoutPayNowLines`. The lines are
   * compared too (W2 fix round).
   */
  private async assertShownTermsHold(
    tenantId: string,
    planKey: string | undefined,
    selfPay: { monthly?: number | null; firstFullChargeAt?: Date | string | null } | undefined,
    shown: CheckoutShownTermsDto,
  ): Promise<void> {
    // the lines are the ones the session would bill, from the checkout's own line builder (plan pick or Pay now)
    const offer = planKey
      ? await this.billing.checkoutPickLines(tenantId, planKey)
      : await this.billing.checkoutPayNowLines(tenantId);
    const fresh = {
      monthly: planKey ? offer.monthly : (selfPay?.monthly ?? null),
      firstFullChargeAt: planKey ? offer.firstChargeAt : (selfPay?.firstFullChargeAt ?? null),
      lines: offer.lines,
      chargesToday: offer.chargesToday,
    };
    if (!shownTermsHold(shown, fresh)) throw termsChanged();
  }

  /** The Pay now confirm's lines and total; null on a failed read (this runs on a billing page read). */
  private async payNowLinesOf(user: AuthUser): Promise<Partial<SelfPayView<Date>>> {
    try {
      const o = await this.billing.checkoutPayNowLines(this.tenantIdOf(user));
      return {
        checkoutLines: o.lines,
        checkoutTotal: o.total,
        // read together, so the date and the money of one confirm are one answer
        ...(o.chargesToday != null && {
          firstFullChargeAt: o.firstChargeAt,
          chargesToday: o.chargesToday,
          chargesTodayFor: o.chargesTodayFor,
        }),
      };
    } catch (err) {
      this.logger.warn(
        `Tenant ${user.tenantId}: the Pay now lines could not be read (${(err as Error).message})`,
      );
      return { checkoutLines: null, checkoutTotal: null };
    }
  }

  /** createCheckout's own admission (its `@Roles` and `@NoImpersonation`), read from its decorators: never a copy. */
  private assertCheckoutAdmission(user: AuthUser): void {
    // The handler itself (what Nest's guards read metadata from), taken without detaching a method; none admits nobody.
    const route = Object.getOwnPropertyDescriptor(
      SettingsBillingController.prototype,
      "createCheckout",
    );
    assertRouteAdmission(user, (route?.value as object | undefined) ?? {});
  }

  /**
   * The server's verdict on this checkout: a session to pay, or (card-first ON, a plan picked) a trial business choosing
   * its plan. Returns the `selfPay` it read (the bodyless Pay now terms). Checkout's admission is checked first, so a caller
   * whose own guards are wider (the quote) cannot reach a verdict checkout would never give.
   */
  private async checkoutGate(user: AuthUser, planKey: string | undefined) {
    this.assertCheckoutAdmission(user);
    const tenantId = this.tenantIdOf(user);
    // SA-1325 Q1: picking a plan is live only with card-first ON (no service counts as OFF); refused before any customer
    if (planKey && (await this.cardFirst?.isEnabled()) !== true) {
      throw new ForbiddenException({ message: PLAN_PICK_OFF_MESSAGE, reason: "plan_pick_off" });
    }
    const { selfPay } = await this.subscription.getSubscription(tenantId);
    // AUTOPAY-1 PR-A1: an ACTIVE business with no card pays the plan it holds (bodyless) once its switch is on; a plan
    // PICK stays refused whatever the verdict, before the eligible early return below would let it through.
    if (planKey && selfPay?.reason === "active_no_card") {
      throw planGateRefusal(API_ERROR_CODES.PLAN_PICK_ASK_FOR_LINK);
    }
    if (selfPay?.eligible) return selfPay;
    if (await this.cardFirst?.isEnabled()) {
      // card-first: a TRIAL with no end date that picks a plan pays now (a bodyless request is still refused)
      if (planKey && selfPay?.reason === "trial_active") return selfPay;
      if (selfPay?.reason === "active_no_card") {
        throw planGateRefusal(API_ERROR_CODES.PLAN_PICK_ASK_FOR_LINK);
      }
    }
    throw new ForbiddenException({
      message:
        "Online payment is not available for this workspace right now - contact us to complete your subscription.",
      reason: selfPay?.reason ?? "unavailable",
    });
  }

  /**
   * SA-733r6 (B4): the Stripe billing portal (update the card) plus, while an invoice is owed, its hosted page (pay it).
   * TENANT_ADMIN only - an operator is told who to ask and gets no action. The read-only guard allow-lists this exact
   * route so an admin can always reach Stripe from a paused workspace.
   */
  @Post("portal")
  @HttpCode(HttpStatus.OK)
  @Roles(UserRole.TENANT_ADMIN)
  @NoImpersonation("billing")
  @ApiOperation({ summary: "Stripe billing portal + the owed invoice's hosted page (admin only)" })
  async createPortal(@CurrentUser() user: AuthUser) {
    const tenantId = this.tenantIdOf(user);
    // allSettled: a failure of one Stripe call must not lose the other (the pay link survives a portal outage and
    // vice versa). Both are capped (#2476) so the route never hangs on Stripe.
    const [portal, pay] = await Promise.allSettled([
      this.billing.createBillingPortalSession(tenantId, INTERACTIVE_STRIPE_REQUEST),
      this.subscription.openInvoiceUrl(tenantId),
    ]);
    const portalUrl = portal.status === "fulfilled" ? portal.value.portalUrl : null;
    const hostedInvoiceUrl = pay.status === "fulfilled" ? pay.value : null;
    // SA-1547 S2: the wall refused the portal, so the hosted invoice URL (a Stripe payment page) is withheld too
    if (portal.status === "rejected" && isLivePaymentsRefusal(portal.reason)) throw portal.reason;
    if (portalUrl || hostedInvoiceUrl) return { portalUrl, hostedInvoiceUrl };
    // Neither is available. A workspace with no Stripe customer (manual / external payment) is a clean 400; a Stripe
    // outage is a retryable 503. Both coded, never a bare 500.
    if (portal.status === "rejected" && portal.reason instanceof BadRequestException) {
      throw new BadRequestException({
        code: API_ERROR_CODES.BILLING_PORTAL_UNAVAILABLE,
        message: "Billing isn't set up online for this workspace.",
      });
    }
    throw new ServiceUnavailableException({
      code: API_ERROR_CODES.BILLING_PORTAL_UNAVAILABLE,
      message: "We couldn't open billing just now. Please try again in a moment.",
    });
  }

  @Post("addons/:sku/enable")
  @HttpCode(HttpStatus.OK)
  @Roles(UserRole.TENANT_ADMIN)
  @NoImpersonation("billing")
  @ApiOperation({ summary: "Enable an add-on (prorated for the current cycle)" })
  enableAddon(
    @CurrentUser() user: AuthUser,
    @Param("sku") sku: string,
    @Body() dto: EnableAddonDto,
  ) {
    return this.mutations.enableAddon(
      this.tenantIdOf(user),
      sku,
      dto.quantity,
      user.sub,
      dto.expectedQuantity,
    );
  }

  @Post("addons/:sku/disable")
  @HttpCode(HttpStatus.OK)
  @Roles(UserRole.TENANT_ADMIN)
  @NoImpersonation("billing")
  @ApiOperation({ summary: "Disable an add-on (history kept read-only)" })
  disableAddon(@CurrentUser() user: AuthUser, @Param("sku") sku: string) {
    return this.mutations.disableAddon(this.tenantIdOf(user), sku, user.sub);
  }
}
