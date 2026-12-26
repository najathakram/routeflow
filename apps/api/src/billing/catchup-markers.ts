import { ADMIN_AUDIT_ENTITY, AdminAuditAction } from "../platform-admin/audit-actions.constant";
import {
  CATCHUP_GO_LIVE,
  isAnchorFirst,
  walkCoverage,
  type ActivationRecord,
  type CoverageWindow,
} from "./catchup-plan";
import { snapToBoundary } from "./rf-invoice/calendar-windows";

/**
 * SA-733r11 + r12 (row 385): the AuditLog markers the catch-up reads. ONE query loads all of them
 * ({@link CATCHUP_MARKER_ACTIONS}), ONE function turns them into what the planner needs. History is append-only:
 * a correction is a NEW row, never an edit of the original activation marker.
 *
 *   TENANT_MANUAL_ACTIVATION_MARKER / TENANT_SUBSCRIPTION_ACTIVATED   the activation (marker + trail row)
 *   TENANT_MANUAL_ACTIVATION_COVERAGE_VOID    { voidsMarkerId, reason, actor, ownerApprovedAt }
 *   TENANT_MANUAL_ACTIVATION_COVERAGE_RESTORE { restoresMarkerId, reason, actor, ownerApprovedAt }
 *   TENANT_BILLING_START_OVERRIDE             { billingStart, reason, actor, ownerApprovedAt }
 *
 * Per activation marker the LATEST VOID / RESTORE wins (createdAt, then id); a VOID means its window is ignored, a
 * RESTORE or no row means it counts. The latest billing-start override wins. The id tiebreak exists for determinism
 * only: ids are uuid v4, so the greater id is NOT necessarily the later row, and a same-millisecond tie is
 * practically unreachable (billing-correct-activation refuses a void and a restore of one marker in one run).
 *
 * W-3061: a payment recorded with the tick box voids the one it replaced and names it (`replaces`; null = it adds its
 * days). Before the box existed a wrong length was corrected by recording again, so for the next payment by hand and
 * the invoices (`byHand`) a later payment without `replaces` that starts inside an older one and ends before it took its
 * place: the older one reads as voided and counts only until the later one starts. A card waits for the longer one.
 */

/**
 * Bump when the marker semantics change (what the actions mean, how the latest row is chosen, the floor rule).
 * billing-correct-activation.mjs loads the COMPILED module and asserts it equals its own expected number, so a
 * stale `dist` fails loudly instead of previewing with old rules.
 */
export const CATCHUP_MARKERS_VERSION = 2;

export const CATCHUP_MARKER_ACTIONS = [
  AdminAuditAction.TENANT_MANUAL_ACTIVATION_MARKER,
  AdminAuditAction.TENANT_SUBSCRIPTION_ACTIVATED,
  AdminAuditAction.TENANT_MANUAL_ACTIVATION_COVERAGE_VOID,
  AdminAuditAction.TENANT_MANUAL_ACTIVATION_COVERAGE_RESTORE,
  AdminAuditAction.TENANT_BILLING_START_OVERRIDE,
] as const;

/** The columns the marker read selects (`id`: a VOID / RESTORE names an activation marker by its row id). */
export const CATCHUP_MARKER_SELECT = {
  id: true,
  action: true,
  createdAt: true,
  meta: true,
} as const;

export interface MarkerAuditRow {
  id?: string | null;
  action: string;
  createdAt: Date;
  meta: Record<string, unknown> | null;
}

export type BillingStartOverride =
  { ok: true; billingStart: Date } | { ok: false; error: string; raw: unknown };

export type MarkerState = "counts" | "voided" | "restored";

/** One activation marker with its current correction state (what the dry-run lists). */
export interface MarkerView {
  id: string;
  action: string;
  periodStart: string | null;
  periodEnd: string | null;
  state: MarkerState;
}

/** A payment recorded by hand, as its marker row has it. */
export interface RecordedPayment extends MarkerView {
  at: Date;
  meta: Record<string, unknown>;
}

/** A stretch that is paid (or free, in a trial), or open and so owed. `id`: the recorded payment's marker. */
export interface PaidWindow extends CoverageWindow {
  id?: string;
  status: string;
}

export type PaidTime = Awaited<ReturnType<typeof coveredFromNow>>;

export interface CatchupMarkers {
  /** The activation MARKER rows with their state: counts / voided / restored. */
  markers: MarkerView[];
  /** Activation rows (marker + trail), each marker flagged `voided` when its latest correction is a VOID. */
  activations: ActivationRecord[];
  /** The latest billing-start override: null when none, `ok:false` when it is not a valid billing start. */
  billingStartOverride: BillingStartOverride | null;
  /** AUTOPAY-1 PR-N1: when that latest override row was written (its `createdAt`), null when none. */
  billingStartOverrideAt: Date | null;
}

const asDate = (v: unknown): Date | null =>
  typeof v === "string" && !Number.isNaN(Date.parse(v)) ? new Date(v) : null;

/** createdAt, then id - ascending. The id is a deterministic tiebreak only (uuid v4 carries no time order). */
const byTime = (a: MarkerAuditRow, b: MarkerAuditRow) =>
  a.createdAt.getTime() - b.createdAt.getTime() ||
  String(a.id ?? "").localeCompare(String(b.id ?? ""));

/**
 * A billing start must be an ANCHOR 1st at exactly 12:00Z (not the legacy 00:00Z spelling) and not before go-live
 * (Oct 1 12:00Z). Anything else is refused - never silently snapped.
 */
export function validateBillingStart(d: Date | null): BillingStartOverride {
  if (!d) return { ok: false, error: "billing_start_not_a_date", raw: null };
  if (!isAnchorFirst(d) || d.getUTCHours() !== 12) {
    return { ok: false, error: "billing_start_not_an_anchor_first", raw: d.toISOString() };
  }
  if (d.getTime() < CATCHUP_GO_LIVE.getTime()) {
    return { ok: false, error: "billing_start_before_go_live", raw: d.toISOString() };
  }
  return { ok: true, billingStart: d };
}

/** The latest VOID / RESTORE per activation marker id: "voided" or "restored" (a marker with no row: absent). */
function correctionStates(rows: readonly MarkerAuditRow[]): Map<string, "voided" | "restored"> {
  const out = new Map<string, "voided" | "restored">();
  const corrections = rows
    .filter(
      (r) =>
        r.action === AdminAuditAction.TENANT_MANUAL_ACTIVATION_COVERAGE_VOID ||
        r.action === AdminAuditAction.TENANT_MANUAL_ACTIVATION_COVERAGE_RESTORE,
    )
    .sort(byTime);
  for (const r of corrections) {
    const isVoid = r.action === AdminAuditAction.TENANT_MANUAL_ACTIVATION_COVERAGE_VOID;
    const id = r.meta?.[isVoid ? "voidsMarkerId" : "restoresMarkerId"];
    if (typeof id === "string" && id) out.set(id, isVoid ? "voided" : "restored");
  }
  return out;
}

/** Which activation marker ids are voided right now: the latest VOID / RESTORE per marker id wins. */
export function voidedMarkerIds(rows: readonly MarkerAuditRow[]): Set<string> {
  const corrections = rows
    .filter(
      (r) =>
        r.action === AdminAuditAction.TENANT_MANUAL_ACTIVATION_COVERAGE_VOID ||
        r.action === AdminAuditAction.TENANT_MANUAL_ACTIVATION_COVERAGE_RESTORE,
    )
    .sort(byTime);
  const voided = new Set<string>();
  for (const r of corrections) {
    const isVoid = r.action === AdminAuditAction.TENANT_MANUAL_ACTIVATION_COVERAGE_VOID;
    const id = r.meta?.[isVoid ? "voidsMarkerId" : "restoresMarkerId"];
    if (typeof id !== "string" || !id) continue;
    if (isVoid) voided.add(id);
    else voided.delete(id);
  }
  return voided;
}

const isMarker = (r: MarkerAuditRow) =>
  r.action === AdminAuditAction.TENANT_MANUAL_ACTIVATION_MARKER;
const endOf = (r: MarkerAuditRow) => asDate(r.meta?.periodEnd)?.getTime();
const startOf = (r: MarkerAuditRow) => (asDate(r.meta?.periodStart) ?? r.createdAt).getTime();

/**
 * A payment the correction script voided leaves its days free: the payments that were placed ahead, behind it, count
 * from where it started, one after the other. Not for one the tick box replaced: the new payment has its place.
 */
function closeUp(raw: readonly MarkerAuditRow[], voided: Set<string>, replaced: Set<unknown>) {
  const rows = raw.map((r) => ({ ...r })).sort(byTime);
  const ahead = rows.filter((r) => r.meta?.replaces !== undefined && startOf(r) > +r.createdAt);
  for (const gone of rows.filter((r) => voided.has(String(r.id)) && !replaced.has(r.id))) {
    let [at, end] = [startOf(gone), endOf(gone) ?? 0];
    for (const r of ahead.filter((r) => startOf(r) >= (endOf(gone) ?? 0))) {
      if (snapToBoundary(new Date(startOf(r))) > snapToBoundary(new Date(end))) break;
      end = endOf(r)!;
      if (voided.has(String(r.id))) continue;
      const periodStart = new Date(at).toISOString();
      at += Number(r.meta!.billingPeriodDays) * 86_400_000;
      r.meta = { ...r.meta, periodStart, periodEnd: new Date(at).toISOString() };
    }
  }
  return rows;
}

/** Turn the rows ONE query returned into the planner's inputs. */
export function readCatchupMarkers(raw: readonly MarkerAuditRow[], byHand = false): CatchupMarkers {
  const voided = voidedMarkerIds(raw);
  const states = correctionStates(raw);
  const replaced = new Set(raw.map((r) => r.meta?.replaces));
  const rows = closeUp(raw, voided, replaced);
  const markerEnds = new Set(raw.filter(isMarker).map(endOf));
  // a trail row speaks only for a payment whose marker did not record that end
  const recorded = rows.filter(
    (r) =>
      isMarker(r) ||
      (r.action === AdminAuditAction.TENANT_SUBSCRIPTION_ACTIVATED && !markerEnds.has(endOf(r))),
  );
  const corrections = recorded.filter(
    (r) =>
      byHand && r.meta?.replaces === undefined && (!voided.has(String(r.id)) || replaced.has(r.id)),
  );
  for (const old of recorded) {
    const [start, end] = [startOf(old), endOf(old) ?? 0];
    const takenOver = corrections
      .filter((r) => r.createdAt > old.createdAt && startOf(r) >= start && (endOf(r) ?? end) < end)
      .map(startOf);
    if (!takenOver.length || states.get(String(old.id)) === "restored") continue;
    old.meta = { ...old.meta, periodEnd: new Date(Math.min(...takenOver)).toISOString() };
    states.set(String(old.id), "voided");
  }
  const markers: MarkerView[] = rows
    .filter((r) => isMarker(r) && r.id)
    .map((r) => ({
      id: String(r.id),
      action: r.action,
      periodStart: asDate(r.meta?.periodStart)?.toISOString() ?? null,
      periodEnd: asDate(r.meta?.periodEnd)?.toISOString() ?? null,
      state: states.get(String(r.id)) ?? "counts",
    }));
  const activations: ActivationRecord[] = recorded.map((r) => ({
    action: r.action,
    at: r.createdAt,
    ...(r.id ? { id: r.id } : {}),
    ...(r.id && voided.has(r.id) ? { voided: true } : {}),
    periodStart: asDate(r.meta?.periodStart),
    periodEnd: asDate(r.meta?.periodEnd),
  }));
  const overrides = rows
    .filter((r) => r.action === AdminAuditAction.TENANT_BILLING_START_OVERRIDE)
    .sort(byTime);
  const latest = overrides[overrides.length - 1];
  return {
    markers,
    activations,
    billingStartOverride: latest ? validateBillingStart(asDate(latest.meta?.billingStart)) : null,
    billingStartOverrideAt: latest?.createdAt ?? null,
  };
}

/**
 * W-2917: how far a business paid by hand is covered from now, without a gap, by its recorded payments and its RouteFlow
 * invoices (paid, or still open and so owed) that aren't voided. Never the subscription row's period end: the nightly roll
 * moves that on with nobody paying. `lastPayment` is the marker id of the payment recorded last, `payments` are all of
 * them, oldest first. The days of a trial a payment was recorded in count as paid: that payment starts after them.
 */
export async function coveredFromNow(
  db: Record<"auditLog" | "rfInvoice", { findMany: (args: any) => Promise<any[]> }>,
  tenantId: string,
  /** Invoices that ended after this count; the walk itself starts now. */
  from = new Date(),
  /** For the next payment by hand and the invoices: see the W-3061 note at the top. */
  byHand = false,
) {
  const rows: MarkerAuditRow[] = await db.auditLog.findMany({
    where: {
      tenantId,
      entityType: ADMIN_AUDIT_ENTITY,
      action: { in: [...CATCHUP_MARKER_ACTIONS] },
    },
    orderBy: { createdAt: "asc" },
    select: CATCHUP_MARKER_SELECT,
  });
  const invoices: PaidWindow[] = await db.rfInvoice.findMany({
    where: {
      tenantId,
      status: { in: ["OPEN", "PAID"] },
      periodStart: { not: null },
      periodEnd: { gt: from },
    },
    orderBy: { periodStart: "asc" },
    select: { status: true, periodStart: true, periodEnd: true },
  });
  const { markers, activations } = readCatchupMarkers(rows, byHand);
  const paid = activations.flatMap((a) =>
    !a.periodEnd || a.voided
      ? []
      : [{ id: a.id, status: "PAID", periodStart: a.periodStart ?? a.at, periodEnd: a.periodEnd }],
  );
  const trials = rows.flatMap((r) => {
    const periodEnd = asDate(r.meta?.trialEndsAt);
    return periodEnd ? [{ status: "PAID", periodStart: r.createdAt, periodEnd }] : [];
  });
  const windows: PaidWindow[] = [...paid, ...trials, ...invoices];
  const { paidThrough, reached } = walkCoverage(new Date(), windows);
  const payments: RecordedPayment[] = rows.flatMap((r) => {
    const marker = markers.find((m) => m.id === r.id);
    return marker ? [{ ...marker, at: r.createdAt, meta: r.meta ?? {} }] : [];
  });
  return {
    until: reached ? paidThrough : null,
    lastPayment: payments.at(-1)?.id ?? null,
    payments,
    windows,
    invoices,
  };
}
