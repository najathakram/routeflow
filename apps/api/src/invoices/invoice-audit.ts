import { OVERPAID_EPSILON, roundMoney } from "@routeflow/pricing";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";

/**
 * SA-763r P-3: the invoice-money audit rows, written IN the writer's own transaction (an audit row for a
 * rolled-back restatement would be a lie). `tx.auditLog.create` is tenant-scoped by the tenant tx proxy.
 * One helper per action so the meta shape is declared once; `actor` is the editing user's id (null for a
 * system writer).
 */
type AuditTx = { auditLog: { create(args: { data: Record<string, unknown> }): Promise<unknown> } };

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

/** R5.1: a re-sync of a NON-DRAFT invoice (the final document was restated). The issue date never moves. */
export function auditInvoiceRevised(
  tx: AuditTx,
  p: {
    invoiceId: string;
    orderId: string | null;
    actor: string | null;
    totalBefore: number;
    totalAfter: number;
    linesChanged: number;
    /** IF-1S PR 3: a sale correction's source, reason, before / after lines and stock lines (`SaleRevision.auditExtra`). */
    extra?: Record<string, unknown>;
  },
) {
  const { invoiceId, actor, extra, ...meta } = p;
  return write(tx, AUDIT_ACTIONS.INVOICE_REVISED, invoiceId, actor, {
    invoiceId,
    actor,
    ...meta,
    ...extra,
  });
}

type EditView = {
  lines: Array<Record<string, any>>;
  discount: unknown;
  shippingFee: unknown;
  taxAmount: unknown;
  total: unknown;
  dueDate: Date | null | undefined;
  notes?: unknown;
};
const num = (v: unknown) => roundMoney(Number(v ?? 0));
const lineView = (l: Record<string, any>) => ({
  id: l.id,
  productId: l.productId ?? null,
  qty: Number(l.qty ?? 0),
  boxes: l.boxes ?? null,
  pieces: l.pieces ?? null,
  unitPrice: num(l.unitPrice),
  subtotal: num(l.subtotal),
});
const figures = (v: EditView) => ({
  lines: v.lines.map(lineView),
  discount: num(v.discount),
  shippingFee: num(v.shippingFee),
  taxAmount: num(v.taxAmount),
  dueDate: v.dueDate ? new Date(v.dueDate).toISOString() : null,
});

/**
 * SA-1508: an admin edited an ISSUED invoice in place. ONE `invoice.revised` row per real edit, in the editing
 * transaction (a rolled-back edit leaves no row), with the before and after of every figure and line, the status move,
 * whether the save was figure-free, and (when the admin confirmed figures no line explains) both totals and taxes.
 * `impersonatedBy` rides only when a support session did the edit.
 */
export function auditIssuedInvoiceEdit(
  tx: AuditTx,
  p: {
    invoiceId: string;
    actor: string | null;
    impersonatedBy?: string | null;
    fromStatus: string;
    toStatus: string;
    before: EditView;
    after: EditView;
    figureFree: boolean;
    consented: boolean;
  },
) {
  const { before, after } = p;
  const lineKeys = (v: EditView) =>
    v.lines.map((l) => ({ orderItemId: l.id, qty: l.qty, subtotal: l.subtotal }));
  const meta = {
    source: "invoice-edit",
    invoiceId: p.invoiceId,
    actor: p.actor,
    fromStatus: p.fromStatus,
    toStatus: p.toStatus,
    totalBefore: num(before.total),
    totalAfter: num(after.total),
    linesChanged: countLinesChanged(lineKeys(before), lineKeys(after)),
    before: figures(before),
    after: figures(after),
    notesChanged: (before.notes ?? null) !== (after.notes ?? null),
    figureFree: p.figureFree,
    ...(p.consented && {
      consented: true,
      taxBefore: num(before.taxAmount),
      taxAfter: num(after.taxAmount),
    }),
  };
  return write(
    tx,
    AUDIT_ACTIONS.INVOICE_REVISED,
    p.invoiceId,
    p.actor,
    meta,
    p.impersonatedBy ? { impersonatedBy: p.impersonatedBy } : {},
  );
}

/** SA-1050 rule 3: a write-off. `amount` is the confirmed balance written off, `preTax` its pre-tax share (the event's figures). */
export function auditInvoiceWrittenOff(
  tx: AuditTx,
  p: { invoiceId: string; actor: string | null; amount: number; preTax: number; reason: string },
) {
  return write(tx, AUDIT_ACTIONS.INVOICE_WRITTEN_OFF, p.invoiceId, p.actor, p);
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
 * shows the excess). Both in the restating transaction. The issue date is never touched by a revision.
 */
export async function auditRestatement(
  tx: AuditTx,
  p: {
    invoiceId: string;
    orderId: string | null;
    actor: string | null;
    totalBefore: number;
    totalAfter: number;
    linesChanged: number;
    paid: number;
    extra?: Record<string, unknown>;
  },
) {
  await auditInvoiceRevised(tx, {
    invoiceId: p.invoiceId,
    orderId: p.orderId,
    actor: p.actor,
    totalBefore: p.totalBefore,
    totalAfter: p.totalAfter,
    linesChanged: p.linesChanged,
    extra: p.extra,
  });
  const overpaidBy = roundMoney(p.paid - p.totalAfter);
  if (overpaidBy > OVERPAID_EPSILON)
    await auditOverpaidAfterRestatement(tx, {
      invoiceId: p.invoiceId,
      paid: roundMoney(p.paid),
      total: p.totalAfter,
      overpaidBy,
      actor: p.actor,
    });
}
