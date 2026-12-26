import { ConflictException } from "@nestjs/common";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import { ADMIN_AUDIT_ENTITY, AdminAuditAction } from "../../platform-admin/audit-actions.constant";
import type { PaidTime, RecordedPayment } from "../catchup-markers";
import { paidEndFrom, type CoverageWindow } from "../catchup-plan";
import { writeAdminNotice } from "../manual-invoice-notice";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Why an invoice is void: a payment by hand closed it. The tick box opens no other. */
const COVERED = "Covered by manual activation";

export interface ActivationWindow {
  windowStart: Date;
  windowEnd: Date;
  /** The OLDEST open invoice with a period that anchored the window; null when the window starts at now. */
  blocking: { number: string; periodStart: Date; periodEnd: Date } | null;
  /** Where the unbroken paid time before the window begins, when that counts (W-3061). */
  paidFrom?: Date;
}

interface PaymentPlace {
  now: Date;
  days: number;
  /** The end of a trial with days left: they count as paid. */
  trialEnd?: Date | null;
  /** The payment this one takes the place of (the tick box). */
  replaces?: RecordedPayment | null;
}

/**
 * W-3061: the days a recorded payment covers. It starts at the oldest open invoice from which it reaches today without
 * running over time that is paid already (an invoice or another payment); if there is none, today. A start that is paid
 * already moves to the end of that time. Nothing is refused: an older invoice it doesn't reach stays open.
 * A payment that replaces another starts where that one did. Days that fall on paid time go behind it. `openAfter`: what is
 * open once it is recorded, by the test of `voidCoveredRfInvoices`; the invoices `undoPayment` opens are open again.
 */
export function placePayment(paid: PaidTime, i: PaymentPlace) {
  const open = paid.invoices.filter((w) => w.status === "OPEN");
  const covered: CoverageWindow[] = paid.windows
    .filter((w) => w.status === "PAID" && (!i.replaces || w.id !== i.replaces.id))
    .concat(i.trialEnd ? { status: "PAID", periodStart: i.now, periodEnd: i.trialEnd } : [])
    .sort((a, b) => a.periodStart.getTime() - b.periodStart.getTime());
  const later = (at: Date, ms = i.days * DAY_MS) => new Date(at.getTime() + ms);
  const over = (at: Date, end: Date) =>
    covered.find((w) => w.periodStart < end && w.periodEnd > at);
  const fits = (at: Date) => later(at) > i.now && !over(at, later(at));
  const windowStart = i.replaces?.periodStart
    ? new Date(i.replaces.periodStart)
    : (open.map((w) => paidEndFrom(w.periodStart, covered)).find(fits) ??
      paidEndFrom(i.now, covered));
  let [at, windowEnd] = [windowStart, later(windowStart)];
  for (let w = over(at, windowEnd); w; w = over(at, windowEnd)) {
    const left = windowEnd.getTime() - Math.max(at.getTime(), w.periodStart.getTime());
    [at, windowEnd] = [w.periodEnd, later(w.periodEnd, left)];
  }
  const paidFrom = startOfRun(windowStart, covered);
  const closed = i.replaces ? closedSince(paid, i.replaces) : [];
  const openAfter = paid.invoices
    .filter((w) => w.status === "OPEN" || closed.includes(w.id!))
    .filter((w) => w.periodStart < paidFrom || w.periodEnd > windowEnd);
  return { windowStart, windowEnd, paidFrom, openAfter };
}

/** The recorded payment a new one may replace: the last one that counts. */
export function replaceablePayment(paid: PaidTime): RecordedPayment | null {
  const last = paid.payments.filter((p) => p.state !== "voided").at(-1);
  return last?.periodStart && last.periodEnd ? last : null;
}

/** The invoices this payment closed, and the later ones: none of those counts. Not one that a person voided since. */
function closedSince(paid: PaidTime, payment: RecordedPayment): string[] {
  const since = paid.payments.slice(paid.payments.indexOf(payment));
  const closed = since.flatMap((p) => (p.meta.voidedInvoiceIds as string[] | undefined) ?? []);
  const voids = paid.invoices.filter(
    (w) => w.status === "VOID" && w.voidReason?.startsWith(COVERED),
  );
  return voids.map((w) => w.id!).filter((id) => closed.includes(id));
}

/** A recorded payment as a person knows it: when it was recorded, and for how many days. */
export function describePayment(p: RecordedPayment | null | undefined) {
  if (!p) return null;
  const length = Date.parse(p.periodEnd ?? "") - Date.parse(p.periodStart ?? "");
  const days = Number(p.meta.billingPeriodDays ?? Math.round(length / DAY_MS));
  return { id: p.id, recordedAt: p.at, days: days || null };
}

/** What the Billing tab shows before Record: the last payment, and the days a new one would cover, added or in its place. */
export function previewPayments(paid: PaidTime, now: Date, trialEnd: Date | null) {
  const last = replaceablePayment(paid);
  const covers = (days: number, replaces: RecordedPayment | null) =>
    placePayment(paid, { now, days, trialEnd, replaces });
  return {
    lastPaymentId: paid.lastPayment,
    last: describePayment(last),
    covers: Object.fromEntries(
      // the lengths the back office offers (BILLING_PERIODS in @routeflow/types)
      [30, 90, 180, 365].map((d) => [
        d,
        { add: covers(d, null), replace: last && covers(d, last) },
      ]),
    ),
  };
}

/**
 * The payments that count, recorded after the one the page saw, for the repeat guard. Undefined for a page that sends no
 * id. A tick is a repeat only of the same replacement, recorded last.
 */
export function paymentsSince(
  paid: PaidTime,
  dto: { lastPaymentId?: string | null; replaceLast?: boolean },
): RecordedPayment[] | undefined {
  const seen = dto.lastPaymentId;
  if (seen === undefined) return undefined;
  const newer = paid.payments
    .slice(paid.payments.findIndex((p) => p.id === seen) + 1)
    .filter((p) => p.state !== "voided");
  return dto.replaceLast ? newer.slice(-1).filter((p) => p.meta.replaces === seen) : newer;
}

/** The payment the tick names, or a 409 when it is no longer the last one. Nothing has been written then. */
export function assertReplaceable(paid: PaidTime, seen: string | null | undefined) {
  const last = replaceablePayment(paid);
  if (last && last.id === seen) return last;
  throw new ConflictException({
    code: API_ERROR_CODES.ACTIVATION_LAST_PAYMENT_CHANGED,
    message:
      "The payments of this business changed after this page was opened, so nothing was recorded. Reload the page, check the last payment and record yours again.",
    seen: describePayment(paid.payments.find((p) => p.id === seen)),
    last: describePayment(last),
  });
}

/**
 * The tick box: the old payment no longer counts, and the invoices it closed are open again (their period key was kept),
 * with those of the later payments the correction script voided. Its own row stays as written; a new row says who replaced
 * it and when.
 */
export async function undoPayment(
  tx: any,
  paid: PaidTime,
  i: { tenantId: string; payment: RecordedPayment; days: number; actorId: string | null },
): Promise<void> {
  const reopened = closedSince(paid, i.payment);
  await tx.rfInvoice.updateMany({
    where: { id: { in: reopened }, tenantId: i.tenantId, status: "VOID" },
    data: { status: "OPEN", voidedAt: null, voidReason: null },
  });
  const old = describePayment(i.payment)!;
  const reason = `The payment recorded on ${old.recordedAt.toISOString().slice(0, 10)} (${old.days} days) was replaced by one for ${i.days} days.`;
  await writeAdminNotice(tx, {
    tenantId: i.tenantId,
    actorId: i.actorId,
    action: AdminAuditAction.TENANT_MANUAL_ACTIVATION_COVERAGE_VOID,
    message: reason,
    meta: { voidsMarkerId: i.payment.id, reason, actor: i.actorId, reopenedInvoiceIds: reopened },
  });
}

/**
 * Owner ruling (option A): the prepaid window a Manual Activation records starts where the tenant's unpaid
 * RouteFlow billing starts, not at the click. With at least one OPEN invoice that has a period, windowStart is
 * the EARLIEST such invoice's periodStart and windowEnd = windowStart + the activation length; the subscription
 * period (and so the renewal the invoice issuer reads) is written from that window. With no OPEN invoice there
 * is nothing to anchor to, so windowStart = now (today's behaviour). PAID / VOID rows and rows with no period
 * never anchor. The invoice issuer bills ahead (a 7-day lead), so the oldest OPEN invoice can start in the
 * FUTURE: windowStart is then in the future too and the window is not "ended" (nothing is refused); the
 * activation records a prepaid period that starts later than today, exactly the period that invoice asked for.
 * Call it inside the activation transaction, after the Tenant row lock.
 * W-3061: only for a request that doesn't name the last payment; the Billing tab's go through {@link placePayment}.
 */
export async function resolveActivationWindow(
  tx: any,
  input: { tenantId: string; now: Date; days: number },
): Promise<ActivationWindow> {
  const earliest: { number: string; periodStart: Date; periodEnd: Date | null } | null =
    await tx.rfInvoice.findFirst({
      where: { tenantId: input.tenantId, status: "OPEN", periodStart: { not: null } },
      orderBy: { periodStart: "asc" },
      select: { number: true, periodStart: true, periodEnd: true },
    });
  const windowStart = earliest?.periodStart ?? input.now;
  return {
    windowStart,
    windowEnd: new Date(windowStart.getTime() + input.days * DAY_MS),
    blocking: earliest
      ? {
          number: earliest.number,
          periodStart: earliest.periodStart,
          // a row with a start but no end (legacy) is treated as ending at the window start: it never extends minDays
          periodEnd: earliest.periodEnd ?? earliest.periodStart,
        }
      : null,
  };
}

/**
 * Owner ruling (SA): an activation whose prepaid window has already ended (windowEnd <= now) is REFUSED, never
 * clamped - the payment covers a period that is over, so recording it would leave the newer periods unbilled or
 * billed twice. 409 ACTIVATION_PERIOD_ALREADY_ENDED, thrown inside the activation transaction right after
 * `resolveActivationWindow` and BEFORE any write, so the transaction rolls back with nothing changed.
 *
 * The refusal NAMES the blocking invoice (the oldest OPEN one, which anchored the window) and the real fixes:
 * mark it paid or void it in RouteFlow invoices, or activate for at least `minDays`. The body carries
 * `invoiceNumber`, `endedOn` (ISO date the window ended) and `minDays` so the web builds its own copy.
 * `minDays` is the smallest whole-day length whose window ends after `now` AND covers the blocking invoice's
 * whole period (a shorter window would only flag it needsReview).
 */
export function assertActivationWindowNotEnded(window: ActivationWindow, now: Date): void {
  if (window.windowEnd.getTime() > now.getTime()) return;
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  const endedOn = iso(window.windowEnd);
  const { blocking } = window;
  const reachNow = Math.floor((now.getTime() - window.windowStart.getTime()) / DAY_MS) + 1;
  const coverInvoice = blocking
    ? Math.ceil((blocking.periodEnd.getTime() - window.windowStart.getTime()) / DAY_MS)
    : 0;
  const minDays = Math.max(reachNow, coverInvoice);
  const message = blocking
    ? `Invoice ${blocking.number} (${iso(blocking.periodStart)} to ${iso(blocking.periodEnd)}) is still open and this payment's window ended on ${endedOn}. Mark it paid or void it in RouteFlow invoices, or activate for at least ${minDays} days.`
    : `This payment's window ended on ${endedOn}. Activate for at least ${minDays} days.`;
  throw new ConflictException({
    code: API_ERROR_CODES.ACTIVATION_PERIOD_ALREADY_ENDED,
    message,
    ...(blocking ? { invoiceNumber: blocking.number } : {}),
    endedOn,
    minDays,
  });
}

/**
 * PR4a (SA M2): a window anchored at the oldest OPEN invoice may run over a RouteFlow invoice that is already PAID
 * (OPEN Aug, PAID Sep, OPEN Oct, a 90-day activation from Aug 1). Recording that window would take September's
 * payment twice. REFUSED 409 ACTIVATION_OVERLAPS_PAID_PERIOD before any write, naming the paid invoice and the
 * longest activation that stops short of it (`maxDays`, 0 when the paid period already covers the window start).
 * Only an ANCHORED window is checked: with no OPEN invoice the window starts at now exactly as it always did.
 */
export async function assertWindowClearOfPaidInvoices(
  tx: any,
  input: { tenantId: string; window: ActivationWindow },
): Promise<void> {
  const { window } = input;
  if (!window.blocking) return;
  const paid: { number: string; periodStart: Date; periodEnd: Date } | null =
    await tx.rfInvoice.findFirst({
      where: {
        tenantId: input.tenantId,
        status: "PAID",
        periodStart: { lt: window.windowEnd },
        periodEnd: { gt: window.windowStart },
      },
      orderBy: { periodStart: "asc" },
      select: { number: true, periodStart: true, periodEnd: true },
    });
  if (!paid) return;
  const paidFrom = paid.periodStart.toISOString().slice(0, 10);
  const maxDays = Math.max(
    0,
    Math.floor((paid.periodStart.getTime() - window.windowStart.getTime()) / DAY_MS),
  );
  throw new ConflictException({
    code: API_ERROR_CODES.ACTIVATION_OVERLAPS_PAID_PERIOD,
    message:
      `Invoice ${paid.number} is already paid (its period starts ${paidFrom}) and this activation window would cover it again. ` +
      (maxDays >= 1
        ? `Activate for at most ${maxDays} days, or mark the older open invoices paid or void them instead.`
        : "Mark the older open invoices paid or void them in RouteFlow invoices instead."),
    invoiceNumber: paid.number,
    paidFrom,
    maxDays,
  });
}

/** How long the same payment, sent again, counts as a repeat of the first (a double-click or a retried request). */
const REPEAT_WINDOW_MS = 2 * 60 * 1000;

export interface RecentActivation {
  recordedAt?: Date;
  periodStart: Date;
  periodEnd: Date;
}

/**
 * PR4a idempotency (SA M3): the activation recorded by the SAME payment seconds ago. The marker row written in the
 * first activation's transaction carries the key (plan, payment method, payment reference, length); the caller
 * passes a plan only when one was named (W-2978: a package move in between does not make the same payment a new one) and
 * looks it up under the Tenant row lock, so two clicks serialise and the second one finds the first's marker.
 * Markers written before this field existed carry no `billingPeriodDays` and never match.
 * W-3061: a page that names the last payment it saw is judged by every payment recorded since (`since`), however long ago.
 */
export async function findRecentIdenticalActivation(
  tx: any,
  input: {
    tenantId: string;
    now: Date;
    plan?: string | null;
    paymentMethod: string;
    paymentRef: string | null;
    days: number;
    since?: readonly RecordedPayment[];
  },
): Promise<RecentActivation | null> {
  if (input.since) {
    const hits = input.since.map((p) => samePayment(p.meta, p.at, input)).filter((h) => h !== null);
    return hits.at(-1) ?? null;
  }
  const row: { meta: Record<string, unknown> | null; createdAt?: Date } | null =
    await tx.auditLog.findFirst({
      where: {
        tenantId: input.tenantId,
        entityType: ADMIN_AUDIT_ENTITY,
        action: AdminAuditAction.TENANT_MANUAL_ACTIVATION_MARKER,
        createdAt: { gte: new Date(input.now.getTime() - REPEAT_WINDOW_MS) },
      },
      orderBy: { createdAt: "desc" },
      select: { meta: true, createdAt: true },
    });
  return row?.meta ? samePayment(row.meta, row.createdAt, input) : null;
}

function samePayment(
  m: Record<string, unknown>,
  recordedAt: Date | undefined,
  input: { plan?: string | null; paymentMethod: string; paymentRef: string | null; days: number },
): RecentActivation | null {
  if (
    (input.plan && m.plan !== input.plan) ||
    m.paymentMethod !== input.paymentMethod ||
    (m.paymentRef ?? null) !== input.paymentRef ||
    m.billingPeriodDays !== input.days
  ) {
    return null;
  }
  const start = typeof m.periodStart === "string" ? new Date(m.periodStart) : null;
  const end = typeof m.periodEnd === "string" ? new Date(m.periodEnd) : null;
  if (!start || !end || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null;
  return { recordedAt, periodStart: start, periodEnd: end };
}

export interface VoidCoveredInput {
  tenantId: string;
  /** The activation's prepaid window: [windowStart, windowEnd). */
  windowStart: Date;
  windowEnd: Date;
  /** Where the paid time before it begins (W-3061): an invoice that time and the window cover together is settled too. */
  paidFrom?: Date;
  actorId: string | null;
  now: Date;
}

/**
 * Owner ruling (PR4a): a Manual Activation that records a new prepaid period [windowStart, windowEnd) - the
 * period the activation itself writes - VOIDS every OPEN RouteFlow invoice that period fully covers, in the
 * SAME transaction, so the queue never asks for money the activation already recorded.
 *
 * Fully covered = invoice.periodStart >= windowStart AND invoice.periodEnd <= windowEnd. Each void is a CAS
 * (`status: "OPEN"`, tenant-scoped) plus an RF_INVOICE_VOIDED audit row.
 *
 * ACTIVATION void vs ADMIN void (the difference is the periodKey). An activation void is "settled outside,
 * period consumed": the voided row KEEPS its periodKey, so the (tenant, periodKey) unique still holds the slot
 * and the issuer's catch-up branch (a paid prior row ends where this period starts) finds the key taken and
 * re-bills nothing. The admin void (RfInvoicesService.voidInvoice) is "period released": it renames the key to
 * "<iso>:void:<id>" so a corrected invoice can be issued for the same period. Do not copy that rename here.
 *
 * A PARTIAL overlap is never voided: it stays OPEN, is flagged `needsReview`, and one claim-keyed
 * RF_INVOICE_PARTLY_COVERED notice is raised per invoice (a rerun adds none). PAID / VOID rows and rows with
 * no period are never touched. A `needsReview` row gets no automatic email (the mailer
 * skips it); the office resolves it by hand (void or mark paid), and a manual resend still works.
 *
 * LOCK ORDER (the caller already holds the first): `Tenant FOR UPDATE` -> admin-alert advisory locks ->
 * RfInvoice row writes. The advisory locks for every partly covered invoice are therefore taken UP FRONT, in
 * id order, before any RfInvoice row is updated. The other admin-alert takers (the invoice issuer's
 * raiseOnce, the subscription mutation service's raiseAdminAlertOnce) each take ONE lock in their own short
 * transaction, on a key built from a different action, and touch no RfInvoice row under it. Their audit insert
 * may wait on the Tenant row this activation holds, but the activation never waits on their key, so no cycle.
 */
export async function voidCoveredRfInvoices(
  tx: any,
  input: VoidCoveredInput,
): Promise<{ voided: string[]; flagged: string[] }> {
  const { tenantId, windowStart, windowEnd, actorId, now, paidFrom = windowStart } = input;
  const overlapping: Array<{
    id: string;
    number: string;
    amount: unknown;
    periodStart: Date;
    periodEnd: Date;
  }> = await tx.rfInvoice.findMany({
    where: {
      tenantId,
      status: "OPEN",
      periodStart: { lt: windowEnd },
      periodEnd: { gt: paidFrom },
    },
    select: {
      id: true,
      number: true,
      amount: true,
      periodStart: true,
      periodEnd: true,
    },
  });

  const day = now.toISOString().slice(0, 10);
  const reason = `${COVERED} on ${day}`;
  const isFull = (row: { periodStart: Date; periodEnd: Date }) =>
    row.periodStart.getTime() >= paidFrom.getTime() &&
    row.periodEnd.getTime() <= windowEnd.getTime();

  // Lock order: the admin-alert advisory locks come BEFORE the first RfInvoice write, in a stable order.
  const partial = overlapping.filter((r) => !isFull(r)).sort((a, b) => (a.id < b.id ? -1 : 1));
  for (const row of partial) {
    await lockAdminAlert(tx, partlyCoveredKey(tenantId, row.id));
  }

  const voided: string[] = [];
  const flagged: string[] = [];
  for (const row of overlapping) {
    if (!isFull(row)) {
      const { count } = await tx.rfInvoice.updateMany({
        where: { id: row.id, tenantId, status: "OPEN" },
        data: { needsReview: true },
      });
      if (count === 0) continue;
      flagged.push(row.id);
      await raisePartlyCoveredOnce(tx, tenantId, actorId, row, day);
      continue;
    }
    const { count } = await tx.rfInvoice.updateMany({
      where: { id: row.id, tenantId, status: "OPEN" },
      data: {
        status: "VOID",
        voidedAt: now,
        voidReason: reason,
        // periodKey is deliberately NOT renamed: the period is consumed (see the header), unlike the admin void.
      },
    });
    if (count === 0) continue; // paid / voided by someone else since the read: leave it alone
    await writeAdminNotice(tx, {
      tenantId,
      actorId,
      action: AdminAuditAction.RF_INVOICE_VOIDED,
      message: `RouteFlow invoice ${row.number} voided.`,
      meta: {
        invoiceId: row.id,
        number: row.number,
        amount: Number(row.amount),
        reason,
        trigger: "activation",
      },
    });
    voided.push(row.id);
  }
  return { voided, flagged };
}

/** Where the unbroken paid time that ends in `start` begins. */
function startOfRun(start: Date, paid: readonly CoverageWindow[]): Date {
  const before = paid.find((w) => w.periodStart < start && w.periodEnd >= start);
  return before ? startOfRun(before.periodStart, paid) : start;
}

function partlyCoveredKey(tenantId: string, invoiceId: string): string {
  return `${AdminAuditAction.RF_INVOICE_PARTLY_COVERED}:${tenantId}:${invoiceId}`;
}

/** Transaction-scoped admin-alert advisory lock, the SAME key every `raise...Once` taker uses. */
async function lockAdminAlert(tx: any, dedupeKey: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"admin-alert"}), hashtext(${dedupeKey}))`;
}

/**
 * One notice per invoice: the claim key is looked up in the caller's transaction, under the admin-alert
 * advisory lock the caller already took (see the lock order on `voidCoveredRfInvoices`).
 */
async function raisePartlyCoveredOnce(
  tx: any,
  tenantId: string,
  actorId: string | null,
  row: { id: string; number: string },
  day: string,
): Promise<void> {
  const action = AdminAuditAction.RF_INVOICE_PARTLY_COVERED;
  const dedupeKey = partlyCoveredKey(tenantId, row.id);
  const seen = await tx.auditLog.findFirst({
    where: {
      tenantId,
      entityType: ADMIN_AUDIT_ENTITY,
      action,
      meta: { path: ["dedupeKey"], equals: dedupeKey },
    },
    select: { id: true },
  });
  if (seen) return;
  await writeAdminNotice(tx, {
    tenantId,
    actorId,
    action,
    message: `Partly covered by manual activation on ${day}`,
    meta: { invoiceId: row.id, number: row.number, dedupeKey },
  });
}
