import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { ConflictException, Logger } from "@nestjs/common";
import { roundMoney } from "@routeflow/pricing";
import type { EntitlementsService } from "../billing/entitlements.service";
import {
  editedOrderContribution,
  judgedExposure,
  loadCreditExposure,
} from "../invoices/credit-exposure";
import type { ChannelPrincipal } from "../selling-restrictions/selling-restrictions.core";
import type { PolicyService } from "../policy/policy.service";
import type { PrismaService } from "../prisma/prisma.service";
import {
  buildCreditRefusal,
  creditSiteActs,
  judgeCreditAt,
  recordCreditWatch,
  resolveCreditMode,
  type CreditHold,
  type CreditModeDeps,
  type CreditWatchHit,
} from "./credit-sites";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { advisoryXactLock } from "../common/db-locks";

/**
 * The credit-limit guard, lifted out of `OrdersService` (B585) so that new enforcement points cost
 * the 6.7k-line service a call, not a copy. `OrdersService` calls `assertWithinCreditLimit`
 * directly and keeps one private adapter (`isCreditLimitCheckEnabled`) that binds its own prisma /
 * entitlements / logger. `invoices/credit-exposure-coverage.spec.ts` pins that the guard reads
 * exposure ONLY through `loadCreditExposure` and that the service carries no copy of it.
 */

/** What `isCreditLimitCheckEnabled` reads — the service's own collaborators, passed in. */
export interface CreditLimitCheckDeps {
  prisma: Pick<PrismaService, "getTenantId">;
  entitlements: Pick<EntitlementsService, "hasFlag">;
  logger: Pick<Logger, "error">;
}

/**
 * SA-1099 §2 — the ONE pure rule for "does the credit check run": always, unless the
 * PLAN_FLAG_ENFORCEMENT switch is exactly "on" (release toggle, review by 2027-01-31); only then
 * does the tenant's `flag.credit_limits` decide. A pure function of the switch VALUE (no env read
 * here) so the entitlement sweep's `old` column shares it with `isCreditLimitCheckEnabled`.
 */
export function creditLimitCheckApplies(
  switchValue: string | undefined,
  tenantHasFlag: boolean,
): boolean {
  if ((switchValue ?? "off") !== "on") return true;
  return tenantHasFlag;
}

/**
 * WP3: resolves whether the credit-limit check applies to this tenant.
 *
 * MUST be called BEFORE opening an interactive transaction (pool-starvation
 * guard, :1660-1672): EntitlementsService reads the tenant row on its OWN
 * pooled connection, so a cache miss inside an open tx would check out a
 * second connection while the first is held — N concurrent edits on a cold
 * cache then deadlock the pool (P2024) and every edit rolls back.
 *
 * Both fallbacks resolve to TRUE (run the check) because the legacy,
 * pre-flag behavior is that the check ALWAYS runs, and assertWithinCreditLimit
 * throws inside the order-edit transaction: a catalog/DB hiccup must degrade
 * to the money guard staying ON, never to a rolled-back edit reporting a
 * billing-catalog error. (PlanFlagGuard fails CLOSED instead — it can deny a
 * request cleanly; this call site cannot.)
 */
export async function isCreditLimitCheckEnabled(
  deps: CreditLimitCheckDeps,
  /** W-1963: an explicit tenant for a caller with no ambient one (the cron); default = the ambient tenant. */
  forTenantId: string | null = deps.prisma.getTenantId(),
): Promise<boolean> {
  const switchValue = process.env.PLAN_FLAG_ENFORCEMENT;
  // Not "on": the rule answers true whatever the flag, so no tenant read is needed.
  if (creditLimitCheckApplies(switchValue, false)) return true;
  const tenantId = forTenantId;
  if (!tenantId) return true;
  try {
    return creditLimitCheckApplies(
      switchValue,
      await deps.entitlements.hasFlag(tenantId, "flag.credit_limits"),
    );
  } catch (err) {
    deps.logger.error(
      `Entitlement resolution failed for tenant ${tenantId}; running the credit check (legacy)`,
      err as Error,
    );
    return true;
  }
}

/**
 * P5-08b credit-limit guard — the FIRST credit enforcement in the codebase
 * (verified: no other creditLimit read exists in apps/api/src outside DTOs).
 *
 * Exposure comes from the ONE shared derivation (`loadCreditExposure`,
 * invoices/credit-exposure.ts) that the operator statement also uses, so the
 * statement's exposure panel can never disagree with this block (L-119).
 * It mirrors customers.service.ts getStatementForOperator — do NOT invent a
 * second balance formula here:
 *   • invoice balances: status ∉ {PAID, VOID, WRITTEN_OFF}, each worth
 *     Number(total) − Σ non-VOID payments.amount. D6 / B462 owner ruling
 *     (option B): a standalone unissued DRAFT is not a receivable — a DRAFT with
 *     NO open/delivered order behind it (`isUnbackedDraft`) is NOT counted and is
 *     surfaced as the statement's "pending exposure" instead — but a DRAFT whose
 *     order is OPEN or DELIVERED DOES count, so delivered goods are never
 *     unguarded. The DRAFT-PAYMENT basis (non-VOID, so a DRAFT bank-import
 *     payment counts as paid) is deliberately unchanged;
 *   • open-order totals: status ∈ {PENDING, CONFIRMED, OUT_FOR_DELIVERY}
 *     (statement's `pendingOrdersAmount`). An order with counted invoices (issued
 *     or backed drafts) counts max(order total, Σ its invoices) ONCE — the
 *     unbilled remainder is added on top of the invoice balances, never the
 *     order total AND the invoice (reconcileOrderDraftInvoice keeps a mirror
 *     invoice in lockstep, so counting both would double-count);
 *   • the order being edited is EXCLUDED from both buckets and represented
 *     by projectedOrderTotal instead, LESS the money already RECEIVED toward
 *     it (`excludedOrderPaid`: confirmed cash / advance on its issued-or-paid
 *     invoices, capped per invoice — a CREDIT_NOTE application is never cash,
 *     B421) and never below what its unsettled invoices (SENT/VIEWED/PARTIAL/
 *     OVERDUE) owe (`editedOrderContribution`). An editable order CAN carry
 *     payments (a PAID/PARTIAL invoice is not reverted; nothing is for
 *     OUT_FOR_DELIVERY+ edits), so a prepaid order was blocked for money
 *     already paid. Invoices that SURVIVE the edit (`invoicesSurviveEdit`)
 *     keep their balance as a floor; ones the edit REWRITES count only up to
 *     the projected total (B577 follow-up);
 *   • W-2174: the customer's spendable ADVANCES are netted (`judgedExposure`: money paid ahead is not
 *     owed) — except opening-balance advances; UNAPPLIED credit notes are NOT (B421);
 *     only what was already APPLIED counts for this order's invoices;
 *   • the Transaction model is NOT read — delivered orders have BOTH a
 *     Transaction and an invoice, so mixing the two double-counts.
 *
 * creditLimit == null (or customer row not found) → no limit → no check.
 * Blocks ALL roles — money exposure is stricter than stock (operators may
 * oversell, they may not silently extend credit); the shared error code
 * leaves room for a future explicit operator-override flow.
 *
 * Runs INSIDE the updateOrderItems transaction, after the totals recompute:
 * projectedOrderTotal is the SAME roundMoney(subtotal + tax) the order.update
 * persists. A throw rolls the whole edit back.
 *
 * flag.credit_limits gates the CHECK itself, not customer CRUD — an
 * unflagged tenant's stored creditLimit values persist but are inert. Same
 * PLAN_FLAG_ENFORCEMENT kill switch as PlanFlagGuard (see plan-flag.guard.ts):
 * legacy behavior (kill switch off) is that this check ALWAYS runs, so the
 * off-path must keep running it, not skip it. The decision is resolved by
 * isCreditLimitCheckEnabled OUTSIDE the transaction and passed in — this
 * function issues NO query on the non-transactional client.
 */
/**
 * The two tuning knobs of the guard, an OBJECT (not two defaulted positional parameters): a mechanical
 * merge once put a string in a boolean slot, and a dropped `invoicesSurviveEdit` fails silently in the
 * LOOSENING direction — a named option cannot be transposed.
 */
export interface CreditGuardOptions {
  /**
   * The edited order's issued invoices SURVIVE this edit untouched (a delivered, partially invoiced
   * order: neither the revert nor the re-sync runs): their stored balance is a floor. Default false —
   * the safe answer, never stricter than before the netting (see `editedOrderContribution`).
   */
  invoicesSurviveEdit?: boolean;
  /** What the 409 message calls the thing that would breach the limit. */
  action?: "edit" | "order" | "delivery" | "invoice";
  /**
   * A move (W-1963 C2): the amount a move or merge just ADDED, already inside what is counted. Judged like a new order: when it
   * is positive and the customer is over the limit after it (a customer already over counts: more arrived beyond the limit).
   * Zero or negative adds nothing and is never judged.
   */
  movedIn?: number;
  /** W-3802: the write is done, so what is counted now is judged, less this amount (pieces the save only keeps, W-2801). */
  writtenLess?: number;
}

export async function assertWithinCreditLimit(
  db: any,
  customerId: string,
  /** The order being edited (excluded from every bucket); `null` = a NEW order, nothing to exclude. */
  currentOrderId: string | null,
  projectedOrderTotal: number,
  creditCheckEnabled: boolean,
  opts: CreditGuardOptions = {},
): Promise<void> {
  if (!creditCheckEnabled) return;
  const { invoicesSurviveEdit = false, action = "edit", movedIn, writtenLess } = opts;

  const customer = await db.customer.findFirst({
    where: { id: customerId },
    select: { creditLimit: true },
  });
  if (customer?.creditLimit == null) return;
  const limit = Number(customer.creditLimit);

  // `db` is the caller's (transaction) client. The edited order is excluded from
  // every bucket and represented by projectedOrderTotal below.
  const { counted, openAdvances, excludedOrderPaid, excludedOrderUnsettledOutstanding } =
    await loadCreditExposure(db, customerId, { excludeOrderId: currentOrderId });

  if (movedIn !== undefined || writtenLess !== undefined) {
    const after = judgedExposure(counted, -(writtenLess ?? 0), openAdvances);
    if ((movedIn ?? 1) > 0 && after > limit)
      throw buildCreditRefusal({ action, limit, exposure: after }, true);
    return;
  }

  // The edited order counts its still-UNPAID projected total, floored by its unsettled invoices.
  const contribution = roundMoney(
    editedOrderContribution(
      projectedOrderTotal,
      excludedOrderPaid ?? 0,
      excludedOrderUnsettledOutstanding ?? 0,
      invoicesSurviveEdit,
    ),
  );
  // S1: an action that adds nothing to what the customer owes is not judged against the limit (a sale
  // paid in full at the till, a prepaid edit). Only this comparison is skipped; a positive contribution
  // is still compared exactly as before.
  if (contribution <= 0) return;
  const exposure = judgedExposure(counted, contribution, openAdvances);
  // The raw guard's refusal carries the figures: only `judgeCreditAt` (credit-sites.ts) decides who may see them.
  if (exposure > limit) throw buildCreditRefusal({ action, limit, exposure }, true);
}

// ─── B585: the new enforcement points (create / deliver) ──────────────────────────────────────

/**
 * W-1963: the mode of the new enforcement points is the policy `credit.limitMode`, read by `resolveCreditMode`
 * (credit-sites.ts). The two per-tenant SystemConfig switches this block used to read (`credit_limit.enforce_new_orders`,
 * `credit_limit.enforce_delivery`) are retired and never read again. Mapped onto the names the call sites already use:
 * unset or "off" = OFF (nothing else runs: the mode read is the only cost), "watch" = DARK (derive, log one "would deny"
 * line, never block), "block" = ENFORCED (the 409). A delivery is never held in v1, so the "delivery" point is always OFF.
 * The edit paths (`updateOrderItems`, change requests, an invoice raise) read the same mode through the site table
 * (credit-sites.ts): unset keeps the refusal they have always had, "off" saves, "watch" saves with a log line.
 */
export type CreditEnforcementMode = "OFF" | "DARK" | "ENFORCED";

/** What the enforcement-point helpers read: the client (tenant scoping, no ambient tenant on cron). */
export interface CreditEnforcementDeps extends CreditLimitCheckDeps {
  prisma: Pick<PrismaService, "getTenantId" | "forTenant">;
  logger: Pick<Logger, "error" | "warn">;
  policies?: Pick<PolicyService, "resolve">;
}

/**
 * The tenant's mode for an enforcement point: `resolveCreditMode` (explicit tenant, L-124; refuses an id that disagrees with
 * the ambient tenant). A DB error propagates; `judgeCreditPoint` (credit-sites.ts) decides what an unreadable mode means.
 */
export async function creditEnforcementMode(
  deps: CreditModeDeps,
  tenantId: string,
  /** C-2: "invoice" (a plain invoice's issue) reads the same mode as "order". "delivery" is retired (never held). */
  action: "order" | "delivery" | "invoice" = "order",
): Promise<CreditEnforcementMode> {
  if (action === "delivery") return "OFF";
  const { mode } = await resolveCreditMode(deps, tenantId);
  return mode === "block" ? "ENFORCED" : mode === "watch" ? "DARK" : "OFF";
}

export const isCreditLimitExceeded = (e: unknown): e is ConflictException =>
  e instanceof ConflictException &&
  (e.getResponse() as { code?: string } | undefined)?.code ===
    API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED;

export const ACTION_LABEL = {
  edit: "edit",
  order: "new order",
  delivery: "delivery",
  invoice: "plain invoice",
} as const;

/**
 * The amount the B585 credit gate judges for a NEW order: the server total less what this request pays
 * at the till (S1, C42). Whole cents; the paid part is clamped to [0, total], so the projection is never
 * negative and never above the total (a garbage `creditPaidNow` cannot loosen the gate beyond the total).
 */
export function creditProjectedTotal(
  total: number,
  options: { creditPaidNow?: (total: number) => number },
  returnCredit = 0,
): number {
  // W-863 (SA-945 MUST 6): a return taken with the sale pays down this order before the tender, so the till
  // tender is judged on what is left, and the credit counts as netted, not on account. The caller passes the
  // SERVER-priced credit only; it is clamped to [0, total] like the tender.
  const credit = Number.isFinite(returnCredit) ? Math.min(Math.max(returnCredit, 0), total) : 0;
  const due = roundMoney(total - credit);
  const paid = options.creditPaidNow?.(due) ?? 0;
  const safePaid = Number.isFinite(paid) ? Math.min(Math.max(paid, 0), due) : 0;
  return roundMoney(due - safePaid);
}

/** One enforcement point's facts (the tenant is added by the caller's own client). */
export interface CreditPointParams {
  customerId: string;
  projectedTotal: number;
  /** The order being sent out (excluded from every bucket); absent = a NEW order. */
  excludeOrderId?: string | null;
  /** A new order judged as a change to one that waits (W-3578, a buyer's cart for another day). */
  asEdit?: boolean;
  /** Who is acting. Only office staff see limit / exposure in a refusal; absent = the signed-in request's role. */
  principal?: ChannelPrincipal | null;
  /** The caller records the hit itself (a create: the order does not exist yet). Absent: recorded at the point. */
  onWatch?: (hit: CreditWatchHit) => void;
  /** W-1963 C3: under Block, a write that passed the gate is handed the customer-credit lock (see `CreditHold`). */
  lock?: (hold: CreditHold) => void;
}

/**
 * SA-849 (S1 S-1): the ONE post-tender credit re-check. The counter sale's gate counted the till's tender (`netted`, the
 * S1 netting) and let the sale through; the sale is committed before the tender, which can then fail. When it did not fully
 * record (`planError`), re-run the SAME derivation on live state (it nets what was really paid, so a partly recorded tender
 * alerts only when the remainder still breaches). Never blocks, never reverses the sale: the remedy is the existing retry /
 * Record anyway. Reads the SAME switch as the gate (`order`): OFF returns before any other read. DARK: one warn line.
 * ENFORCED: the warn line, ONE audit row per order (a retried sale that fails again writes no second), and the figures for
 * the response. Any other error is logged and swallowed (an alert never fails a finished sale).
 * `readOnly` (W-736, a GET re-serving the stored sale): the same derivation, ENFORCED figures only; no warn line, no audit
 * row (the POST that failed already logged and audited it, and a polled read must not repeat either).
 */
export async function creditAfterTender(
  deps: CreditEnforcementDeps & {
    prisma: Pick<PrismaService, "getTenantId" | "forTenant" | "tenantTransaction">;
  },
  p: {
    tenantId: string | null | undefined;
    customerId: string | null | undefined;
    orderId: string;
    total: number;
    netted: number;
    planError: string;
    actor?: string | null;
    impersonatedBy?: string | null;
    readOnly?: boolean;
    /** The gate this tender was netted at: the SAME mode and label (SA-849 rule 1). "order" = the counter sale (create);
     *  "delivery" = the pickup hand-over / Complete at counter (DELIVERED; its own site, `handover.afterTender`). */
    action: "order" | "delivery";
  },
): Promise<{ limit: number; exposure: number } | null> {
  if (!(p.netted > 0) || !p.tenantId || !p.customerId) return null;
  try {
    // W-1963 C2: routed through the site table and the one judge. Unset and off read nothing more; a hand-over (action
    // "delivery") is a site of its own again (C1a had forced it off). Watch records the hit; Block records and flags.
    const site = p.action === "delivery" ? "handover.afterTender" : "order.afterTender";
    const check = await resolveCreditMode(deps, p.tenantId);
    if (!creditSiteActs(site, check)) return null;
    const enforced = check.mode === "block";
    let hit: CreditWatchHit | undefined;
    await judgeCreditAt(
      site,
      {
        db: deps.prisma.forTenant(),
        check,
        logger: deps.logger,
        tenantId: p.tenantId,
        silent: true,
        onWatch: (h) => (hit = h),
      },
      {
        customerId: p.customerId,
        projectedTotal: p.total,
        excludeOrderId: p.orderId,
        invoicesSurviveEdit: true,
      },
    );
    if (!hit) return null;
    {
      const { limit, counted: exposure } = hit;
      if (p.readOnly) return enforced ? { limit, exposure } : null;
      deps.logger.warn(
        `credit limit would DENY a ${ACTION_LABEL[p.action]} (after-tender, ${enforced ? "enforced" : "dark"}): ` +
          `tenant=${p.tenantId} customer=${p.customerId} order=${p.orderId} exposure=${exposure} limit=${limit} ` +
          `netted=${p.netted} planError=${p.planError}`,
      );
      const actor = { userId: p.actor ?? null, impersonatedBy: p.impersonatedBy ?? null };
      if (!enforced) {
        await recordCreditWatch(deps.prisma, { ...hit, actor }, { type: "Order", id: p.orderId });
        return null;
      }
      const where = {
        tenantId: p.tenantId,
        entityType: "Order",
        entityId: p.orderId,
        action: AUDIT_ACTIONS.CREDIT_LIMIT_OVER_AFTER_TENDER,
      };
      // One row per order, atomically: AuditLog has no unique key to catch a P2002 on (adding one is a migration), so the
      // check-then-insert runs in one short transaction under a per-order xact lock. Its own key in the counter-tender
      // family: it never waits behind a live tender's session lock on the order (the lock-not-taken path re-checks too).
      // SA-877: a pure LEAF (lock -> findFirst -> create; no other lock, no FOR UPDATE; the exposure read stays above),
      // ENFORCED only; a 55P03 or any other failure here falls to the catch below (logged, null), never to the sale.
      // SA-878: keep READ COMMITTED - under REPEATABLE READ/SERIALIZABLE the snapshot predates the lock wait and the
      // findFirst would miss the other row.
      await deps.prisma.tenantTransaction(async (tx) => {
        await advisoryXactLock(tx, "counter-tender", `after-tender:${p.orderId}`);
        if (await tx.auditLog.findFirst({ where, select: { id: true } })) return;
        await tx.auditLog.create({
          data: {
            ...where,
            userId: p.actor ?? null,
            impersonatedBy: p.impersonatedBy ?? null,
            meta: {
              customerId: p.customerId,
              limit,
              exposure,
              netted: p.netted,
              planError: p.planError,
            },
          },
        });
      });
      return { limit, exposure };
    }
  } catch (err) {
    deps.logger.error(
      `credit re-check after a failed tender unavailable (allowed): tenant=${p.tenantId} order=${p.orderId}`,
      err,
    );
    return null;
  }
}
