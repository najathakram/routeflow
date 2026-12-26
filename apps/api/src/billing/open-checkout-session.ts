import { createHash } from "crypto";
import {
  BadRequestException,
  ConflictException,
  Logger,
  ServiceUnavailableException,
} from "@nestjs/common";
import type Stripe from "stripe";
import type { Tenant, TenantSubscription } from "@prisma/client";
import type { CheckoutStart } from "@routeflow/types";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { LockTimeoutError, LockUnavailableError, withAdvisoryLock } from "../common/db-locks";
import type { PrismaService } from "../prisma/prisma.service";
import type { StripeService } from "./stripe.service";
import {
  TENANT_PRICE_LOCK_FAMILY,
  TENANT_PRICE_LOCK_SELF_SERVE_WAIT_MS,
  TENANT_PRICE_LOCK_WAIT_MS,
} from "./price-lock";
import {
  CARD_BILLING_END_ENTITY,
  CARD_BILLING_STILL_TO_END_ACTION,
} from "./config-snapshot-audit.constants";
import { assertTenantLivePaymentsAllowed } from "./live-payments-wall";
import {
  LOST_CHECKOUTS_SINCE_S,
  STRIPE_CHECKOUT_APPLIED_ACTION,
  STRIPE_CHECKOUT_ASYNC_FAILED_ACTION,
  STRIPE_CHECKOUT_DUPLICATE_ACTION,
  STRIPE_CHECKOUT_ENTITY,
  STRIPE_CHECKOUT_FINISHED_ACTION,
  STRIPE_CHECKOUT_LINK_ENTITY,
  STRIPE_CHECKOUT_LINKED_ACTION,
  STRIPE_CHECKOUT_PAYMENT_PROCESSING_ACTION,
  STRIPE_CHECKOUT_REFUSED_ACTION,
} from "./config-snapshot-audit.constants";
import { PICK_META, readPickSession } from "./self-checkout-plan-pick";
import {
  checkoutStartFromSession,
  checkoutUiMode,
  withCheckoutPolicy,
  type CheckoutSurface,
} from "./checkout-session-params";

/**
 * W-1338 / SA-1267 PR-1: the ONE slot for a business's subscription Checkout Session (admin link and Pay now alike).
 * Under the tenant-price lock the tenant's sessions are listed from Stripe (filtered on `metadata.tenantId`): an open,
 * unexpired, hosted one with the same terms (a hash in its metadata) is reused; any other open one is expired; a
 * complete one the webhook has not applied is "Payment in progress"; a list failure or lock timeout is one coded 503.
 * The idempotency key is the business, its Stripe customer, the terms and the newest session id: a retried create
 * replays, a cancel starts fresh, and two businesses never share a key (Stripe scopes keys to the account).
 * URLs are re-read from Stripe: never stored, logged, audited or put in an error.
 */

const logger = new Logger("OpenCheckoutSession");
const DAY_S = 86_400;
const LIST_PAGE = 100;
/** Sessions older than this are not listed: Stripe caps a session at 24 h, and the idempotency key's predecessor is at most that old. */
const LIST_WINDOW_S = 2 * DAY_S;
/** Pages read per customer (500 sessions). A customer with more fails closed (503): a blind spot is never a green light. */
const LIST_MAX_PAGES = 5;
/** W-2917: how far back the finished-checkout job looks, and the pages it reads (1,000 sessions). */
const FINISHED_WINDOW_S = 7 * DAY_S;
const FINISHED_MAX_PAGES = 10;
/** The markers that mean the webhook's handler (or the hourly parked-checkout job) already owns the session. */
const DECIDED_ACTIONS = [
  STRIPE_CHECKOUT_APPLIED_ACTION,
  STRIPE_CHECKOUT_FINISHED_ACTION,
  STRIPE_CHECKOUT_REFUSED_ACTION,
  STRIPE_CHECKOUT_PAYMENT_PROCESSING_ACTION,
  STRIPE_CHECKOUT_ASYNC_FAILED_ACTION,
];

export interface SlotDeps {
  prisma: PrismaService;
  stripe: StripeService;
}
export interface SessionTerms {
  planKey: string;
  unitAmount: number;
  addonSkus: string[];
  /** The add-on lines as billed (amount and quantity), so a price change under the same SKU is a new term. */
  addonLines: { unitAmount: number; quantity: number }[];
  anchorAt: Date;
  /** SA-1547 PR-5: a plan pick's catalog version. In the hash, so a re-pick of another plan or version is new terms. */
  planVersionId?: string;
  /** AUTOPAY-1 PR-A1 fix 1: a Pay now marker. In the hash, so a marked and an unmarked session are never each other's. */
  payNow?: "active_no_card";
  /** W-2917: paid by hand up to here, so nothing is charged before `anchorAt`. In the hash: never a page that charges today. */
  paidThrough?: Date;
  /** The payment recorded last (its marker id): a later one is new terms, though the dates may not move. */
  lastPayment?: string;
  /** W-2917 P3: a card added in the trial, and the cents it charges today (0 = nothing). Absent on every other offer. */
  chargesToday?: number;
}
export interface OpenLink {
  kind: "card" | "catch_up";
  url: string;
  expiresAt: string;
}
type Sess = Stripe.Checkout.Session;
type SubRow = Pick<
  TenantSubscription,
  "stripeCustomerId" | "stripeSubId" | "catchupState" | "catchupSessionId"
>;

const refusal = (E: typeof ConflictException, code: string, message: string) =>
  new E({ code, message });
const unavailable = () =>
  refusal(
    ServiceUnavailableException,
    API_ERROR_CODES.CHECKOUT_SLOT_UNAVAILABLE,
    "We couldn't reach our payment provider just now. Nothing was changed. Please try again.",
  );
const inProgress = () =>
  refusal(
    ConflictException,
    API_ERROR_CODES.CHECKOUT_PAYMENT_IN_PROGRESS,
    "Payment in progress. Check again in a moment.",
  );
const notExpired = () =>
  refusal(
    ConflictException,
    API_ERROR_CODES.CHECKOUT_LINK_NOT_EXPIRED,
    "The open payment link could not be closed, so nothing was changed. Please try again.",
  );

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const subIdOf = (v: unknown) => (typeof v === "string" ? v : ((v as { id?: string })?.id ?? null));

/** Run `fn` under the tenant-price lock; a timeout or an unreachable lock is the one coded 503 and `fn` never ran. */
export async function underSlotLock<T>(
  tenantId: string,
  fn: () => Promise<T>,
  waitMs = TENANT_PRICE_LOCK_WAIT_MS,
): Promise<T> {
  try {
    const r = await withAdvisoryLock(
      {
        family: TENANT_PRICE_LOCK_FAMILY,
        key: tenantId,
        mode: "wait",
        waitMs,
      },
      fn,
    );
    if (!r.acquired) throw unavailable();
    return r.value;
  } catch (e) {
    if (e instanceof LockTimeoutError || e instanceof LockUnavailableError) throw unavailable();
    throw e;
  }
}

const readRow = (d: SlotDeps, tenantId: string) =>
  d.prisma.tenantSubscription.findUnique({
    where: { tenantId },
    select: {
      stripeCustomerId: true,
      stripeSubId: true,
      catchupState: true,
      catchupSessionId: true,
    },
  }) as Promise<SubRow | null>;

/** Stripe's sessions created since `gte`, newest first, every page up to `maxPages`; `more` = the cap cut the list. */
async function listSessions(
  d: SlotDeps,
  gte: number,
  maxPages: number,
  params: Stripe.Checkout.SessionListParams,
): Promise<{ all: Sess[]; more: boolean }> {
  const all: Sess[] = [];
  let after: string | undefined;
  for (let n = 0; n < maxPages; n++) {
    const page = await d.stripe.client.checkout.sessions.list({
      ...params,
      created: { gte },
      limit: LIST_PAGE,
      ...(after ? { starting_after: after } : {}),
    });
    all.push(...(page.data as Sess[]));
    if (!page.has_more) return { all, more: false };
    after = page.data[page.data.length - 1].id;
  }
  return { all, more: true };
}

/** The business's own sessions, newest first, every page up to the cap. Fails closed: a list error or overflow is the coded 503. */
async function tenantSessions(
  d: SlotDeps,
  tenantId: string,
  customerId: string,
  status?: "open" | "complete",
): Promise<Sess[]> {
  try {
    const { all, more } = await listSessions(
      d,
      Math.floor(Date.now() / 1000) - LIST_WINDOW_S,
      LIST_MAX_PAGES,
      { customer: customerId, ...(status ? { status } : {}) },
    );
    if (more) throw new Error(`more than ${LIST_MAX_PAGES * LIST_PAGE} sessions on one customer`);
    return all.filter((s) => s.metadata?.tenantId === tenantId);
  } catch (err) {
    logger.error(`tenant ${tenantId}: session list failed: ${(err as Error)?.message}`);
    throw unavailable();
  }
}

/** Finished on our own subscription pay page: what `checkout.session.completed` would carry. */
const isFinished = (s: Sess) =>
  s.status === "complete" && !!s.metadata?.tenantId && !!subIdOf(s.subscription);

/** W-2917: the signed-in business's own finished sessions, newest first. The tenant id is the caller's, never a browser's. */
export async function ownFinishedCheckouts(d: SlotDeps, tenantId: string): Promise<Sess[]> {
  const customerId = (await readRow(d, tenantId))?.stripeCustomerId;
  if (!customerId) return [];
  return (await tenantSessions(d, tenantId, customerId, "complete")).filter(isFinished);
}

/**
 * W-2917: every business's finished sessions of the last 7 days, OLDEST first (paid twice keeps the first, as the
 * messages would). Over the cap: an error in the log, and the caller handles what was read.
 */
export async function listFinishedCheckouts(d: SlotDeps): Promise<Sess[]> {
  const { all, more } = await listSessions(
    d,
    Math.floor(Date.now() / 1000) - FINISHED_WINDOW_S,
    FINISHED_MAX_PAGES,
    { status: "complete", expand: ["data.subscription"] },
  );
  if (more)
    logger.error(
      `more finished checkouts than the ${all.length} read: the oldest were not looked at`,
    );
  return all.filter(isFinished).reverse();
}

/** The business's state when this APPLIED row was written; null on a row from before W-2917, which counts as finished. */
export const appliedFrom = (row: { action: string; meta: unknown } | null) =>
  row?.action === STRIPE_CHECKOUT_APPLIED_ACTION
    ? ((row.meta as { from?: Pick<Tenant, "status" | "readOnlyReason"> } | null)?.from ?? null)
    : null;

/**
 * W-2917: the sessions the webhook's handler has not finished with, read in ONE marker query. Skipped: a business this
 * database does not know, a finished, refused, failed or parked session (the hourly job owns parks), an applied one from
 * before the FINISHED marker (its row holds no `from`), an unpaid one already linked, and a duplicate, unless its
 * subscription is known to be still alive (its cancel failed and must run again).
 * `forStaff`: the paid ones from before the release that nothing has applied. They are never acted on, only reported.
 */
export async function unhandledCheckouts(
  d: SlotDeps,
  sessions: Sess[],
): Promise<{ open: Sess[]; forStaff: Sess[] }> {
  if (!sessions.length) return { open: [], forStaff: [] };
  const [rows, tenants] = await Promise.all([
    d.prisma.auditLog.findMany({
      where: {
        OR: [
          {
            entityType: STRIPE_CHECKOUT_ENTITY,
            entityId: { in: sessions.map((s) => s.id) },
            action: { in: [...DECIDED_ACTIONS, STRIPE_CHECKOUT_DUPLICATE_ACTION] },
          },
          {
            entityType: STRIPE_CHECKOUT_LINK_ENTITY,
            entityId: { in: sessions.map((s) => subIdOf(s.subscription)!) },
            action: STRIPE_CHECKOUT_LINKED_ACTION,
          },
        ],
      },
      select: { entityId: true, action: true, meta: true },
    }),
    d.prisma.tenant.findMany({
      where: { id: { in: sessions.map((s) => s.metadata!.tenantId) } },
      select: { id: true },
    }),
  ]);
  // an APPLIED row that names its `from` decides nothing by itself: its FINISHED row does
  const marks = new Set(
    rows.filter((r) => !appliedFrom(r)).map((r) => `${r.action}:${r.entityId}`),
  );
  const begun = new Set(rows.filter(appliedFrom).map((r) => r.entityId));
  const known = new Set(tenants.map((t) => t.id));
  const unhandled = sessions.filter((s) => {
    if (!known.has(s.metadata!.tenantId)) return false;
    if (DECIDED_ACTIONS.some((a) => marks.has(`${a}:${s.id}`))) return false;
    if (marks.has(`${STRIPE_CHECKOUT_DUPLICATE_ACTION}:${s.id}`)) {
      const sub = s.subscription;
      return typeof sub === "object" && sub?.status !== "canceled";
    }
    const linked = marks.has(`${STRIPE_CHECKOUT_LINKED_ACTION}:${subIdOf(s.subscription)}`);
    return !(linked && s.payment_status === "unpaid");
  });
  const before = (s: Sess) => s.created < LOST_CHECKOUTS_SINCE_S && !begun.has(s.id);
  return {
    open: unhandled.filter((s) => !before(s)),
    forStaff: unhandled.filter((s) => before(s) && s.payment_status === "paid"),
  };
}

/**
 * W-2917: the subscriptions RouteFlow itself ended for a business (`end-card-billing.ts` writes the rows). `last` is the
 * one its row stored until then: a door that judged the stored id judges this one when none is stored. `lastConfirmed`
 * is false while that end is still to be finished at Stripe.
 */
export async function endedSubscriptions(
  prisma: PrismaService,
  tenantId: string,
): Promise<{ last: string | null; lastConfirmed: boolean; all: string[] }> {
  const rows = await prisma.auditLog.findMany({
    where: { tenantId, entityType: CARD_BILLING_END_ENTITY },
    orderBy: { createdAt: "desc" },
    select: { id: true, action: true, entityId: true, meta: true },
  });
  const released = rows.filter((r) => r.action === CARD_BILLING_STILL_TO_END_ACTION && r.entityId);
  const stored = released.flatMap((r) => r.entityId ?? []);
  const confirmed = rows.flatMap(
    (r) => (r.meta as { endedSubscriptionIds?: string[] } | null)?.endedSubscriptionIds ?? [],
  );
  const lastConfirmed = rows.some((r) => r.entityId === released[0]?.id);
  return { last: stored[0] ?? null, lastConfirmed, all: [...stored, ...confirmed] };
}

/**
 * A complete session (inside Stripe's 24 h window) whose subscription the webhook has not yet stored. One RouteFlow
 * itself ended since (W-2917) is over, not in progress: it never refuses a new page or a plan change.
 */
async function hasUnapplied(
  d: SlotDeps,
  tenantId: string,
  sessions: Sess[],
  row: SubRow | null,
): Promise<boolean> {
  const waiting = sessions
    .filter((s) => s.status === "complete" && Date.now() / 1000 - s.created < DAY_S)
    .map((s) => subIdOf(s.subscription))
    .filter((id) => id !== (row?.stripeSubId ?? null));
  if (waiting.length === 0) return false;
  const { all } = await endedSubscriptions(d.prisma, tenantId);
  return waiting.some((id) => id === null || !all.includes(id));
}

/** Expire every open session in `sessions`. A failure on a still-live one refuses (a stale session could revert a plan). */
async function closeOpen(d: SlotDeps, tenantId: string, sessions: Sess[]): Promise<void> {
  for (const s of sessions.filter((x) => x.status === "open")) {
    try {
      await d.stripe.client.checkout.sessions.expire(s.id);
    } catch (err) {
      logger.error(`tenant ${tenantId}: expire ${s.id} failed: ${(err as Error)?.message}`);
      if (s.expires_at * 1000 > Date.now()) throw notExpired();
    }
  }
}

/** What the slot bills: the hashed terms and the full create body (without the hash). */
export interface SlotOffer {
  terms: SessionTerms;
  params: Stripe.Checkout.SessionCreateParams;
}
/**
 * Reads the business's terms. The slot calls it ONLY while it holds the tenant-price lock, after the unapplied
 * check (price-lock.ts: lock, then read). It takes no input: a caller gives the slot ids, never values.
 */
export type SlotOfferReader = () => Promise<SlotOffer>;

const termsHash = (terms: SessionTerms, surface: CheckoutSurface) =>
  sha(
    JSON.stringify([
      terms.planKey,
      terms.unitAmount,
      [...terms.addonSkus].sort(),
      terms.addonLines.map((l) => [l.unitAmount, l.quantity]).sort(),
      terms.anchorAt.getTime(),
      checkoutUiMode(surface),
      ...(terms.planVersionId ? [terms.planVersionId] : []),
      ...(terms.payNow ? [`payNow:${terms.payNow}`] : []),
      ...(terms.paidThrough
        ? [`paidThrough:${terms.paidThrough.getTime()}:${terms.lastPayment}`]
        : []),
      ...(terms.chargesToday != null ? [`chargesToday:${terms.chargesToday}`] : []),
    ]),
  ).slice(0, 32);

/**
 * Open (or reuse) the business's one session for the terms `readOffer` returns under the lock.
 * Hosted sessions only are reused: an embedded one has no url to hand a second click.
 */
export async function openCheckoutSession(
  d: SlotDeps,
  a: {
    tenantId: string;
    /**
     * The Stripe customer id, or (a plan pick) a resolver run UNDER the hold after `beforeOffer` has refused: a refused pick
     * creates no customer and no subscription row.
     */
    customerId: string | (() => Promise<string>);
    surface: CheckoutSurface;
    readOffer: SlotOfferReader;
    /**
     * SA-1547 PR-5: refusals a caller must run UNDER the hold, right after the wall and before the first Stripe call (a plan
     * pick's eligibility gate and subscription checks). It throws the coded refusal; it writes nothing.
     */
    beforeOffer?: () => Promise<void>;
  },
): Promise<CheckoutStart> {
  return underSlotLock(
    a.tenantId,
    async () => {
      // W-1464: under the tenant-price lock, before the first Stripe call (the list, the expire, the create)
      await assertTenantLivePaymentsAllowed(d.prisma, a.tenantId);
      await a.beforeOffer?.();
      const customerId = typeof a.customerId === "function" ? await a.customerId() : a.customerId;
      const sessions = await tenantSessions(d, a.tenantId, customerId);
      if (await hasUnapplied(d, a.tenantId, sessions, await readRow(d, a.tenantId)))
        throw inProgress();
      const { terms, params } = await a.readOffer(); // the ONLY term read, under the lock
      // SA-1547 PR-5: a pick session must carry the terms completion applies (ONE validator, shared with completion);
      // refused BEFORE anything is expired or created.
      if (
        params.metadata?.[PICK_META.selfPick] &&
        readPickSession(params.metadata).status !== "PICK"
      ) {
        throw new BadRequestException({
          code: API_ERROR_CODES.SELF_SERVE_PLAN_NOT_ALLOWED,
          message: "A plan pick must name its plan, catalog version and price.",
        });
      }
      const hash = termsHash(terms, a.surface);
      const live = sessions.find(
        (s) =>
          s.status === "open" &&
          !!s.url &&
          s.expires_at * 1000 > Date.now() &&
          s.metadata?.termsHash === hash,
      );
      if (live) return checkoutStartFromSession({ id: live.id, url: live.url });
      await closeOpen(d, a.tenantId, sessions);
      const session = await d.stripe.client.checkout.sessions.create(
        withCheckoutPolicy(
          { ...params, metadata: { ...params.metadata, termsHash: hash } },
          { surface: a.surface },
        ),
        {
          idempotencyKey: `rf-slot-${sha(
            `${a.tenantId}:${customerId}:${hash}:${sessions[0]?.id ?? "none"}`,
          )}`,
        },
      );
      logger.log(`session ${session.id} opened for tenant ${a.tenantId}`);
      return checkoutStartFromSession(session);
    },
    // the tenant's own click waits briefly (the pool is small), the admin link waits as every admin price writer does
    a.surface === "TENANT_SELF" ? TENANT_PRICE_LOCK_SELF_SERVE_WAIT_MS : undefined,
  );
}

/**
 * Expire the business's open sessions before a plan or price change commits. The CALLER holds the tenant-price lock
 * ACROSS the whole change (upgrade, subscribe, downgrade, the plan edit and the fee save all take it before this call
 * and keep it through their write), and the slot reads its terms under the same lock, so a Pay now cannot open a
 * session at the old terms between the expire and the commit. A
 * complete-but-unapplied session or a failed expire refuses the change with a code: completion writes `planKey`
 * from the session's metadata. The unapplied check stays closed for the 24 h a session can still complete in.
 */
export async function expireOpenCheckoutSessions(
  d: SlotDeps,
  tenantId: string,
  /** A subscription row the caller has just read (customer and subscription ids), to spare a second read. */
  known?: Partial<SubRow> | null,
): Promise<void> {
  const row = known === undefined ? await readRow(d, tenantId) : (known as SubRow | null);
  if (!row?.stripeCustomerId) return;
  const sessions = await tenantSessions(d, tenantId, row.stripeCustomerId);
  if (await hasUnapplied(d, tenantId, sessions, row)) throw inProgress();
  await closeOpen(d, tenantId, sessions);
}

/** The business's open payable session (an ordinary one, else the catch-up claim's), or null. Tenant-checked. */
async function findOpen(
  d: SlotDeps,
  tenantId: string,
): Promise<{ s: Sess; kind: OpenLink["kind"] } | null> {
  const row = await readRow(d, tenantId);
  if (!row) return null;
  const live = (s: Sess | undefined | null) =>
    s && s.status === "open" && !!s.url && s.expires_at * 1000 > Date.now() ? s : null;
  if (row.catchupState === "SESSION_OPEN" && row.catchupSessionId) {
    const s = live(await d.stripe.getCheckoutSession(row.catchupSessionId));
    if (s && s.metadata?.tenantId === tenantId) return { s, kind: "catch_up" };
  }
  if (!row.stripeCustomerId) return null;
  const card = live(
    (await tenantSessions(d, tenantId, row.stripeCustomerId, "open")).find((x) => live(x)),
  );
  return card ? { s: card, kind: "card" } : null;
}

export async function readOpenLink(d: SlotDeps, tenantId: string): Promise<OpenLink | null> {
  const found = await findOpen(d, tenantId);
  return found
    ? {
        kind: found.kind,
        url: found.s.url!,
        expiresAt: new Date(found.s.expires_at * 1000).toISOString(),
      }
    : null;
}

/** Cancel link: expire the open session (a catch-up claim is released by Stripe's own `expired` webhook). */
export async function cancelOpenLink(
  d: SlotDeps,
  tenantId: string,
): Promise<{ cancelled: boolean }> {
  return underSlotLock(tenantId, async () => {
    const found = await findOpen(d, tenantId);
    if (!found) return { cancelled: false };
    await closeOpen(d, tenantId, [found.s]);
    return { cancelled: true };
  });
}
