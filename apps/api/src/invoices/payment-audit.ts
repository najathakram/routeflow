import { roundMoney } from "@routeflow/pricing";
import { writeAuditEvent, type AuditTx } from "../audit/audit-event";
import { auditActorOf, type AuditActor } from "../audit/request-actor";

/**
 * W-1503 H-2 (SA-1549 D2): the `payment.*` audit rows. Every edit, void and bounce of an `InvoicePayment` writes ONE row
 * through `auditPaymentEvent`, inside the writer's own transaction, so the row commits or rolls back with the change.
 * The entity is `{ type: "payment", id: <payment id> }`, so the `[entityType, entityId]` index serves the history read.
 * K2a stamps `voidedById` / `voidReason` on rows voided from then on; older voids keep the actor and reason only in this row.
 */

/** Why a payment became VOID. TEXT in H-5's column with no DB CHECK, so a new reason is a row here, not a migration. */
export const PAYMENT_VOID_REASON_VALUES = [
  "STAFF_VOID",
  "BOUNCED",
  "SALE_VOIDED",
  "SOURCE_BOUNCED", // W-1899: a use of the kept credit of a receipt whose check bounced (check-bounce.ts)
  "SOURCE_VOIDED", // W-1899: a use of the kept credit of a receipt a staff void took back
  "MISAPPLIED", // W-1899: the money arrived but went on the wrong invoice; the receipt's kept credit stays
  "REPAIR", // W-1503 K2a: a repair script voided the row by hand (scripts/repair-*.mjs); voidedById stays NULL
] as const;
export type PaymentVoidReason = (typeof PAYMENT_VOID_REASON_VALUES)[number];

/** What a void writer is told: the reason to store (required), who did it, and the reason asked for when it is not the stored one. */
export type PaymentVoidWhy = {
  reason: PaymentVoidReason;
  actor: AuditActor;
  requestedReason?: PaymentVoidReason;
};

export type PaymentAuditKind =
  | "recorded"
  | "recorded-part"
  | "edited"
  | "voided"
  | "bounced"
  | "recorded-by-support"
  | "recorded-by-support-part"
  | "released";

/** The audited columns. No image key, no customer field: what moved money or its state. */
export const PAYMENT_AUDIT_FIELDS = [
  "amount",
  "method",
  "status",
  "reference",
  "checkNumber",
  "checkDate",
  "bankName",
  "paidAt",
  "settledAt",
  "bankCharges",
  "checkStatus",
  "voidedAt",
  "bouncedAt",
  "nsfFeeAmount",
] as const;
type Field = (typeof PAYMENT_AUDIT_FIELDS)[number];
const MONEY: ReadonlySet<Field> = new Set(["amount", "bankCharges", "nsfFeeAmount"]);

type Snapshot = Partial<Record<Field, unknown>>;

const norm = (f: Field, v: unknown): unknown => {
  if (v === undefined || v === null) return null;
  if (v instanceof Date) return v.toISOString();
  if (MONEY.has(f)) return roundMoney(Number(v));
  return v;
};

/** The audited fields of a payment row (or of a `data` write), normalized: money rounded, dates as ISO strings. */
export function paymentAuditSnapshot(row: Record<string, unknown>): Snapshot {
  const out: Snapshot = {};
  for (const f of PAYMENT_AUDIT_FIELDS) if (f in row) out[f] = norm(f, row[f]);
  return out;
}

/** The actor of a payment row: the signed-in staff user handed to the writer (body: audit/request-actor.ts). */
export const paymentAuditActor = auditActorOf;

const ACTION: Record<PaymentAuditKind, `payment.${PaymentAuditKind}`> = {
  recorded: "payment.recorded",
  "recorded-part": "payment.recorded-part",
  edited: "payment.edited",
  voided: "payment.voided",
  bounced: "payment.bounced",
  "recorded-by-support": "payment.recorded-by-support", // W-1503 K2a: the payment row door, under a support actor
  "recorded-by-support-part": "payment.recorded-by-support-part",
  released: "payment.released", // W-1503 K3: the row is about to be deleted (releasePaymentRowInTx)
};

/**
 * Writes the one row of an edit, void or bounce. `before` is the stored row read under the invoice lock; `after` is the
 * same fields as written. Only fields that changed are kept, on both sides. An edit that changed nothing writes no row;
 * a void or bounce always writes one. Returns whether a row was written.
 */
export async function auditPaymentEvent(
  tx: AuditTx,
  input: {
    tenantId: string | null | undefined;
    kind: PaymentAuditKind;
    paymentId: string;
    invoiceId: string;
    groupId?: string | null;
    /** K4: a released row names its customer, so the history finds it after the invoice is deleted. */
    customerId?: string | null;
    actor: AuditActor;
    reason?: PaymentVoidReason | null;
    /** W-1503 K2b: kept in the row beside the stored reason when the two differ. */
    requestedReason?: PaymentVoidReason;
    before: Record<string, unknown>;
    after: Record<string, unknown>;
  },
): Promise<boolean> {
  const b = paymentAuditSnapshot(input.before);
  const a = paymentAuditSnapshot(input.after);
  const changed = PAYMENT_AUDIT_FIELDS.filter(
    (f) => f in a && JSON.stringify(a[f]) !== JSON.stringify(b[f] ?? null),
  );
  if (input.kind === "edited" && changed.length === 0) return false;
  // A void or bounce also names what was voided (amount, method), which did not change.
  const keep: Field[] =
    input.kind === "edited"
      ? changed
      : PAYMENT_AUDIT_FIELDS.filter(
          (f) =>
            f === "amount" ||
            f === "method" ||
            (input.kind === "released" && f === "status") ||
            changed.includes(f),
        );
  const pick = (s: Snapshot) => Object.fromEntries(keep.map((f) => [f, s[f] ?? null]));
  await writeAuditEvent(tx, {
    tenantId: input.tenantId as string,
    action: ACTION[input.kind],
    entity: { type: "payment", id: input.paymentId },
    actor: input.actor,
    before: input.kind.startsWith("recorded") ? null : pick(b), // a recording has no before
    after: input.kind === "released" ? null : pick(a), // a released row has no after
    reason: input.reason ?? null,
    refs: [
      { type: "Invoice", id: input.invoiceId },
      ...(input.groupId ? [{ type: "PaymentGroup", id: input.groupId }] : []),
      ...(input.customerId ? [{ type: "Customer", id: input.customerId }] : []),
    ],
    ...(input.requestedReason && { extra: { requestedReason: input.requestedReason } }),
  });
  return true;
}

type PaymentRow = Record<string, unknown> & {
  id: string;
  invoiceId: string;
  status?: unknown;
  paymentGroupId?: string | null;
};
type Principal = Parameters<typeof paymentAuditActor>[0];

/** A staff void (`voidPayment`): reason STAFF_VOID, the signed-in user. */
export const staffVoid = (user: Principal): PaymentVoidWhy => ({
  reason: "STAFF_VOID",
  actor: paymentAuditActor(user),
});

/**
 * An edit's `data`, dated: an edit INTO VOID stamps `voidedAt` (`voidDateOf` reads it); a reopen out of VOID clears it with `voidedById` and `voidReason` (the audit rows keep the history).
 * Any other edit is returned unchanged.
 */
export function withVoidStamp<D extends { status?: unknown }>(fromStatus: unknown, data: D) {
  // scan-ok: draft-payment-not-void — one row's own status transition (stored -> written), never a sibling sum.
  if (data.status === "VOID" && fromStatus !== "VOID") return { ...data, voidedAt: new Date() };
  if (fromStatus === "VOID" && data.status !== undefined && data.status !== "VOID")
    return { ...data, voidedAt: null, voidedById: null, voidReason: null }; // a live row never says who voided it
  return data;
}

/** `updatePayment`'s row: `payment.voided` (STAFF_VOID) when the edit voided it, else `payment.edited` (changed fields). */
export function auditPaymentEdit(
  tx: AuditTx,
  tenantId: string | null | undefined,
  actor: AuditActor,
  stored: PaymentRow,
  written: Record<string, unknown>,
) {
  // scan-ok: draft-payment-not-void — one row's own status transition (stored -> written), never a sibling sum.
  const voiding = written.status === "VOID" && stored.status !== "VOID";
  const set = Object.fromEntries(Object.entries(written).filter(([, v]) => v !== undefined));
  return auditPaymentEvent(tx, {
    tenantId,
    kind: voiding ? "voided" : "edited",
    paymentId: stored.id,
    invoiceId: stored.invoiceId,
    groupId: stored.paymentGroupId ?? null,
    actor,
    reason: voiding ? "STAFF_VOID" : null,
    before: stored,
    after: { ...stored, ...set },
  });
}

/** `setCheckStatus(BOUNCED)`'s row: reason BOUNCED; the bounce keeps `bouncedAt` only (voidDateOf = voidedAt ?? bouncedAt). */
export function auditPaymentBounce(
  tx: AuditTx,
  tenantId: string | null | undefined,
  user: Principal,
  stored: PaymentRow,
  bouncedAt: Date,
  nsfFeeAmount: number,
) {
  return auditPaymentEvent(tx, {
    tenantId,
    kind: "bounced",
    paymentId: stored.id,
    invoiceId: stored.invoiceId,
    groupId: stored.paymentGroupId ?? null,
    actor: paymentAuditActor(user),
    reason: "BOUNCED",
    before: stored,
    after: { ...stored, status: "VOID", checkStatus: "BOUNCED", bouncedAt, nsfFeeAmount },
  });
}
