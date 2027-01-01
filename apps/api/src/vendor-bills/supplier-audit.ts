import { roundMoney } from "@routeflow/pricing";
import type { AuditRef, AuditSnapshot } from "@routeflow/types";
import { writeAuditEvent, type AuditEvent, type AuditTx } from "../audit/audit-event";
import { currentImpersonatedBy } from "../tenant/impersonation-context";

/**
 * W-1504 PR-4 (R8): the supplier area's builders over `writeAuditEvent`, the one writer of the v1 envelope. Each money
 * writer on the supplier side (bill void, revert, delete, payment; supplier payment; supplier-credit draw and hand-back;
 * payment-to-credit; the degraded void) calls one of these inside its own transaction, after the row lock it already
 * takes, with `before` read under that lock. A refusal or a failed insert throws and rolls the writer's change back.
 *
 * Snapshots hold states and rounded figures only: a bill is `{status, total, totalPaid}` (`total` is `totalOwed`), a
 * supplier credit `{balance}`. A bill row's first ref is the bill itself labelled with its number, so the history still
 * reads by number once the bill is deleted. Names are resolved at read time, never stored.
 */
export type SupplierAuditActor = AuditEvent["actor"];

/** A staff request's actor: the user the controller passed (null when none) and the support session, if any. */
export function staffActor(userId: string | null | undefined): SupplierAuditActor {
  return { userId: userId ?? null, impersonatedBy: currentImpersonatedBy(), via: "STAFF" };
}

/** The bill columns a snapshot reads; Prisma Decimals and plain numbers alike. */
export type BillState = { status: string; totalOwed: unknown; totalPaid?: unknown };

const money = (v: unknown) => roundMoney(Number(v ?? 0));

export function billSnapshot(b: BillState): AuditSnapshot {
  return { status: String(b.status), total: money(b.totalOwed), totalPaid: money(b.totalPaid) };
}

type BillAction =
  | "supplier-bill.voided"
  | "supplier-bill.reverted"
  | "supplier-bill.deleted"
  | "supplier-bill.payment-recorded"
  | "supplier-bill.payment-edited"
  | "supplier-bill.payment-removed"
  | "supplier-bill.details-edited"
  | "vendor-bill.payment-moved-to-credit"
  | "vendor-bill.void-without-receipt";

export function auditBillEvent(
  tx: AuditTx,
  ev: {
    tenantId: string | null | undefined;
    action: BillAction;
    bill: { id: string; billNumber: string };
    actor: SupplierAuditActor;
    before: BillState | null;
    after: BillState | null;
    /** The edited fields' old and new values, stored beside the snapshots. */
    details?: { before: AuditSnapshot; after: AuditSnapshot };
    reason?: string | null;
    refs?: AuditRef[];
    extra?: Record<string, unknown>;
  },
): Promise<void> {
  return writeAuditEvent(tx, {
    tenantId: ev.tenantId ?? "",
    action: ev.action,
    entity: { type: "VendorBill", id: ev.bill.id },
    actor: ev.actor,
    before: ev.before && { ...billSnapshot(ev.before), ...ev.details?.before },
    after: ev.after && { ...billSnapshot(ev.after), ...ev.details?.after },
    reason: ev.reason,
    refs: [{ type: "VendorBill", id: ev.bill.id, label: ev.bill.billNumber }, ...(ev.refs ?? [])],
    ...(ev.extra ? { extra: ev.extra } : {}),
  });
}

/** A supplier credit's balance moved: drawn onto a bill (`applied`) or handed back by a void, delete or edit (`refunded`). */
export function auditSupplierCreditEvent(
  tx: AuditTx,
  ev: {
    tenantId: string | null | undefined;
    action: "supplier-credit.applied" | "supplier-credit.refunded";
    creditId: string;
    actor: SupplierAuditActor;
    balanceBefore: number;
    balanceAfter: number;
    refs: AuditRef[];
  },
): Promise<void> {
  return writeAuditEvent(tx, {
    tenantId: ev.tenantId ?? "",
    action: ev.action,
    entity: { type: "SupplierCredit", id: ev.creditId },
    actor: ev.actor,
    before: { balance: money(ev.balanceBefore) },
    after: { balance: money(ev.balanceAfter) },
    refs: ev.refs,
  });
}

/**
 * One lump-sum payment to a supplier spread over its bills (record supplier payment, statement apply): ONE row on the
 * supplier, never one per bill. Each bill, payment and any excess credit is a ref, so a bill's history finds it.
 */
export function auditSupplierPayment(
  tx: AuditTx,
  ev: {
    tenantId: string | null | undefined;
    supplierId: string;
    actor: SupplierAuditActor;
    amount: number;
    allocated: number;
    refs: AuditRef[];
    extra?: Record<string, unknown>;
  },
): Promise<void> {
  const amount = money(ev.amount);
  const allocated = money(ev.allocated);
  return writeAuditEvent(tx, {
    tenantId: ev.tenantId ?? "",
    action: "supplier-payment.recorded",
    entity: { type: "Supplier", id: ev.supplierId },
    actor: ev.actor,
    before: null,
    after: { amount, allocated, excess: roundMoney(amount - allocated) },
    refs: ev.refs,
    ...(ev.extra ? { extra: ev.extra } : {}),
  });
}
