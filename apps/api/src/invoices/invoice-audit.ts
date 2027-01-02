import { isDeepStrictEqual } from "util";
import { OVERPAID_EPSILON, roundMoney } from "@routeflow/pricing";
import type { InvoiceRevisionSource } from "@routeflow/types";
import { currentImpersonatedBy } from "../tenant/impersonation-context";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { writeAuditEvent } from "../audit/audit-event";
import { AUDIT_REASON_MAX } from "../audit/audit-event-registry";
import { sumConfirmed } from "./payment-predicates";
import { confirmedBalance } from "./invoice-balance-classify";
import { auditActorOf, type AuditActor } from "../audit/request-actor";
import { bestEffortLine } from "../audit/best-effort-line";
import { BILL_TO_ADDRESS_ORDER, invoiceAddresses } from "./invoice-bill-to";
import { currentRequestRole, currentRequestUserId } from "../tenant/impersonation-context";

/**
 * SA-763r P-3: the invoice-money audit rows, written IN the writer's own transaction (an audit row for a
 * rolled-back restatement would be a lie). `tx.auditLog.create` is tenant-scoped by the tenant tx proxy.
 * One helper per action so the meta shape is declared once; `actor` is the editing user's id (null for a
 * system writer).
 */
type AuditTx = { auditLog: { create(args: { data: Record<string, unknown> }): Promise<unknown> } };
/** W-3914: a revision also reads its own invoice. */
type RevisedTx = AuditTx & { invoice: { findFirst(args: any): Promise<any> } };

function write(
  tx: AuditTx,
  action: string,
  invoiceId: string,
  actor: string | null,
  meta: object,
  /** Columns only some writers carry (`impersonatedBy`): added when present, never an explicit null. */
  extra: Record<string, unknown> = {},
) {
  return tx.auditLog.create({
    data: { userId: actor, action, entityType: "invoice", entityId: invoiceId, meta, ...extra },
  });
}

/** IF-2b: what a reader must select for `revisionFigures`: a writer that hands over a narrower row records nulls. */
const selectOf = (fields: string) =>
  Object.fromEntries(fields.split(" ").map((k) => [k, true])) as Record<string, true>;
export const REVISION_LINE_SELECT = selectOf(
  "id productId description notes qty boxes pieces unitPrice discount subtotal",
);
export const REVISION_HEADER_SELECT = selectOf(
  "discount shippingFee taxAmount total dueDate issueDate paymentTermsLabel terms referenceNumber subject notes",
);
/** Both revision selects under one name, for a reader that spreads them into its own select. */
export const REVISION_SELECT = { header: REVISION_HEADER_SELECT, line: REVISION_LINE_SELECT };

/** IF-2b: an invoice as one revision saw it (a row with its lines). Header fields are read as values, never as a flag. */
export type RevisionView = {
  lines: Array<Record<string, any>>;
  discount: unknown;
  shippingFee: unknown;
  taxAmount: unknown;
  total: unknown;
  dueDate: Date | string | null | undefined;
  issueDate?: Date | string | null;
  paymentTermsLabel?: string | null;
  terms?: string | null;
  referenceNumber?: string | null;
  subject?: string | null;
  notes?: string | null;
};
const num = (v: unknown) => roundMoney(Number(v ?? 0));
const text = (v: string | null | undefined) => v ?? null;
/** A line's own words, null when empty: the product is optional, so the description can be the line's only name. */
const words = (v: string | null | undefined) => (v == null || v === "" ? null : v);
const lineView = (l: Record<string, any>) => ({
  id: l.id,
  productId: l.productId ?? null,
  description: words(l.description),
  notes: words(l.notes),
  qty: Number(l.qty ?? 0),
  boxes: l.boxes ?? null,
  pieces: l.pieces ?? null,
  unitPrice: num(l.unitPrice),
  discount: num(l.discount),
  subtotal: num(l.subtotal),
});

/**
 * IF-2b: THE one figures builder for both `invoice.revised` writers (the audit row is the revision record, section 11).
 * Money through `roundMoney`; `paid` is the confirmed payments (the status basis), null when the writer did not read them.
 */
export function revisionFigures(v: RevisionView, paid: number | null) {
  return {
    lines: v.lines.map(lineView),
    discount: num(v.discount),
    shippingFee: num(v.shippingFee),
    taxAmount: num(v.taxAmount),
    total: num(v.total),
    dueDate: v.dueDate ? new Date(v.dueDate).toISOString() : null,
    paid: paid == null ? null : num(paid),
    paymentTermsLabel: text(v.paymentTermsLabel),
    terms: text(v.terms),
    referenceNumber: text(v.referenceNumber),
    subject: text(v.subject),
    notes: text(v.notes),
  };
}

/** The confirmed payments on a row read with its `payments`, or null when the row carries none. */
const paidOf = (v: { payments?: unknown }) =>
  Array.isArray(v.payments) ? roundMoney(sumConfirmed(v.payments as any)) : null;

/** W-3914: whom and where this invoice is billed and shipped to as it is saved, so its version keeps that day's. */
async function billedToOf(tx: RevisedTx, id: string) {
  const parts = { line1: true, line2: true, city: true, state: true, zip: true };
  const addresses = { orderBy: BILL_TO_ADDRESS_ORDER, take: 1, select: parts };
  const customer = { select: { businessName: true, addresses } };
  const inv = await tx.invoice.findFirst({
    where: { id },
    select: { billTo: true, shipTo: true, customer },
  });
  return { name: text(inv?.customer?.businessName), ...invoiceAddresses(inv ?? {}) };
}

/** The ONE `invoice.revised` write: both writers build their meta here, through `revisionFigures` (census-pinned). */
async function writeRevised(
  tx: RevisedTx,
  p: {
    source: InvoiceRevisionSource;
    invoiceId: string;
    orderId?: string | null;
    actor: string | null;
    impersonatedBy?: string | null;
    fromStatus: string;
    toStatus: string;
    before: RevisionView;
    after: RevisionView;
    paid: number | null;
    linesChanged: number;
    /** B1611: an extra's `source` (the sale edit's) overrides the writer's, so it is a shared source too. */
    extra?: { source?: InvoiceRevisionSource } & Record<string, unknown>;
    /** W-2846: write no row when every figure, every line and the status stayed as they were. */
    skipUnchanged?: boolean;
  },
) {
  // W-3148: the invoice date is on the row only when the save moved it.
  const iso = (v: RevisionView["issueDate"]) => (v ? new Date(v).toISOString() : null);
  const moved = iso(p.before.issueDate) !== iso(p.after.issueDate) && !!p.before.issueDate;
  const dated = (v: RevisionView) => moved && { issueDate: iso(v.issueDate) };
  const meta = {
    source: p.source,
    invoiceId: p.invoiceId,
    ...(p.orderId !== undefined && { orderId: p.orderId }),
    actor: p.actor,
    fromStatus: p.fromStatus,
    toStatus: p.toStatus,
    totalBefore: num(p.before.total),
    totalAfter: num(p.after.total),
    linesChanged: p.linesChanged,
    // A writer's extra (IF-1S PR 3: the sale edit's source, reason and stock lines) rides along, but before and after
    // are always the full revision figures, never an extra's narrower copy (the revisions read shows them as they are).
    ...p.extra,
    before: { ...revisionFigures(p.before, p.paid), ...dated(p.before) },
    after: { ...revisionFigures(p.after, p.paid), ...dated(p.after) },
  };
  if (p.skipUnchanged && p.fromStatus === p.toStatus && isDeepStrictEqual(meta.before, meta.after))
    return;
  // IF-2b: the support user rides on every writer, passed or read from the request's support session.
  const impersonatedBy = p.impersonatedBy ?? currentImpersonatedBy();
  const extra = impersonatedBy ? { impersonatedBy } : {};
  // One per row: no save that writes a version moves the customer or the addresses.
  const billedTo = await billedToOf(tx, p.invoiceId);
  return write(
    tx,
    AUDIT_ACTIONS.INVOICE_REVISED,
    p.invoiceId,
    p.actor,
    { ...meta, billedTo },
    extra,
  );
}

/**
 * SA-1508: an admin edited an ISSUED invoice in place. ONE `invoice.revised` row per real edit, in the editing
 * transaction (a rolled-back edit leaves no row), with the before and after of every figure and line, the status move,
 * whether the save was figure-free, and (when the admin confirmed figures no line explains) both totals and taxes.
 * `impersonatedBy` rides only when a support session did the edit.
 */
export function auditIssuedInvoiceEdit(
  tx: RevisedTx,
  p: {
    invoiceId: string;
    actor: string | null;
    impersonatedBy?: string | null;
    fromStatus: string;
    toStatus: string;
    before: RevisionView & { payments?: unknown };
    after: RevisionView;
    figureFree: boolean;
    consented: boolean;
    /** W-1721: why the admin changed it (optional); trimmed, blank is null, cut at `AUDIT_REASON_MAX`. */
    reason?: string | null;
    /** W-3415: the first row of an invoice this edit made, so it does not read as revised. */
    unsent?: boolean;
  },
) {
  const { before, after } = p;
  const lineKeys = (v: RevisionView) =>
    v.lines.map((l) => ({ orderItemId: l.id, qty: l.qty, subtotal: l.subtotal }));
  return writeRevised(tx, {
    source: "invoice-edit",
    invoiceId: p.invoiceId,
    actor: p.actor,
    impersonatedBy: p.impersonatedBy,
    fromStatus: p.fromStatus,
    toStatus: p.toStatus,
    before,
    after,
    paid: paidOf(before),
    linesChanged: countLinesChanged(lineKeys(before), lineKeys(after)),
    extra: {
      notesChanged: (before.notes ?? null) !== (after.notes ?? null),
      figureFree: p.figureFree,
      reason: p.reason?.trim() ? p.reason.trim().slice(0, AUDIT_REASON_MAX) : null,
      ...(p.consented && {
        consented: true,
        taxBefore: num(before.taxAmount),
        taxAfter: num(after.taxAmount),
      }),
      ...(p.unsent && { unsent: true }),
    },
  });
}

/**
 * SA-1050 rule 3: a write-off. `amount` is the confirmed balance written off, `preTax` its pre-tax share (the event's figures).
 * W-3625: with `takenBack`, the same row the other way round.
 */
export function auditInvoiceWriteOff(
  tx: Parameters<typeof writeAuditEvent>[0],
  p: {
    invoiceId: string;
    tenantId: string;
    /** Its status while open: read under the write-off's row lock (B884), or what the take-back made it. */
    openStatus: string;
    takenBack?: boolean;
    actor: string | null;
    amount: number;
    preTax: number;
    /** What the invoice asks for while open, when that is not the ledger's `amount` (returned credit came off with it). */
    openBalance?: number;
    reason: string;
  },
) {
  const open = { status: p.openStatus, balanceDue: p.openBalance ?? p.amount };
  const off = { status: "WRITTEN_OFF", writtenOff: p.amount };
  // W-1504 PR-2c (R5): the v1 envelope. The old flat keys survive under `meta.extra`; the history reader branches on
  // `meta.v === 1`, so rows written before this stay on the legacy adapter.
  return writeAuditEvent(tx, {
    tenantId: p.tenantId,
    action: p.takenBack ? "invoice.reinstated" : "invoice.written_off",
    entity: { type: "invoice", id: p.invoiceId },
    actor: {
      userId: p.actor,
      impersonatedBy: currentImpersonatedBy(),
      via: p.actor ? "STAFF" : "SYSTEM",
    },
    before: p.takenBack ? off : open,
    after: p.takenBack ? open : off,
    reason: p.reason,
    refs: [],
    extra: { amount: p.amount, preTax: p.preTax, reason: p.reason },
  });
}

/** M6: a restatement left the invoice paid beyond its new total (it is held out of PAID, `overpaidBy` shows it). */
export function auditOverpaidAfterRestatement(
  tx: AuditTx,
  p: { invoiceId: string; paid: number; total: number; overpaidBy: number; actor: string | null },
) {
  return write(tx, AUDIT_ACTIONS.INVOICE_OVERPAID_AFTER_RESTATEMENT, p.invoiceId, p.actor, p);
}

/** [L-O2]: the operator's deliberate standalone overpayment (the only `onOverpaid: "PAID"` caller). */
export function auditDeliberateOverpayment(
  tx: AuditTx,
  p: { invoiceId: string; paymentGroupId: string; overpaidBy: number; actor: string | null },
) {
  return write(tx, AUDIT_ACTIONS.INVOICE_DELIBERATE_OVERPAYMENT, p.invoiceId, p.actor, p);
}

/** B1659 F-5 (RECORD mode): a DRAFT was issued at the door while its order was out of step; codes and ids only. */
export function auditIssuedOutOfStep(
  tx: AuditTx,
  p: { invoiceId: string; orderId: string; codes: string },
) {
  return write(tx, AUDIT_ACTIONS.INVOICE_ISSUED_OUT_OF_STEP, p.invoiceId, null, p);
}

type PriorLine = { orderItemId?: string | null; qty?: unknown; subtotal?: unknown };

/**
 * How many order lines a restatement changed: a line whose qty or subtotal differs, plus lines added and
 * removed (by `orderItemId`; a line with no provenance counts as one changed line when the invoice's
 * line count differs). A no-op re-sync of an unchanged invoice is 0.
 */
export function countLinesChanged(prior: PriorLine[], next: PriorLine[]): number {
  const money = (v: unknown) => roundMoney(Number(v ?? 0));
  const key = (l: PriorLine, i: number) => l.orderItemId ?? `#${i}`;
  const before = new Map(prior.map((l, i) => [key(l, i), l]));
  const after = new Map(next.map((l, i) => [key(l, i), l]));
  let changed = 0;
  for (const [k, l] of after) {
    const b = before.get(k);
    if (!b || Number(b.qty) !== Number(l.qty) || money(b.subtotal) !== money(l.subtotal)) changed++;
  }
  for (const k of before.keys()) if (!after.has(k)) changed++;
  return changed;
}

/**
 * A NON-DRAFT invoice was restated by an order edit (`rebuildSiblingDrafts` preserveStatus, or the issued
 * deposit mirror): the `invoice.revised` row, plus the `invoice.overpaid-after-restatement` row when the
 * confirmed payments now exceed the new total (the status helper holds it out of PAID; `overpaidBy`
 * shows the excess). Both in the restating transaction. A restatement itself never moves the issue date (W-3148: a
 * sent sale's edit writes it, and then the row carries both days).
 */
export async function auditRestatement(
  tx: RevisedTx,
  p: {
    orderId: string | null;
    actor: string | null;
    /** The invoice row read before the restatement, with its `payments` (the revision's `paid`). */
    before: RevisionView & { id: string; status: string; payments?: unknown };
    after: RevisionView & { status: string };
    linesChanged: number;
    /** External money only: the overpaid judge's basis. */
    paid: number;
    extra?: { source?: InvoiceRevisionSource } & Record<string, unknown>;
    skipUnchanged?: boolean;
  },
) {
  const { id: invoiceId, status, sentAt, internalNotes }: any = p.before;
  // W-3086: a change to a draft never sent doesn't mark it Revised; one taken back (its page logs it, an order edit notes it) is
  const back = { entityId: invoiceId, action: "invoice.reverted-to-draft" };
  const draft = status === "DRAFT" && !sentAt && !internalNotes?.includes("reverted to Draft");
  const unsent = draft && !(await (tx as any).auditLog.count({ where: back }));
  await writeRevised(tx, {
    source: "order-edit",
    invoiceId,
    orderId: p.orderId,
    actor: p.actor,
    fromStatus: p.before.status,
    toStatus: p.after.status,
    before: p.before,
    after: p.after,
    paid: paidOf(p.before),
    linesChanged: p.linesChanged,
    extra: unsent ? { ...p.extra, unsent } : p.extra,
    skipUnchanged: p.skipUnchanged,
  });
  const totalAfter = num(p.after.total);
  const overpaidBy = roundMoney(p.paid - totalAfter);
  if (overpaidBy > OVERPAID_EPSILON)
    await auditOverpaidAfterRestatement(tx, {
      invoiceId,
      paid: roundMoney(p.paid),
      total: totalAfter,
      overpaidBy,
      actor: p.actor,
    });
}

/** W-1504 PR-2 (R4): the money figures an invoice row's before/after carries. Never `total - paid` by hand. */
export type InvoiceAuditFigures = {
  status: string;
  total: number;
  balanceDue: number;
  confirmedPaid: number;
};

/**
 * W-1504 PR-2 (R4): an invoice as an `invoice.*` row records it, read on the writer's transaction AFTER its lock and
 * BEFORE its first write (a void reads it before the wallet release, so the money it hands back is still counted).
 * `total` through `roundMoney`, `confirmedPaid` through `sumConfirmed`, `balanceDue` through `confirmedBalance` (the
 * write-off's own helper). Also the ids the row's refs name: the advance and credit-note applications it still holds.
 */
export async function invoiceAuditSnapshot(tx: any, invoiceId: string) {
  const inv = await tx.invoice.findUnique({
    where: { id: invoiceId },
    select: {
      tenantId: true,
      invoiceNumber: true,
      orderId: true,
      status: true,
      total: true,
      payments: {
        select: {
          amount: true,
          status: true,
          method: true,
          advancePaymentId: true,
          creditNoteId: true,
        },
      },
    },
  });
  if (!inv) return null;
  const live = (inv.payments ?? []).filter((p: { status: string }) => p.status === "PAID");
  const figures: InvoiceAuditFigures = {
    status: inv.status,
    total: roundMoney(Number(inv.total)),
    balanceDue: confirmedBalance(inv.total, inv.payments),
    confirmedPaid: sumConfirmed(inv.payments),
  };
  return {
    tenantId: inv.tenantId as string,
    invoiceNumber: inv.invoiceNumber as string,
    orderId: (inv.orderId ?? null) as string | null,
    figures,
    advanceIds: live
      .filter(
        (p: { method: string; advancePaymentId: string | null }) =>
          p.method === "ADVANCE" && p.advancePaymentId,
      )
      .map((p: { advancePaymentId: string }) => p.advancePaymentId),
    creditNoteIds: live
      .filter((p: { creditNoteId: string | null }) => p.creditNoteId)
      .map((p: { creditNoteId: string }) => p.creditNoteId),
  };
}

type StatusMoveAction =
  "invoice.unvoided" | "invoice.reverted-to-draft" | "invoice.reopened" | "invoice.deleted";
type MovedInvoice = { id: string; tenantId: string; orderId?: string | null };

/**
 * W-1504 PR-2 commit 3 (R4): one row for an invoice status move, in the writer's own transaction (it commits or rolls
 * back with the move, L-202). Ids, states and rounded figures only; the refs name the order, plus any the caller adds.
 */
function auditStatusMove(
  tx: Parameters<typeof writeAuditEvent>[0],
  action: StatusMoveAction,
  inv: MovedInvoice,
  actor: AuditActor,
  before: Record<string, unknown>,
  after: Record<string, unknown> | null,
  opts: Partial<Pick<Parameters<typeof writeAuditEvent>[1], "reason" | "refs" | "extra">> = {},
) {
  return writeAuditEvent(tx, {
    tenantId: inv.tenantId,
    action,
    entity: { type: "invoice", id: inv.id },
    actor,
    before,
    after,
    reason: opts.reason ?? null,
    refs: [...(inv.orderId ? [{ type: "Order", id: inv.orderId }] : []), ...(opts.refs ?? [])],
    extra: opts.extra,
  });
}

/** W-3998: what an order save can't rename a line by (it gives it a new id), and the quantity and amount billed under it. */
export const lineKey = (i: any) => `${i.orderItemId ?? i.id} ${i.productId}`;
export function billedByLine(items: any[]) {
  const out: Record<string, [number, number]> = {};
  for (const i of items) {
    const [qty, subtotal] = out[lineKey(i)] ?? [0, 0];
    out[lineKey(i)] = [qty + Number(i.qty), roundMoney(subtotal + Number(i.subtotal))];
  }
  return out;
}

/** Unvoid: VOID back to DRAFT, the total unchanged; the reason is the staff member's optional words. */
export async function auditInvoiceUnvoided(
  tx: Parameters<typeof writeAuditEvent>[0] & { invoiceItem: { findMany: (a: any) => any } },
  inv: MovedInvoice & { total: unknown },
  actor: AuditActor,
  reason: string | null | undefined,
) {
  const total = roundMoney(Number(inv.total));
  const items: any[] = await tx.invoiceItem.findMany({ where: { invoiceId: inv.id } });
  return auditStatusMove(
    tx,
    "invoice.unvoided",
    inv,
    actor,
    { status: "VOID", total },
    { status: "DRAFT", total },
    // W-3998: each line as it came back, for the Send. One text: a long invoice stays under the row's value cap
    { reason, extra: { lines: JSON.stringify(billedByLine(items)) } },
  );
}

/** Revert and reopen: the before is `invoiceAuditSnapshot`, read in the flow's tx before its write; after is DRAFT. */
export function auditInvoiceBackToDraft(
  tx: Parameters<typeof writeAuditEvent>[0],
  action: "invoice.reverted-to-draft" | "invoice.reopened",
  id: string,
  before: NonNullable<Awaited<ReturnType<typeof invoiceAuditSnapshot>>>,
  actor: AuditActor,
) {
  const inv = { id, tenantId: before.tenantId, orderId: before.orderId };
  return auditStatusMove(tx, action, inv, actor, before.figures, { status: "DRAFT" });
}

/**
 * Delete: written BEFORE the delete, in its transaction. AuditLog has no FK to Invoice, so the row outlives the
 * invoice; the invoice ref carries its number as the label, the only name left once it is gone.
 */
export function auditInvoiceDeleted(
  tx: Parameters<typeof writeAuditEvent>[0],
  inv: MovedInvoice & { status: string; total: unknown; invoiceNumber: string },
  actor: AuditActor,
) {
  return auditStatusMove(
    tx,
    "invoice.deleted",
    inv,
    actor,
    { status: inv.status, total: roundMoney(Number(inv.total)) },
    null,
    { refs: [{ type: "Invoice", id: inv.id, label: inv.invoiceNumber }] },
  );
}

/** The History line of a draft issued with no email (Mark as Sent, hand-over, deposit, delivery). Never blocks the issue. */
export function auditInvoiceMarkedSent(
  db: any,
  invoice: { id: string; tenantId: string | null | undefined },
  actor: AuditActor = auditActorOf({ sub: currentRequestUserId(), role: currentRequestRole() }),
): Promise<void> {
  return bestEffortLine(db, `invoice ${invoice.id}`, () =>
    writeAuditEvent(db, {
      tenantId: invoice.tenantId as string,
      action: "invoice.marked-sent",
      entity: { type: "invoice", id: invoice.id },
      actor,
      before: { status: "DRAFT" },
      after: { status: "SENT" },
      refs: [],
    }),
  );
}
