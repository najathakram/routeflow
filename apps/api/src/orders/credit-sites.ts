import { ConflictException, type Logger } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import { assertAmbientTenant } from "../common/ambient-tenant";
import { API_ERROR_CODES } from "../common/api-error-codes";
import type { EntitlementsService } from "../billing/entitlements.service";
import { CREDIT_LIMIT_MODE_VALUES, type CreditLimitMode } from "../policy/policy-registry";
import type { PolicyService } from "../policy/policy.service";
import type { PrismaService } from "../prisma/prisma.service";
import type { ChannelPrincipal } from "../selling-restrictions/selling-restrictions.core";
import { currentRequestRole } from "../tenant/impersonation-context";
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
  /** "take" extends credit; "leave" lets accepted goods go out (never held in v1). */
  kind: "take" | "leave";
  /** What the refusal calls the thing (`ACTION_LABEL`). */
  action: keyof typeof ACTION_LABEL;
  /** Nothing stored: exactly today. */
  unset: CreditAct;
  off: CreditAct;
  watch: CreditAct;
  block: CreditAct;
}

/** New credit under a chosen mode only: nothing stored and "off" are not judged (today: a new order is not checked). */
const NEW_CREDIT = { unset: "allow", off: "allow", watch: "watch", block: "refuse" } as const;
/** An edit refuses today (nothing stored); "off" means off and saves; "watch" saves with a line; "block" refuses. */
const EDIT_CREDIT = { unset: "refuse", off: "allow", watch: "watch", block: "refuse" } as const;
/** Goods already accepted are never held in v1: nothing refuses under any mode. */
const GOODS_OUT = { unset: "allow", off: "allow", watch: "allow", block: "allow" } as const;

const CREDIT_MODES = ["unset", "off", "watch", "block"] as const;

/**
 * One row per credit-taking or credit-leaving site that exists at this slice (a new site is a new row, never a new
 * guard call). Standing orders, reopen and Deliver again join in C4; the Watch record in C2.
 */
export const CREDIT_SITES = {
  "order.create": { kind: "take", action: "order", ...NEW_CREDIT },
  "order.promote": { kind: "take", action: "order", ...NEW_CREDIT },
  "invoice.issue": { kind: "take", action: "invoice", ...NEW_CREDIT },
  "order.edit": { kind: "take", action: "edit", ...EDIT_CREDIT },
  "order.atDoorChange": { kind: "take", action: "edit", ...EDIT_CREDIT },
  "invoice.raise": { kind: "take", action: "edit", ...EDIT_CREDIT },
  "order.dispatch": { kind: "leave", action: "delivery", ...GOODS_OUT },
  "counter.handover": { kind: "leave", action: "delivery", ...GOODS_OUT },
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

/** What `judgeCreditAt` reads: the client the exposure is read on (an edit's transaction), and the mode resolved BEFORE it. */
export interface CreditJudgeCtx {
  db: unknown;
  check: CreditCheck;
  logger: Pick<Logger, "warn" | "error">;
  tenantId?: string | null;
}

/** The write's facts. `excludeOrderId` = the order being edited or sent out (absent = a NEW order). */
export interface CreditFacts {
  customerId: string;
  projectedTotal: number;
  excludeOrderId?: string | null;
  /** The edited order's issued invoices survive the edit untouched (a delivered, partially invoiced order). */
  invoicesSurviveEdit?: boolean;
  principal?: ChannelPrincipal | null;
  /** A read-only look (the What changes preview): nothing is logged, and a later watch record skips it. */
  preview?: boolean;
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
  try {
    await assertWithinCreditLimit(
      ctx.db,
      facts.customerId,
      facts.excludeOrderId ?? null,
      facts.projectedTotal,
      true,
      { action: row.action, invoicesSurviveEdit: facts.invoicesSurviveEdit },
    );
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
    const { limit, exposure } = e.getResponse() as { limit: number; exposure: number };
    if (act === "refuse")
      throw buildCreditRefusal(
        { action: row.action, limit, exposure },
        creditFiguresVisible(facts.principal),
      );
    if (facts.preview) return "watch";
    ctx.logger.warn(
      `credit limit would DENY a ${ACTION_LABEL[row.action]} (dark): tenant=${ctx.tenantId ?? "-"} ` +
        `customer=${facts.customerId} exposure=${exposure} limit=${limit} site=${site}`,
    );
    return "watch";
  }
}

/**
 * The credit check at a site that runs OUTSIDE any transaction (a new order, a draft's promotion, a plain invoice's issue, a
 * delivery): reads the mode FIRST (a site that does nothing under any mode reads nothing), then `judgeCreditAt` on the
 * tenant's client. No tenant = not judged. An unreadable mode is logged and allows; only a refusal under "block" fails the
 * caller. Runs BEFORE any write / stock transaction, so nothing is half-committed and no second pooled connection is taken
 * inside a tx.
 *
 * ⚠ `block` cannot be stored yet (`CREDIT_LIMIT_MODE_WRITABLE`): the standing-order cron, reopen and Deliver again still
 * bypass this point (C4), and an OPERATOR-role `completeStop` marks orders DELIVERED ungated.
 * Known limit: the gate takes no customer lock, so two concurrent creates for one customer can both pass (C3).
 */
export async function judgeCreditPoint(
  site: CreditSiteName,
  deps: CreditEnforcementDeps,
  p: CreditPointParams & { tenantId: string | null | undefined },
): Promise<CreditVerdict> {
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
  return judgeCreditAt(
    site,
    { db: deps.prisma.forTenant(), check, logger: deps.logger, tenantId },
    p,
  );
}
