import { ConflictException, ForbiddenException, Injectable, Logger } from "@nestjs/common";
import {
  BLOCKING_PAYMENT,
  CONFIRMED_STATUS,
  MAX_ALLOCATION_ROWS,
  invoiceAllocationTarget,
  isBlockingPayment,
  planAllocation,
  roundMoney,
  sortForAllocation,
  toCents,
} from "@routeflow/pricing";
import type { PaymentPreview } from "@routeflow/types";
import { assertRefsInTenant } from "../common/assert-refs-in-tenant";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { operatorDeniedGroups } from "../auth/permissions/operator-denied-groups";
import type { PermissionPrincipal } from "../auth/permissions/operator-permissions.service";
import { staffMay } from "../auth/permissions/staff-capabilities";
import { PrismaService } from "../prisma/prisma.service";
import { readReceivables } from "../receivables/receivables-reader";
import type { RawSqlDb } from "./invoice-balance-sql";
import { lastPaymentMethod } from "./last-payment-method";

const logger = new Logger("PaymentAllocation");

/**
 * W-1503 A3: the hand-split check's mode. Shadow (a would-refuse line, the list is written) until the FINANCE group is
 * live (T9), A5 and A6 are merged and A7's app-version floor is in force; an old client's list reads as a hand split.
 */
export type HandSplitMode = "shadow" | "live";
export const HAND_SPLIT_MODE: HandSplitMode = "shadow";

export interface PaymentPlanRequest {
  customerId: string;
  totalAmount: number;
  pinned?: ReadonlyArray<{ invoiceId: string; amount: number }>;
  fillRest?: boolean;
  /** Absent: every open invoice of the customer. */
  scopeInvoiceIds?: readonly string[];
  /** W-2139: paid first (when it is open and in scope); the rest follows oldest first. Not in the key hash. */
  firstInvoiceId?: string;
}

type Db = RawSqlDb & { invoice: { findMany(args: unknown): Promise<any[]> } };

/** Whose invoices a plan reads: the business, and the request's tenant context (`readReceivables` checks they match). */
export interface PlanScope {
  tenantId: string;
  tenantContext: { getOrNull(): string | null } | null;
}

/** The plan scope of the current request. A request with no business reads nothing. */
export function planScopeOf(prisma: PrismaService): PlanScope {
  const tenantId = prisma.getTenantId();
  if (!tenantId) throw new ForbiddenException("A business is required to plan a payment");
  return { tenantId, tenantContext: { getOrNull: () => prisma.getTenantId() } };
}

const day = (d: Date | string | null | undefined) =>
  d == null ? null : (d instanceof Date ? d : new Date(d)).toISOString();

/**
 * The plan over the customer's open invoices, read now: `planAllocation` over the issued invoices still owed, every
 * one of them a row in allocation order. The balances come from `readReceivables` (SA-1551), the invoice list's figure
 * that A2 compares `seenBalance` with; a second read by id adds only `createdAt` (the planner's tie-break) and the
 * unconfirmed payments. Reads only; `db` is the request's tenant client or the writer's transaction.
 */
export async function planPayment(
  db: Db,
  at: PlanScope,
  req: PaymentPlanRequest,
): Promise<PaymentPreview> {
  const scope = req.scopeInvoiceIds && new Set(req.scopeInvoiceIds);
  const { rows: owed } = await readReceivables(db, {
    ...at,
    now: new Date(),
    zone: null, // only the balance is read; buckets are unused
    customerIds: [req.customerId],
  });
  const open = owed.filter((r) => r.kind === "OWED" && (!scope || scope.has(r.invoiceId)));
  const extra = open.length
    ? await db.invoice.findMany({
        where: { id: { in: open.map((r) => r.invoiceId) } },
        select: {
          id: true,
          createdAt: true,
          payments: {
            where: BLOCKING_PAYMENT, // DRAFT, PAID, PENDING: the balance counts PAID only
            select: { id: true, paymentNumber: true, amount: true, status: true },
          },
        },
      })
    : [];
  const extraOf = new Map(extra.map((e) => [e.id as string, e]));
  const byId = new Map(open.map((r) => [r.invoiceId, r]));
  const targets = open.map((r) =>
    invoiceAllocationTarget({
      id: r.invoiceId,
      invoiceNumber: r.invoiceNumber,
      issueDate: r.issueDate,
      createdAt: extraOf.get(r.invoiceId)?.createdAt ?? r.issueDate,
      balanceDue: r.balance,
    }),
  );
  const pins = (req.pinned ?? []).map((p) => ({ id: p.invoiceId, amount: p.amount }));
  const plan = planAllocation({
    total: req.totalAmount,
    targets,
    pinned: pins,
    fillRest: req.fillRest ?? true,
    firstId: req.firstInvoiceId,
  });
  if (!plan.ok)
    return { ok: false, code: plan.code, ...(plan.pinId ? { invoiceId: plan.pinId } : {}) };

  const placed = new Map(plan.rows.map((r) => [r.id, r.amount]));
  const pinIds = new Set(pins.map((p) => p.id));
  const inCap = sortForAllocation(targets).slice(0, MAX_ALLOCATION_ROWS);
  // W-2139: a first invoice from past the cap is listed (first) and takes the last slot; the planner left room.
  const late = targets.filter((t) => placed.has(t.id) && !inCap.some((c) => c.id === t.id));
  const listed = [...late, ...inCap.slice(0, MAX_ALLOCATION_ROWS - late.length)];
  const rows = listed.map(({ id }) => {
    const r = byId.get(id)!;
    const amount = placed.get(id) ?? 0;
    return {
      invoiceId: id,
      invoiceNumber: r.invoiceNumber,
      issueDate: day(r.issueDate)!,
      dueDate: day(r.dueDate),
      balanceBefore: r.balance,
      amount,
      balanceAfter: roundMoney(Math.max(0, r.balance - amount)),
      handSet: pinIds.has(id),
    };
  });
  return {
    ok: true,
    rows,
    allocated: plan.allocated,
    excess: plan.excess,
    truncated: plan.truncated,
    placeable: roundMoney(rows.reduce((s, r) => s + r.balanceBefore, 0)),
    // W-2158: post-delivery drafts, from the same read; shown so the office can mark them sent, never allocated
    unsent: owed
      .filter((r) => r.kind === "DELIVERED_NOT_INVOICED" && (!scope || scope.has(r.invoiceId)))
      .map((r) => ({
        invoiceId: r.invoiceId,
        invoiceNumber: r.invoiceNumber,
        balance: r.balance,
        updatedAt: day(r.updatedAt) ?? undefined,
      })),
    // W-1491 P3: other drafts of the customer (not post-delivery), from the same read; the match marks the customer
    drafts: owed
      .filter((r) => r.kind === "OTHER_DRAFT" && (!scope || scope.has(r.invoiceId)))
      .map((r) => ({ invoiceId: r.invoiceId, invoiceNumber: r.invoiceNumber, balance: r.balance })),
    unconfirmed: listed.flatMap(({ id }) =>
      (extraOf.get(id)?.payments ?? [])
        .filter((p: any) => isBlockingPayment(p) && p.status !== CONFIRMED_STATUS)
        .map((p: any) => ({
          invoiceId: id,
          paymentId: p.id,
          paymentNumber: p.paymentNumber ?? null,
          amount: roundMoney(Number(p.amount)),
          status: p.status,
        })),
    ),
  };
}

/** May this person save a list that is not the plan? `SPLIT_PAYMENT_BY_HAND`, read live (T3a adds per-person denials). */
export async function mayHandSplit(
  prisma: PrismaService,
  principal: PermissionPrincipal,
): Promise<boolean> {
  return staffMay(
    principal.role,
    "SPLIT_PAYMENT_BY_HAND",
    await operatorDeniedGroups(prisma, principal),
  );
}

/** Invoice -> cents with zero rows dropped; a row above its fresh balance counts as the balance ([L-O2] is A2's call). */
const centsMap = (
  rows: ReadonlyArray<{ invoiceId: string; amount: number }>,
  cap?: Map<string, number>,
  scope?: ReadonlySet<string>,
) => {
  const m = new Map<string, number>();
  for (const r of rows) {
    // A row outside the fresh open set is capped at 0 only when the request named it in its scope (a PAID invoice
    // picked on purpose: an overpay, not drift, A2's call). Any other row counts in full, so a row on an invoice
    // the plan never covered is drift, never capped away (R-849).
    const limit = cap
      ? (cap.get(r.invoiceId) ?? (scope?.has(r.invoiceId) ? 0 : Infinity))
      : Infinity;
    const cents = toCents(Math.min(r.amount, limit));
    if (cents > 0) m.set(r.invoiceId, (m.get(r.invoiceId) ?? 0) + cents);
  }
  return m;
};

/**
 * Step 5 of the staff save, after A2's stale-read check and before the first write: compare the list with the plan
 * over the fresh open set (the request's scope, no pins). Equal, or the person holds the grant: write. Otherwise a
 * hand-set row or two or more picked invoices is 403 `HAND_ALLOCATION_NOT_ALLOWED`, anything else is drift, 409
 * `ALLOCATION_PLAN_CHANGED` with the fresh plan. In shadow the refusal is one log line and the list is written.
 */
export async function checkHandSplit(
  db: Db,
  req: {
    customerId: string;
    totalAmount: number;
    allocations: ReadonlyArray<{ invoiceId: string; amount: number; handSet?: boolean }>;
    scopeInvoiceIds?: readonly string[];
    firstInvoiceId?: string;
  },
  ctx: { at: PlanScope; mayHand: boolean; mode: HandSplitMode; label: string },
): Promise<void> {
  const fresh = await planPayment(db, ctx.at, { ...req, pinned: [], fillRest: true });
  if (fresh.ok) {
    const cap = new Map(fresh.rows.map((r) => [r.invoiceId, r.balanceBefore]));
    const want = centsMap(fresh.rows);
    const got = centsMap(req.allocations, cap, new Set(req.scopeInvoiceIds ?? []));
    if (want.size === got.size && [...want].every(([id, c]) => got.get(id) === c)) return;
  }
  const picked = new Set(req.scopeInvoiceIds ?? []).size >= 2;
  const refusal =
    picked || req.allocations.some((a) => a.handSet)
      ? new ForbiddenException({
          code: API_ERROR_CODES.HAND_ALLOCATION_NOT_ALLOWED,
          message: "Amounts follow oldest invoice first. Ask an admin to change this.",
        })
      : new ConflictException({
          code: API_ERROR_CODES.ALLOCATION_PLAN_CHANGED,
          message:
            "The customer's open invoices changed since this payment was prepared. Nothing was recorded; check the new amounts and try again.",
          plan: fresh,
        });
  // R-701: the shadow decision is logged before the grant's return, so a grant holder's differing list is seen too.
  if (ctx.mode !== "live") {
    const code = (refusal.getResponse() as { code: string }).code;
    const grant = ctx.mayHand ? ", grant held" : "";
    logger.warn(`${ctx.label}: hand-split check would refuse ${code} (shadow${grant})`);
    return;
  }
  if (ctx.mayHand) return;
  throw refusal;
}

/** The fresh plan a staff 409 carries: the same hand-set pins and scope, read inside the refused transaction. */
export async function withFreshPlan(
  db: Db,
  at: PlanScope,
  e: ConflictException,
  req: Parameters<typeof checkHandSplit>[1],
): Promise<ConflictException> {
  const pinned = req.allocations.filter((a) => a.handSet);
  const plan = await planPayment(db, at, { ...req, pinned, fillRest: true });
  return new ConflictException({ ...(e.getResponse() as object), plan });
}

@Injectable()
export class PaymentAllocationService {
  constructor(private readonly prisma: PrismaService) {}

  /** POST /invoices/payments/preview: no lock, no write, no key. An unknown customer is the usual 404. */
  async preview(req: PaymentPlanRequest): Promise<PaymentPreview> {
    await assertRefsInTenant(this.prisma, { customerIds: [req.customerId] });
    return planPayment(this.prisma.forTenant(), planScopeOf(this.prisma), req);
  }

  /** W-2957: how this customer last paid (null: never, or not this business's customer). */
  lastMethod(customerId: string) {
    return lastPaymentMethod(this.prisma.forTenant(), customerId);
  }
}
