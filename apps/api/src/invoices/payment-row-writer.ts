import { PaymentRecordedVia as PaymentRecordedViaEnum } from "@prisma/client";
import type { PaymentRecordedVia } from "@routeflow/types";
import { roundMoney } from "@routeflow/pricing";
import type { AuditTx } from "../audit/audit-event";
import { bestEffortLine } from "../audit/best-effort-line";
import type { AuditActor } from "../audit/request-actor";
import { auditPaymentEdit, auditPaymentEvent, paymentAuditActor } from "./payment-audit";

/**
 * W-1503 K2a (SA-1549 (b) D2, decision W-1503-K): the ONE door for creating an `InvoicePayment` row. Every writer
 * hands it the row's data and WHO recorded it (`by`); the door stamps `recordedById` and `recordedVia`. There is no
 * default recorder: a public entry that does not name one does not compile, and a caller that gets past the types
 * (JS, `as any`) is refused by `assertRecorder` before anything is written.
 *
 * `recordedVia` names the channel, `recordedById` names the person. Old rows stay null and are never inferred (L-125).
 *
 * The door takes no lock and opens no transaction: it runs inside the caller's (pinned by its spec). It adds no amount
 * guard, clamp or refusal; an overpayment stays customer credit.
 */

/** The channels whose rows always carry a signed-in user (every channel except the two below). */
type UserVia = Exclude<PaymentRecordedVia, "BUYER_ONLINE" | "SYSTEM">;

/** Who recorded a row. STAFF, DRIVER, COUNTER and IMPORT carry a user; BUYER_ONLINE may carry none only at the card settle; SYSTEM never has one. */
export type PaymentRecorder =
  | {
      via: UserVia;
      userId: string;
      /** The platform admin behind the request (a support session, or a SUPER_ADMIN acting directly): the door writes one support audit row. */
      impersonatedBy?: string | null;
    }
  | { via: "BUYER_ONLINE"; userId: string | null; impersonatedBy?: string | null }
  | { via: "SYSTEM"; userId: null; impersonatedBy?: null };

/** Automatic applications (the credit sweeps and settle, a return's own-invoice apply) and scripts. Nothing else. */
export const SYSTEM_RECORDER: PaymentRecorder = { via: "SYSTEM", userId: null };
/** The Stripe settle: the buyer paid online and no staff user is in the request. */
export const BUYER_CARD_RECORDER: PaymentRecorder = { via: "BUYER_ONLINE", userId: null };

/** The surface a request came through; `recorderOf` is the one mapping from it (and the signed-in user) to a recorder. */
export type RecorderSurface = Exclude<UserVia, "DRIVER"> | "STOP" | "BUYER_APPROVAL";

/** The part of the signed-in principal the mapping reads (a `JwtPayload` fits). */
export type RecorderUser = {
  sub?: string | null;
  role?: string | null;
  impersonatedBy?: string | null;
};

function viaOfSurface(surface: Exclude<RecorderSurface, "STOP">): PaymentRecordedVia {
  if (surface === "BUYER_APPROVAL") return "BUYER_ONLINE";
  return surface; // STAFF, COUNTER and IMPORT are named alike on both sides
}

/**
 * The one mapping from the request's user and surface to the recorder. A stop is DRIVER for a driver, STAFF for an
 * office user who completes it. Under impersonation `sub` is the tenant user, so that user is stamped and
 * `impersonatedBy` keeps the support admin; a SUPER_ADMIN token that is not impersonating is stamped by its own `sub`
 * as STAFF, and it too carries `impersonatedBy` (its own id), so a support action always leaves its support row.
 */
export function recorderOf(
  user: RecorderUser | null | undefined,
  surface: RecorderSurface,
): PaymentRecorder {
  const via: PaymentRecordedVia =
    surface === "STOP" ? (user?.role === "DRIVER" ? "DRIVER" : "STAFF") : viaOfSurface(surface);
  const admin = user?.impersonatedBy ?? (user?.role === "SUPER_ADMIN" ? (user.sub ?? null) : null);
  return {
    via,
    userId: user?.sub ?? null,
    ...(admin ? { impersonatedBy: admin } : {}),
  } as PaymentRecorder;
}

const NEEDS_USER: ReadonlySet<string> = new Set(
  Object.values(PaymentRecordedViaEnum).filter((v) => v !== "BUYER_ONLINE" && v !== "SYSTEM"),
);

/** Throws `PAYMENT_RECORDER_REQUIRED` unless `by` is a well-formed recorder. Programming error: a plain Error, never a 4xx. */
export function assertRecorder(by: unknown): asserts by is PaymentRecorder {
  const r = by as { via?: unknown; userId?: unknown } | null | undefined;
  const via = r?.via;
  const userId = r?.userId;
  const ok =
    !!r &&
    typeof via === "string" &&
    (Object.values(PaymentRecordedViaEnum) as string[]).includes(via) &&
    (NEEDS_USER.has(via)
      ? typeof userId === "string" && userId !== ""
      : via === "SYSTEM"
        ? userId === null
        : userId === null || (typeof userId === "string" && userId !== ""));
  if (!ok) {
    throw new Error(
      `PAYMENT_RECORDER_REQUIRED: a payment row names who recorded it (got via=${String(via)}, userId=${String(userId)})`,
    );
  }
}

/** The columns the door stamps on a row (the AdvancePayment writer stamps the same two). */
export function recorderData(by: PaymentRecorder): {
  recordedById: string | null;
  recordedVia: PaymentRecordedVia;
} {
  assertRecorder(by);
  return { recordedById: by.userId, recordedVia: by.via };
}

/** Who an audit row names for this recorder: a platform admin acting directly is the support admin, not also a tenant user. */
export function recorderActor(by: PaymentRecorder): AuditActor {
  return {
    userId: by.impersonatedBy && by.userId === by.impersonatedBy ? null : by.userId,
    impersonatedBy: by.impersonatedBy ?? null,
    via: by.via,
  };
}

/** Applied credit memos and customer credit have their own lines; an import would flood Activity. */
const NO_RECORDED_LINE: ReadonlySet<unknown> = new Set(["CREDIT_NOTE", "ADVANCE"]);

/** The "Payment recorded" line. A later part of a split stays out of Activity (the reader totals on the first). */
function recordedLine(
  tx: any,
  row: any,
  by: PaymentRecorder,
  part: boolean,
  groupId?: string,
): Promise<void> {
  return bestEffortLine(tx, `payment ${row.id}`, () =>
    auditPaymentEvent(tx as AuditTx, {
      tenantId: row.tenantId,
      kind: part ? "recorded-part" : "recorded",
      paymentId: row.id,
      invoiceId: row.invoiceId,
      groupId,
      actor: recorderActor(by),
      before: {},
      after: row,
    }),
  );
}

/**
 * Creates the row, stamped, with its "Payment recorded" line. Under a support actor (`by.impersonatedBy`) it also writes one `payment.recorded-by-support`
 * audit row in the same transaction, so the platform admin is findable without a column.
 * `laterPart`: the caller is splitting one payment and this is not its first row. A row not told so is its own payment.
 */
export async function createPaymentRowInTx(
  tx: any,
  data: any,
  by: PaymentRecorder,
  laterPart = false,
  lineGroupId?: string,
): Promise<any> {
  assertRecorder(by);
  const row = await tx.invoicePayment.create({ data: { ...data, ...recorderData(by) } });
  const groupId = row.paymentGroupId ?? lineGroupId;
  const part = laterPart && !!groupId; // with no group there is no total to join
  if (by.impersonatedBy) {
    await auditPaymentEvent(tx as AuditTx, {
      tenantId: row.tenantId ?? data.tenantId,
      kind: part ? "recorded-by-support-part" : "recorded-by-support",
      paymentId: row.id,
      invoiceId: row.invoiceId,
      groupId,
      actor: recorderActor(by),
      before: {},
      after: row,
    });
  } else if (by.via !== "IMPORT" && !NO_RECORDED_LINE.has(data.method)) {
    await recordedLine(tx, row, by, part, groupId);
  }
  return row;
}

type StoredRow = {
  id: string;
  invoiceId: string;
  status?: unknown;
  paymentGroupId?: string | null;
};
type RowEditor = Parameters<typeof paymentAuditActor>[0];

/** W-1900: the ONE `invoicePayment.update` of a row edit and its `payment.edited` / `payment.voided` row; the doors below are its only callers. */
async function writeRowInTx(
  tx: any,
  tenantId: string | null,
  stored: StoredRow,
  data: Record<string, unknown>,
  actor: AuditActor,
): Promise<void> {
  await tx.invoicePayment.update({ where: { id: stored.id }, data });
  await auditPaymentEdit(tx, tenantId, actor, stored, data);
}

/** `updatePayment`'s door: the staff edit, every guard already passed by the caller. */
export function editPaymentRowInTx(
  tx: any,
  tenantId: string | null,
  user: RowEditor,
  stored: StoredRow,
  written: Record<string, unknown>,
): Promise<void> {
  return writeRowInTx(tx, tenantId, stored, written, paymentAuditActor(user));
}

/**
 * W-1900: the order cut's door: lowers ONE PAID row's amount to `newAmount` (at least 0.01, below the stored amount) and
 * writes nothing else. A status key, a non-PAID row or a raise is a programming error (a plain Error, as `assertRecorder`).
 * W-2588: `wholePayment` (a take-back void, or a cut that needs all of it) lowers the row to exactly 0.00 instead; nothing else changes.
 */
export function lowerPaymentAmountInTx(
  tx: any,
  tenantId: string | null,
  actor: AuditActor,
  stored: StoredRow & { amount: unknown },
  newAmount: number,
  opts: { wholePayment?: boolean } = {},
): Promise<void> {
  const next = roundMoney(newAmount);
  const floorOk = opts.wholePayment ? next === 0 : next >= 0.01;
  if (stored.status !== "PAID" || !floorOk || !(next < roundMoney(Number(stored.amount))))
    throw new Error(
      `PAYMENT_LOWER_REFUSED: only a PAID row's amount goes down, to 0.01 or more (got status=${String(stored.status)}, ${String(stored.amount)} to ${String(newAmount)})`,
    );
  return writeRowInTx(tx, tenantId, stored, { amount: next }, actor);
}

/**
 * W-1503 K3: the ONE `invoicePayment.delete` outside the tenant resets: writes one `payment.released` row (what the row
 * held, who released it), then deletes the row, on the caller's transaction (no lock, no transaction of its own).
 * `stored` is the row the caller already holds. H-7 (a release becomes a VOID) changes this body only.
 */
export async function releasePaymentRowInTx(
  tx: any,
  tenantId: string | null,
  actor: AuditActor,
  stored: StoredRow,
): Promise<void> {
  // K4: the invoice is still there now; an order delete removes it next, so the row keeps the customer.
  const inv = await tx.invoice.findUnique({
    where: { id: stored.invoiceId },
    select: { customerId: true },
  });
  await auditPaymentEvent(tx, {
    tenantId,
    kind: "released",
    paymentId: stored.id,
    invoiceId: stored.invoiceId,
    groupId: stored.paymentGroupId ?? null,
    customerId: inv?.customerId ?? null,
    actor,
    before: stored,
    after: {},
  });
  await tx.invoicePayment.delete({ where: { id: stored.id } });
}
