import { ConflictException, Logger, ServiceUnavailableException } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import { requestAuditActor } from "../audit/request-actor";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { assertAmbientTenant } from "../common/ambient-tenant";
import {
  advisoryXactLock,
  concurrentUpdateConflict,
  isLockUnavailableError,
  LockTimeoutError,
  LockUnavailableError,
  withAdvisoryLock,
} from "../common/db-locks";
import { LOCK_UNAVAILABLE_BODY } from "../common/lock-conflict.filter";
import { txConflictState } from "../common/tx-retry";
import { loadCreditExposure } from "../invoices/credit-exposure";
import { API_ERROR_CODES } from "../common/api-error-codes";
import type { EntitlementsService } from "../billing/entitlements.service";
import { CREDIT_LIMIT_MODE_VALUES, type CreditLimitMode } from "../policy/policy-registry";
import type { PolicyService } from "../policy/policy.service";
import type { PrismaService } from "../prisma/prisma.service";
import type { ChannelPrincipal } from "../selling-restrictions/selling-restrictions.core";
import { currentRequestRole } from "../tenant/impersonation-context";
import { noteCreditWatch } from "./credit-watch-response";
import {
  ACTION_LABEL,
  assertWithinCreditLimit,
  isCreditLimitCheckEnabled,
  isCreditLimitExceeded,
  type CreditEnforcementDeps,
  type CreditPointParams,
} from "./credit-limit-guard";

/**
 * W-1963: the ONE place that reads how a business's credit limit is applied (`credit.limitMode`) and the ONE place that
 * judges it: a site table (every place that takes credit or lets goods leave), `judgeCreditAt` (the verdict) and one
 * refusal builder. No other file may call the guard (`credit-sites.spec.ts` census).
 */

/** What the reader needs: the service's own collaborators, passed in (no ambient tenant is assumed on a cron). */
export interface CreditModeDeps {
  prisma: Pick<PrismaService, "getTenantId">;
  entitlements: Pick<EntitlementsService, "hasFlag">;
  logger: Pick<Logger, "error">;
  /** Absent only where a spec builds no policy store: read as unset, which is today's behaviour. */
  policies?: Pick<PolicyService, "resolve">;
}

/**
 * What a site does with the mode: "unset" (nothing stored: today), "off", "watch", "block". A stored mode on a business whose
 * plan does not run the credit check is "off" here (it is not judged), while `stored` still reports what is on file.
 */
export type CreditModeVerdict = CreditLimitMode | "unset";

export interface ResolvedCreditMode {
  /** What is stored for the tenant: null = nothing stored (today). Reported even when not applied (never hidden). */
  stored: CreditLimitMode | null;
  /** The existing plan rule (`creditLimitCheckApplies`, through `isCreditLimitCheckEnabled`): does the check run at all. */
  applied: boolean;
  /** What a site acts on: the stored mode when the check applies, else "off". */
  mode: CreditModeVerdict;
}

/** A stored value that is not one of the three modes reads as unset (null), never as a mode. */
function asCreditMode(value: unknown): CreditLimitMode | null {
  return CREDIT_LIMIT_MODE_VALUES.find((m) => m === value) ?? null;
}

/**
 * The tenant's credit limit mode. Runs BEFORE any transaction opens (the plan rule may read the tenant on its own pooled
 * connection) and carries an EXPLICIT `tenantId` (L-124: with no ambient tenant the cron relies on it), refusing one that
 * disagrees with the ambient tenant. `PolicyService.resolve` never throws: an unreadable store is the default (null = today).
 */
export async function resolveCreditMode(
  deps: CreditModeDeps,
  tenantId: string,
): Promise<ResolvedCreditMode> {
  assertAmbientTenant(deps.prisma, tenantId, "resolveCreditMode");
  const { policies } = deps;
  const stored = policies
    ? asCreditMode(await policies.resolve(tenantId, "credit.limitMode"))
    : null;
  const applied = await isCreditLimitCheckEnabled(deps, tenantId);
  return { stored, applied, mode: applied ? (stored ?? "unset") : "off" };
}

// ─── The site table and the one judge ─────────────────────────────────────────────────────────────

/** What a site does under a mode: nothing, derive + log one line + save, or refuse (409 CREDIT_LIMIT_EXCEEDED). */
export type CreditAct = "allow" | "watch" | "refuse";

export interface CreditSiteRow {
  /**
   * "take" extends credit; "leave" lets accepted goods go out; "correction" moves an order or its invoices onto another
   * customer; "after" is the re-check after a tender that did not record. Only "take" ever refuses.
   */
  kind: "take" | "leave" | "correction" | "after";
  /** What the refusal calls the thing (`ACTION_LABEL`). */
  action: keyof typeof ACTION_LABEL;
  /** Nothing stored: exactly today. */
  unset: CreditAct;
  off: CreditAct;
  watch: CreditAct;
  block: CreditAct;
  /** The write judges an existing order's own total: re-read it (and its customer) under the lock, not the pre-lock read (W-2151). */
  fresh?: true;
}

/** New credit under a chosen mode only: nothing stored and "off" are not judged (today: a new order is not checked). */
const NEW_CREDIT = { unset: "allow", off: "allow", watch: "watch", block: "refuse" } as const;
/** An edit refuses today (nothing stored); "off" means off and saves; "watch" saves with a line; "block" refuses. */
const EDIT_CREDIT = { unset: "refuse", off: "allow", watch: "watch", block: "refuse" } as const;
/**
 * Goods out, a correction and an after-tender re-check never refuse: Watch records, and so does Block (Q3: the goods still
 * go out, the move still lands; the record is the flag). Unset and off are today: nothing is read.
 */
const RECORD_ONLY = { unset: "allow", off: "allow", watch: "watch", block: "watch" } as const;

const CREDIT_MODES = ["unset", "off", "watch", "block"] as const;

/**
 * One row per credit-taking or credit-leaving site that exists at this slice (a new site is a new row, never a new
 * guard call). Standing orders, reopen and Deliver again joined in C4, reopening a stop in W-2191.
 */
export const CREDIT_SITES = {
  "order.create": { kind: "take", action: "order", ...NEW_CREDIT },
  "order.promote": { kind: "take", action: "order", fresh: true, ...NEW_CREDIT },
  "standing.create": { kind: "take", action: "order", ...NEW_CREDIT },
  "order.reopen": { kind: "take", action: "order", fresh: true, ...NEW_CREDIT },
  "order.deliverAgain": { kind: "take", action: "delivery", fresh: true, ...NEW_CREDIT },
  "stop.reopen": { kind: "take", action: "order", fresh: true, ...NEW_CREDIT },
  "invoice.issue": { kind: "take", action: "invoice", ...NEW_CREDIT },
  "order.edit": { kind: "take", action: "edit", ...EDIT_CREDIT },
  "order.atDoorChange": { kind: "take", action: "edit", ...EDIT_CREDIT },
  "invoice.raise": { kind: "take", action: "edit", ...EDIT_CREDIT },
  "order.dispatch": { kind: "leave", action: "delivery", ...RECORD_ONLY },
  "counter.handover": { kind: "leave", action: "delivery", ...RECORD_ONLY },
  "order.rehome": { kind: "correction", action: "edit", ...RECORD_ONLY },
  "customer.merge": { kind: "correction", action: "edit", ...RECORD_ONLY },
  "order.afterTender": { kind: "after", action: "order", ...RECORD_ONLY },
  "handover.afterTender": { kind: "after", action: "delivery", ...RECORD_ONLY },
} as const satisfies Record<string, CreditSiteRow>;

export type CreditSiteName = keyof typeof CREDIT_SITES;

/** Does the site do anything under this mode (a site that does nothing reads nothing more)? */
export function creditSiteActs(site: CreditSiteName, check: CreditCheck): boolean {
  return siteRow(site)[creditModeOf(check)] !== "allow";
}

/** A site the table does not carry (or none at all) is a bug in the caller: refused, nothing read. */
function siteRow(site: string): CreditSiteRow {
  if (typeof site !== "string" || !Object.prototype.hasOwnProperty.call(CREDIT_SITES, site))
    throw new Error(`credit site not named in the table: ${String(site)}`);
  return CREDIT_SITES[site as CreditSiteName];
}

/**
 * What an edit-style caller carries from before its transaction: the resolved mode. A legacy boolean is still read:
 * `true` = the check runs as it always has (the unset row), `false` / absent = not judged.
 */
export type CreditCheck = ResolvedCreditMode | boolean | undefined;

export function creditModeOf(check: CreditCheck): CreditModeVerdict {
  if (typeof check === "object") return check.mode;
  return check ? "unset" : "off";
}

/** `resolveCreditMode` for the ambient tenant; no tenant at all reads as unset (the check runs, as it always has). */
export async function resolveCreditModeAmbient(deps: CreditModeDeps): Promise<ResolvedCreditMode> {
  const tenantId = deps.prisma.getTenantId();
  return tenantId
    ? resolveCreditMode(deps, tenantId)
    : { stored: null, applied: true, mode: "unset" };
}

/**
 * The mode for a caller whose collaborators are optional (a thin construction in a spec): unwired or unreadable = `undefined`
 * = not judged, and the write is never affected.
 */
export async function resolveCreditModeIfWired(
  deps: Omit<CreditModeDeps, "entitlements"> & { entitlements?: CreditModeDeps["entitlements"] },
  tenantId: string,
): Promise<ResolvedCreditMode | undefined> {
  if (!deps.policies || !deps.entitlements) return undefined;
  try {
    return await resolveCreditMode(deps as CreditModeDeps, tenantId);
  } catch {
    return undefined;
  }
}

// ─── The one refusal builder ──────────────────────────────────────────────────────────────────────

/** Only office staff see the limit and what is counted toward it. A driver, a buyer and a cron do not. */
const OFFICE_ROLES: ReadonlySet<string> = new Set([
  UserRole.SUPER_ADMIN,
  UserRole.TENANT_ADMIN,
  UserRole.OPERATOR,
]);

/** The sentence anyone but office staff reads when a new order or invoice is refused. One copy, so a copy pass is one edit. */
export const CREDIT_REFUSED_PLACE_COPY =
  "This order can't be placed right now. Please contact your account manager.";
/** The sentence anyone but office staff reads when a change to an order is refused. */
export const CREDIT_REFUSED_EDIT_COPY =
  "This order can't be changed right now. Please contact your account manager.";

/**
 * Who sees figures in a refusal: a positively office-staff principal (never a buyer-portal one, never a driver, never an
 * unknown role). Not passed (`undefined`) = the signed-in request's role; an explicit `null` (a system caller) or no
 * request context at all (a cron) sees none.
 */
export function creditFiguresVisible(principal?: ChannelPrincipal | null): boolean {
  const who = principal === undefined ? { role: currentRequestRole() } : principal;
  return !!who && who.type !== "BUYER" && who.role != null && OFFICE_ROLES.has(who.role);
}

/** What a figure-less refusal tells the client it refused (a closed set, never a figure): picks its fixed sentence. */
export type CreditRefusedAction = keyof typeof ACTION_LABEL;

/** EVERY credit refusal is built here: the figures for office staff, one generic sentence for anyone else. */
export function buildCreditRefusal(
  over: { action: CreditRefusedAction; limit: number; exposure: number },
  figures: boolean,
): ConflictException {
  if (!figures)
    return new ConflictException({
      code: API_ERROR_CODES.CREDIT_LIMIT_REFUSED,
      message: over.action === "edit" ? CREDIT_REFUSED_EDIT_COPY : CREDIT_REFUSED_PLACE_COPY,
      action: over.action,
    });
  return new ConflictException({
    code: API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED,
    message:
      `This ${over.action} would take the customer's exposure to ${roundMoney(over.exposure).toFixed(2)}, ` +
      `over their credit limit of ${roundMoney(over.limit).toFixed(2)}.`,
    limit: over.limit,
    exposure: over.exposure,
  });
}

// ─── The judge ────────────────────────────────────────────────────────────────────────────────────

export type CreditVerdict = "allow" | "watch";

/** What a Watch record is filed against. */
export interface CreditEntity {
  type: "Order" | "Invoice" | "Customer";
  id: string;
}

/** An over-limit write the mode saved anyway: the figures, and where it happened. */
export interface CreditWatchHit {
  site: CreditSiteName;
  customerId: string;
  limit: number;
  counted: number;
  entity?: CreditEntity;
  /** The other orders a grouped write revived (the entity is the first): written to the row's meta only when present. */
  orderIds?: string[];
  ref?: string;
  actor?: { userId?: string | null; impersonatedBy?: string | null };
  /** For the one error line a failed record writes. */
  tenantId?: string | null;
}

/** What `judgeCreditAt` reads: the client the exposure is read on (an edit's transaction), and the mode resolved BEFORE it. */
export interface CreditJudgeCtx {
  db: unknown;
  check: CreditCheck;
  logger: Pick<Logger, "warn" | "error">;
  tenantId?: string | null;
  /** Called with the over-limit figures when the verdict is "watch" (the create path records once the order exists). */
  onWatch?: (hit: CreditWatchHit) => void;
  /** Record the hit before returning: `true` = `db` is the write's own transaction; a prisma = open a short one. */
  record?: true | RecordPrisma;
  /** A read only (a preview, a re-check that records on its own): no response block, no record. */
  silent?: boolean;
}

/** The write's facts. `excludeOrderId` = the order being edited or sent out (absent = a NEW order). */
export interface CreditFacts {
  customerId: string;
  projectedTotal: number;
  /**
   * W-2907: the edited order's total before the edit, read under its lock. An edit that doesn't raise it is never refused:
   * over the limit it is saved and recorded. Absent (a new order): judged.
   */
  storedTotal?: number;
  /**
   * W-2801: the total a refusal is judged on when it is lower than `projectedTotal` (an edit's `totalWithoutKeptPieces`),
   * read only when `projectedTotal` is over the limit. The write is then saved and recorded, never refused.
   */
  refusalTotal?: () => Promise<number>;
  /** W-3068: `projectedTotal` without the wrong tax the save puts right (`creditTotalOf`): what counts as a raise over `storedTotal`. */
  raisedTotal?: () => Promise<number>;
  /** W-3068: what a caller took off `projectedTotal` as wrong tax the save puts right: not judged, but in the figure a person reads. */
  leftOut?: number;
  excludeOrderId?: string | null;
  /** The edited order's issued invoices survive the edit untouched (a delivered, partially invoiced order). */
  invoicesSurviveEdit?: boolean;
  principal?: ChannelPrincipal | null;
  /** A read-only look (the What changes preview): nothing is logged, and a later watch record skips it. */
  preview?: boolean;
  /** What a record is filed against. Absent: the order being edited or sent out (`excludeOrderId`), else nothing is filed. */
  entity?: CreditEntity;
  /** The other orders a grouped write revived, named in the watch row's meta (see `CreditWatchHit.orderIds`). */
  orderIds?: string[];
  /** Tells apart two hits at one site on one entity (a move onto customer B is not a move onto customer C). */
  ref?: string;
  /** A move: `projectedTotal` is what it just ADDED; judged like a new order (adds a positive amount and the customer is over the limit after). */
  moved?: boolean;
  /** Who a record names (the caller knows better than the request context, e.g. a till session). */
  actor?: { userId?: string | null; impersonatedBy?: string | null };
}

/**
 * The verdict at one site under the resolved mode: the site row says nothing, a logged "would deny" (watch: saved), or a
 * refusal. The limit figure is the one existing guard (`assertWithinCreditLimit` over `loadCreditExposure`): no second
 * formula. A refusal is rebuilt through `buildCreditRefusal`, so the figures reach office staff only. The mode is resolved
 * by the caller BEFORE any transaction opens (`resolveCreditMode`); this runs inside the write's transaction when it must.
 * A watch that cannot reach a verdict logs an error and allows: it never breaks a save that works today.
 */
export async function judgeCreditAt(
  site: CreditSiteName,
  ctx: CreditJudgeCtx,
  facts: CreditFacts,
): Promise<CreditVerdict> {
  const row = siteRow(site);
  const act = row[creditModeOf(ctx.check)];
  if (act === "allow") return "allow";
  const judge = (total: number) =>
    assertWithinCreditLimit(ctx.db, facts.customerId, facts.excludeOrderId ?? null, total, true, {
      action: row.action,
      invoicesSurviveEdit: facts.invoicesSurviveEdit,
      movedIn: facts.moved ? facts.projectedTotal : undefined,
    });
  try {
    await judge(facts.projectedTotal);
    return "allow";
  } catch (e) {
    if (!isCreditLimitExceeded(e)) {
      if (act === "refuse") throw e;
      ctx.logger.error(
        `credit check unavailable, allowing (dark): tenant=${ctx.tenantId ?? "-"} customer=${facts.customerId} site=${site}`,
        e,
      );
      return "allow";
    }
    const { storedTotal, projectedTotal, leftOut = 0 } = facts;
    // W-3068: a person reads the balance the save would leave: `more` = the tax put right that the judged total leaves out
    const figures = async (over: ConflictException, judged: number, more: number) =>
      (
        (more > 0 && (await overLimitAt(judge, roundMoney(judged + more)))) ||
        over
      ).getResponse() as { limit: number; exposure: number };
    if (act === "refuse") {
      const raisedTotal = (await facts.raisedTotal?.()) ?? projectedTotal;
      if (storedTotal == null || roundMoney(raisedTotal) > roundMoney(storedTotal)) {
        const judged = (await facts.refusalTotal?.()) ?? projectedTotal;
        const over = facts.refusalTotal ? await overLimitAt(judge, judged) : e;
        if (over)
          throw buildCreditRefusal(
            {
              ...(await figures(over, judged, leftOut + projectedTotal - raisedTotal)),
              action: row.action,
            },
            creditFiguresVisible(facts.principal),
          );
      }
    }
    const { limit, exposure } = await figures(e, projectedTotal, leftOut);
    if (facts.preview) return "watch"; // a read-only look: no line, no block, no record
    const hit: CreditWatchHit = {
      site,
      customerId: facts.customerId,
      limit,
      counted: exposure,
      entity:
        facts.entity ??
        (facts.excludeOrderId ? { type: "Order", id: facts.excludeOrderId } : undefined),
      ...(facts.orderIds ? { orderIds: facts.orderIds } : {}),
      ref: facts.ref,
      actor: facts.actor,
      tenantId: ctx.tenantId,
    };
    if (ctx.silent) {
      ctx.onWatch?.(hit);
      return "watch";
    }
    ctx.logger.warn(
      `credit limit watch: over the limit at ${site}, saved: tenant=${ctx.tenantId ?? "-"} ` +
        `customer=${facts.customerId} counted=${exposure} limit=${limit}`,
    );
    // Figures to office staff only: the block rides the response only when the one visibility rule says so.
    // Only a real write (one that records or hands its hit on) answers with it: the read-only What-changes preview passes neither.
    if (act === "watch" && (ctx.record || ctx.onWatch) && creditFiguresVisible(facts.principal))
      noteCreditWatch({ state: "over", limit, counted: exposure });
    ctx.onWatch?.(hit);
    if (ctx.record && hit.entity)
      await recordCreditWatch(ctx.record === true ? { tx: ctx.db } : ctx.record, hit, hit.entity, {
        bestEffort: act === "refuse" || creditModeOf(ctx.check) === "watch",
      });
    return "watch";
  }
}

/** The over-limit refusal at `total`, or null when it fits. Anything else it throws is thrown on. */
async function overLimitAt(judge: (total: number) => Promise<void>, total: number) {
  try {
    await judge(total);
    return null;
  } catch (e) {
    if (isCreditLimitExceeded(e)) return e;
    throw e;
  }
}

/**
 * The credit check at a site that runs OUTSIDE any transaction (a new order, a draft's promotion, a plain invoice's issue, a
 * delivery): reads the mode FIRST (a site that does nothing under any mode reads nothing), then `judgeCreditAt` on the
 * tenant's client. No tenant = not judged. An unreadable mode is logged and allows; only a refusal under "block" fails the
 * caller. Runs BEFORE any write / stock transaction, so nothing is half-committed and no second pooled connection is taken
 * inside a tx.
 *
 * ⚠ `block` cannot be stored yet (`CREDIT_LIMIT_MODE_WRITABLE`); an OPERATOR-role `completeStop` marks orders DELIVERED ungated.
 * The gate itself takes no lock (it is the cheap early refusal). Under Block with a limit set, a write that passes it hands its
 * caller a `CreditHold` (`p.lock`): the caller takes the customer-credit lock and judges again inside its own write (C3).
 */
export async function judgeCreditPoint(
  site: CreditSiteName,
  deps: CreditEnforcementDeps,
  p: CreditPointParams & {
    tenantId: string | null | undefined;
    entity?: CreditEntity;
    orderIds?: string[];
  },
): Promise<CreditVerdict> {
  const { onWatch, lock, ...facts } = p; // onWatch set: the caller records the hit; absent: recorded here against `excludeOrderId`
  const row = siteRow(site);
  const tenantId = p.tenantId;
  if (!tenantId) return "allow";
  if (CREDIT_MODES.every((m) => row[m] === "allow")) return "allow";
  let check: ResolvedCreditMode;
  try {
    check = await resolveCreditMode(deps, tenantId);
  } catch (err) {
    deps.logger.error(
      `credit enforcement switch unreadable (treated as off): tenant=${tenantId}`,
      err,
    );
    return "allow";
  }
  if (!creditSiteActs(site, check)) return "allow";
  const verdict = await judgeCreditAt(
    site,
    {
      db: deps.prisma.forTenant(),
      check,
      logger: deps.logger,
      tenantId,
      onWatch,
      record: onWatch ? undefined : deps.prisma,
    },
    facts,
  );
  if (lock && creditLockApplies(site, check))
    lock(creditHoldOf(site, deps, check, tenantId, facts));
  return verdict;
}

// ─── The customer lock (C3) ───────────────────────────────────────────────────────────────────────

/** How long a write waits for the customer-credit lock, both forms (the xact form's `lock_timeout` is the same 5 s). */
export const CREDIT_LOCK_WAIT_MS = 5_000;

/** The one key of the lock: a customer of a business. */
const creditLockKey = (tenantId: string, customerId: string) => `${tenantId}:${customerId}`;

/** The coded retryable 503 a busy lock answers, in both forms; nothing was saved. */
export const creditLockBusy = () => new ServiceUnavailableException({ ...LOCK_UNAVAILABLE_BODY });

/** Only a refusing site under Block holds the lock: every other mode (and unset) runs exactly the statements it ran before. */
export function creditLockApplies(site: CreditSiteName, check: CreditCheck): boolean {
  return creditModeOf(check) === "block" && siteRow(site).block === "refuse";
}

/** A customer with no limit is never judged, so it takes no lock. */
async function hasCreditLimit(db: any, customerId: string): Promise<boolean> {
  const row = await db.customer.findFirst({
    where: { id: customerId },
    select: { creditLimit: true },
  });
  return row?.creditLimit != null;
}

/** The customers whose xact lock each open transaction holds (read by `assertCreditKeyCurrent`; gone with the transaction). */
const lockedIn = new WeakMap<object, Set<string>>();

/**
 * The transaction form (READ COMMITTED writes): `pg_advisory_xact_lock` on the customer, taken BEFORE any row lock and after the
 * returns lock (callers: the lock order in db-locks.ts). A wait past `lock_timeout` is the coded 503. Returns whether it is held.
 */
export async function lockCreditInTx(
  tx: any,
  site: CreditSiteName,
  check: CreditCheck,
  { tenantId, customerId }: { tenantId?: string | null; customerId: string },
): Promise<boolean> {
  if (!tenantId || !creditLockApplies(site, check) || !(await hasCreditLimit(tx, customerId)))
    return false;
  try {
    await advisoryXactLock(tx, "customer-credit", creditLockKey(tenantId, customerId));
  } catch (e) {
    throw isLockUnavailableError(e) ? creditLockBusy() : e;
  }
  const held = lockedIn.get(tx) ?? new Set<string>();
  lockedIn.set(tx, held.add(customerId));
  return true;
}

/**
 * An edit took the lock for the customer it read before its transaction: after the Order row lock, the order must still belong
 * to that customer. If a move committed in between, the lock guards the wrong customer: the retryable conflict, and the retry
 * reads (and locks, and judges) the new one. Reads nothing when no lock was taken.
 */
export async function assertCreditKeyCurrent(tx: any, orderId: string, customerId: string) {
  if (!lockedIn.get(tx)?.has(customerId)) return;
  const row = await tx.order.findUnique({ where: { id: orderId }, select: { customerId: true } });
  if (row && row.customerId !== customerId) throw concurrentUpdateConflict("CREDIT_CUSTOMER_MOVED");
}

/**
 * A `fresh` site judges the order's total and customer as they are NOW, under the lock: an edit that committed between the
 * pre-lock read and the lock is judged at its new total. A customer that moved means the lock guards the wrong key: the
 * retryable conflict (the retry locks and judges the new one).
 */
async function freshFacts(db: any, site: CreditSiteName, facts: CreditFacts): Promise<CreditFacts> {
  if (!siteRow(site).fresh || !facts.excludeOrderId) return facts;
  const row = await db.order.findUnique({
    where: { id: facts.excludeOrderId },
    select: { customerId: true, total: true },
  });
  if (!row) return facts; // gone: the write's own claim answers it
  if (row.customerId !== facts.customerId) throw concurrentUpdateConflict("CREDIT_CUSTOMER_MOVED");
  return { ...facts, projectedTotal: roundMoney(Number(row.total)) };
}

/** Lock, then judge on the same transaction (L-301): the read that decides is taken after the lock, the write follows it. */
export async function judgeCreditUnderLock(
  tx: any,
  site: CreditSiteName,
  ctx: {
    check: CreditCheck;
    logger: CreditJudgeCtx["logger"];
    tenantId: string | null | undefined;
  },
  facts: CreditFacts,
): Promise<void> {
  if (
    !(await lockCreditInTx(tx, site, ctx.check, {
      tenantId: ctx.tenantId,
      customerId: facts.customerId,
    }))
  )
    return;
  await judgeCreditAt(
    site,
    { db: tx, check: ctx.check, logger: ctx.logger, tenantId: ctx.tenantId },
    await freshFacts(tx, site, facts),
  );
}

/**
 * The session form (Serializable writes: a racing READ COMMITTED create is invisible to their snapshot, so the lock is taken
 * BEFORE the transaction opens, around the whole attempt loop, and the judge reads fresh under it). Never call it from code
 * that holds the xact form of the same key (they conflict; `order-lock-callers.guard.spec.ts` pins it).
 */
export async function underCreditSession<T>(
  deps: CreditEnforcementDeps,
  site: CreditSiteName,
  check: CreditCheck,
  tenantId: string,
  facts: CreditFacts,
  run: () => Promise<T>,
): Promise<T> {
  const db = deps.prisma.forTenant();
  if (!creditLockApplies(site, check) || !(await hasCreditLimit(db, facts.customerId)))
    return run();
  try {
    const held = await withAdvisoryLock(
      {
        family: "customer-credit",
        key: creditLockKey(tenantId, facts.customerId),
        mode: "wait",
        waitMs: CREDIT_LOCK_WAIT_MS,
      },
      async () => {
        await judgeCreditAt(
          site,
          { db, check, logger: deps.logger, tenantId },
          await freshFacts(db, site, facts),
        );
        return run();
      },
    );
    if (held.acquired) return held.value;
  } catch (e) {
    if (!(e instanceof LockTimeoutError || e instanceof LockUnavailableError)) throw e;
  }
  throw creditLockBusy();
}

/** What Watch does at a site, used to look at an overrun without refusing it. */
const WATCH_LOOK = { stored: "watch", applied: true, mode: "watch" } as const;

/**
 * After something that cannot be taken back (the invoice email went) only the write's OWN error may stop it. Any credit failure
 * (mode, facts, limit, lock, judge, record) is "no verdict": one line (site, entity, tenant, error kind, no figures), and the
 * write runs, exactly once. If it already started, its result or its error is final (a failed lock release after its success
 * still returns the result). `credit` gets a once-only `run`.
 */
export async function afterDeliveryNoVerdict<T>(
  deps: Pick<CreditEnforcementDeps, "logger">,
  at: { site: CreditSiteName; entity?: CreditEntity; tenantId?: string | null },
  run: () => Promise<T>,
  credit: (once: () => Promise<T>) => Promise<T>,
): Promise<T> {
  const s: { ok?: { v: T }; err?: { e: unknown } } = {};
  const once = async () => {
    try {
      return (s.ok = { v: await run() }).v;
    } catch (e) {
      s.err = { e };
      throw e;
    }
  };
  try {
    return await credit(once);
  } catch (e) {
    if (s.err) throw s.err.e;
    deps.logger.error(
      `credit check failed after delivery, the write went ahead: site=${at.site} ` +
        `entity=${at.entity ? `${at.entity.type}:${at.entity.id}` : "-"} tenant=${at.tenantId ?? "-"} error=${errorKindOf(e)}`,
    );
    return s.ok ? s.ok.v : once();
  }
}

/**
 * The session form for a write that runs AFTER something that cannot be taken back (the invoice email went): it never
 * refuses for credit, and no credit failure stops it (`afterDeliveryNoVerdict`). Tries the lock; a busy lock, like a free one,
 * still judges (as Watch would: silent, so no response block and the figures stay with the record), runs the write, then
 * records a real overrun once (the record's own key). Not held across the email: the caller takes this only once it is delivered.
 */
export function underCreditAfterDelivery<T>(
  deps: CreditEnforcementDeps,
  site: CreditSiteName,
  check: CreditCheck,
  tenantId: string,
  facts: CreditFacts,
  run: () => Promise<T>,
): Promise<T> {
  return afterDeliveryNoVerdict(
    deps,
    { site, entity: facts.entity, tenantId },
    run,
    async (once) => {
      const db = deps.prisma.forTenant();
      if (!creditLockApplies(site, check) || !(await hasCreditLimit(db, facts.customerId)))
        return once();
      const seen: { hit?: CreditWatchHit; started?: boolean } = {};
      const judge = () =>
        judgeCreditAt(
          site,
          {
            db,
            check: WATCH_LOOK,
            logger: deps.logger,
            tenantId,
            silent: true,
            onWatch: (h) => (seen.hit = h),
          },
          facts,
        );
      let out: { value: T } | undefined;
      let done: { value: T } | undefined; // the write's result: it stands even if releasing the lock throws after it
      try {
        const key = creditLockKey(tenantId, facts.customerId);
        // W-2161: a real try-lock (no 5 s wait): the email already went, so a busy lock is judged without it, at once
        const held = await withAdvisoryLock(
          { family: "customer-credit", key, mode: "try" },
          async () => {
            await judge();
            seen.started = true;
            return (done = { value: await once() }).value;
          },
        );
        if (held.acquired) out = { value: held.value };
      } catch (e) {
        if (done)
          out = done; // release threw after the write: the overrun is still recorded below
        else if (
          seen.started ||
          !(e instanceof LockTimeoutError || e instanceof LockUnavailableError)
        )
          throw e;
      }
      if (!out) {
        await judge(); // no verdict under the lock, but a real overrun is still recorded
        out = { value: await once() };
      }
      await recordCreditWatch(deps.prisma, seen.hit, seen.hit?.entity, { bestEffort: true });
      return out.value;
    },
  );
}

/** What a site that passed its gate under Block is handed: the two forms of the lock, bound to its facts. */
export interface CreditHold {
  /** In the write's own transaction: lock, then judge on it. */
  inTx(tx: unknown): Promise<void>;
  /** Around a Serializable write: lock, judge fresh, then run it. */
  session<T>(run: () => Promise<T>): Promise<T>;
}

/** The hold of a write, or its plain run when no gate handed one. */
export const underHold = <T>(hold: CreditHold | undefined, run: () => Promise<T>): Promise<T> =>
  hold ? hold.session(run) : run();

function creditHoldOf(
  site: CreditSiteName,
  deps: CreditEnforcementDeps,
  check: CreditCheck,
  tenantId: string,
  facts: CreditFacts,
): CreditHold {
  return {
    inTx: (tx) => judgeCreditUnderLock(tx, site, { check, logger: deps.logger, tenantId }, facts),
    session: (run) => underCreditSession(deps, site, check, tenantId, facts, run),
  };
}

// ─── The Watch record ─────────────────────────────────────────────────────────────────────────────

const watchLogger = new Logger("CreditWatch");

/** A Prisma `code` or a Postgres SQLSTATE if there is one, else the error's `name`: never its message. */
function errorKindOf(err: unknown): string {
  const e = err as { code?: unknown; name?: unknown; cause?: { code?: unknown } } | null;
  const code = e?.code ?? e?.cause?.code;
  const kind = typeof code === "string" || typeof code === "number" ? String(code) : e?.name;
  return typeof kind === "string" && /^[\w.-]{1,64}$/.test(kind) ? kind : "unknown";
}

/** Where a record is written: the write's own transaction, or a prisma that opens a short one. */
type RecordPrisma = object;
type RecordVia = { tx: unknown } | RecordPrisma;

/**
 * ONE `CREDIT_LIMIT_WATCH` audit row per entity per site (and per `ref`): lock -> findFirst -> create, a pure leaf under a
 * `counter-tender` family key (the after-tender row's precedent, SA-877), so a retried write leaves one row. AuditLog has no
 * unique key to catch a duplicate on. Figures live in the row's meta; no screen reads them in C2, and the row is not in the
 * audit event registry, so neither audit read route returns it. Never throws on its own transaction (an alert never fails
 * the save); on the write's own transaction a failed insert is the write's failure, as for every row it writes.
 * An absent hit is a no-op, so a caller can record unconditionally.
 */
export async function recordCreditWatch(
  via: RecordVia,
  hit: CreditWatchHit | undefined,
  entity: CreditEntity | undefined = hit?.entity,
  /** `bestEffort` (mode watch): a failed insert on the write's own transaction is rolled back to a savepoint and logged, never thrown. */
  opts: { bestEffort?: boolean } = {},
): Promise<void> {
  if (!hit || !entity) return;
  const key = hit.ref ? `${hit.site}:${hit.ref}` : hit.site;
  const write = async (tx: any): Promise<void> => {
    await advisoryXactLock(tx, "counter-tender", `watch:${key}:${entity.id}`);
    const where = {
      action: AUDIT_ACTIONS.CREDIT_LIMIT_WATCH,
      entityType: entity.type,
      entityId: entity.id,
      meta: { path: ["key"], equals: key },
    };
    if (await tx.auditLog.findFirst({ where, select: { id: true } })) return;
    const actor = hit.actor ?? requestAuditActor();
    await tx.auditLog.create({
      data: {
        action: AUDIT_ACTIONS.CREDIT_LIMIT_WATCH,
        entityType: entity.type,
        entityId: entity.id,
        userId: actor.userId ?? null,
        impersonatedBy: actor.impersonatedBy ?? null,
        meta: {
          site: hit.site,
          key,
          customerId: hit.customerId,
          limit: hit.limit,
          counted: hit.counted,
          ...(hit.orderIds ? { orderIds: hit.orderIds } : {}),
        },
      },
    });
  };
  const logFailure = (err: unknown) =>
    // The one count of a lost record (no metrics counter exists): ONE string, no figures, no customer names, and never the
    // error's message or object (a driver message can quote the row): only its code or name.
    watchLogger.error(
      `credit watch record failed (the write is saved): site=${hit.site} entity=${entity.type}:${entity.id} ` +
        `tenant=${hit.tenantId ?? "-"} error=${errorKindOf(err)}`,
    );
  if ("tx" in via) {
    if (!opts.bestEffort) return write(via.tx);
    // Under watch the record never fails the write. A failed statement poisons a Postgres transaction (25P02), so the
    // insert runs under a SAVEPOINT: only it is rolled back. A conflict (40001/40P01) is the write's own and propagates.
    const db = via.tx as { $executeRaw?: (s: TemplateStringsArray) => Promise<unknown> };
    const hasSavepoint = typeof db.$executeRaw === "function";
    // No savepoint to roll back to (no raw client): swallowing would leave a poisoned transaction, so the insert error stands.
    if (!hasSavepoint) return write(via.tx);
    await db.$executeRaw!`SAVEPOINT credit_watch_record`;
    try {
      await write(via.tx);
      await db.$executeRaw!`RELEASE SAVEPOINT credit_watch_record`;
    } catch (err) {
      if (txConflictState(err)) throw err;
      await db.$executeRaw!`ROLLBACK TO SAVEPOINT credit_watch_record`; // fails: the tx is unusable, so it propagates
      logFailure(err);
    }
    return;
  }
  const door = via as Partial<Pick<PrismaService, "tenantTransaction">>;
  if (!door.tenantTransaction) return; // a caller with no transaction door records nothing (a spec's thin deps)
  try {
    await door.tenantTransaction(write);
  } catch (err) {
    logFailure(err);
  }
}

/** What a customer's exposure is right now (a merge reads the secondary's before moving it). */
export async function creditCountedOf(db: unknown, customerId: string): Promise<number> {
  return roundMoney((await loadCreditExposure(db as never, customerId, {})).counted);
}

/**
 * A correction that moves exposure onto a customer (a customer move): the exposure BEFORE the writes, read on the write's own
 * transaction, or `undefined` when the site does nothing under this mode (nothing is read then).
 */
export async function creditBeforeMove(
  site: CreditSiteName,
  db: unknown,
  check: CreditCheck,
  customerId: string,
): Promise<number | undefined> {
  return creditSiteActs(site, check) ? creditCountedOf(db, customerId) : undefined;
}

/**
 * Judge a move AFTER its writes: what it really added is the exposure now minus `before`, rounded. Judged (and recorded) only when
 * that is positive and the customer is over the limit after it; a move that adds nothing (a PAID or VOID invoice) is never judged.
 */
export async function judgeCreditMove(
  site: CreditSiteName,
  ctx: CreditJudgeCtx,
  before: number | undefined,
  facts: Omit<CreditFacts, "projectedTotal" | "moved">,
): Promise<CreditVerdict> {
  if (before === undefined) return "allow";
  const added = roundMoney((await creditCountedOf(ctx.db, facts.customerId)) - before);
  if (added <= 0) return "allow";
  return judgeCreditAt(site, ctx, { ...facts, projectedTotal: added, moved: true });
}
