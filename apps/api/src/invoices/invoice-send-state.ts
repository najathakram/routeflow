import { createHash } from "node:crypto";
import { BadRequestException, HttpException, HttpStatus, Logger } from "@nestjs/common";
import {
  EmailDeliveryStatus,
  InvoiceStatus,
  PaymentMethod,
  PaymentStatus,
  Prisma,
} from "@prisma/client";
import { CONFIRMED_PAYMENT, round4, roundMoney, splitConfirmed } from "@routeflow/pricing";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { currentImpersonatedBy } from "../tenant/impersonation-context";
import { API_ERROR_CODES } from "../common/api-error-codes";
import type { EmailKind } from "../email/email-kinds";
import type { PrismaService } from "../prisma/prisma.service";
import { resolvePendingMirror } from "./pending-mirror";
import { BILL_TO_ADDRESS_ORDER, invoiceAddresses } from "./invoice-bill-to";
import { invoiceItemCode } from "./invoice-item-code";
import { CUSTOMER_MOVE_ACTION } from "./invoice-moved-from";
import { issuedBefore, resolveInvoiceVariant } from "./invoice-stage";
import type { ChannelPrincipal } from "../selling-restrictions/selling-restrictions.core";

/**
 * Owner issue #2088: re-emailing an invoice, with "sent before, modified since" vs "no changes since".
 *
 * RECORD: one AuditLog row per delivered email (`invoice.emailed`, entityType "invoice", meta {to, fp, sentAt}). It is
 * append-only and survives a DRAFT revert, which nulls `Invoice.sentAt`; no migration. The write is best-effort AFTER
 * the transport reported delivered: a failed audit write is logged and never fails the send (the email went).
 *
 * FINGERPRINT: a versioned hash of exactly what renders on the customer's PDF / email. `v1:<sha256>`; only the same
 * version is compared, so a later field change cannot flip every invoice to "changed" - a missing or different
 * version reads as `sentBeforeTracking` (emailed, changes cannot be checked). The DRAFT / FINAL stage is part of it (a
 * final after a proforma is a different document). Internal-only fields (internal notes, override reasons, restriction
 * stamps, cost/margin, updatedAt) are NEVER part of it.
 * Also deliberately NOT part of it (SA-857): status badges and the OVERDUE label and "paid on" (they derive from dates and
 * payments the fingerprint already holds; hashing the status would flip every invoice to "changed" the day it goes
 * overdue), and tenant-wide presentation (hideOriginalPrice, branding: one settings change would flip every invoice).
 * The send is BRACKETED: deliverEmail takes fingerprint A before it reads the invoice or renders the PDF and B after the
 * payload is built, and records A only when A === B (a write inside the window records null = `sentBeforeTracking`).
 *
 * SECOND SOURCE (W-3600): a reminder and a hand-over's other invoices leave no such row, only an EmailDelivery row
 * (`DELIVERED`). It proves the email, not what was in it, so it reads `sentBeforeTracking`; a tracked row always wins.
 *
 * WHOSE (W-3620): after a customer change only the emails sent while the invoice was its present customer's count, so
 * the first customer's do again after Undo. The one rule is the SQL in `countedEmails`; a page and one invoice both ask it, and
 * it also says which email is shown (W-3650): emailed to A, moved to B, emailed to B and moved back to A, it names A's.
 * W-3664: a row names the customer it was mailed for, so a move while the email was going out does not make it B's.
 *
 * A `sentAt` with neither row is two different things: before `TRACKING_SINCE` it is an old send we cannot check
 * (`sentBeforeTracking`); on/after it, it was only MARKED sent (`markedSentNotEmailed`: Mark as Sent, a counter sale, a
 * pickup hand-over, a deposit invoice).
 */

export const FINGERPRINT_VERSION = "v1";
/** Per-invoice email throttle: at most this many emails in the window (a double-tap or a loop cannot spam a customer). */
export const SEND_THROTTLE_MAX = 5;
export const SEND_THROTTLE_WINDOW_MS = 15 * 60_000;
/**
 * When email tracking started: the release of #2088. MUST be on/after the deploy of this change (bump it if the release
 * slips): a real email sent between this instant and the deploy would read as "marked sent, not emailed". SA-852: the
 * day after the planned deploy window, 00:00Z; the safe direction is LATER (a mark-only send in the gap then reads
 * `sentBeforeTracking`). Re-check at merge.
 */
export const TRACKING_SINCE = new Date("2026-10-24T00:00:00.000Z");

const logger = new Logger("invoice-send-state");

export type InvoiceSendStateName =
  "never" | "unchanged" | "changedSinceSent" | "sentBeforeTracking" | "markedSentNotEmailed";
export interface InvoiceSendState {
  state: InvoiceSendStateName;
  lastSentAt: string | null;
  lastSentTo: string | null;
}

type Num = number | string | { toString(): string } | null | undefined;
const money = (v: Num): number | null => (v == null ? null : roundMoney(Number(v.toString())));
const rate4 = (v: Num): number | null => (v == null ? null : round4(Number(v.toString())));
const qty3 = rate4; // a quantity has at most 3 decimals; round4 is a superset and the shared rounding helper
const text = (v: string | null | undefined): string | null => {
  const t = (v ?? "").trim();
  return t === "" ? null : t;
};
const day = (v: Date | string | null | undefined): string | null =>
  v == null ? null : new Date(v).toISOString().slice(0, 10);

/** The invoice as the fingerprint reads it: everything is optional so any caller's include shape works. */
export interface FingerprintSource {
  invoiceNumber?: string | null;
  issueDate?: Date | string | null;
  dueDate?: Date | string | null;
  paymentTermsLabel?: string | null;
  /** "draft" | "final": the PDF / email stage this fingerprint is for (a final after a proforma is a new document). */
  variant?: string | null;
  /** W-1485: the invoice's frozen line-grouping mode (null = none); hashed only when set. */
  lineGrouping?: string | null;
  notes?: string | null;
  terms?: string | null;
  subtotal?: Num;
  taxAmount?: Num;
  discount?: Num;
  shippingFee?: Num;
  total?: Num;
  depositPercent?: Num;
  depositDueDate?: Date | string | null;
  shippingCarrier?: string | null;
  shippingTrackingNumber?: string | null;
  /** W-3703: the addresses stored on the invoice (Json; null = the customer's own). */
  billTo?: unknown;
  shipTo?: unknown;
  customer?: {
    businessName?: string | null;
    contactName?: string | null;
    phone?: string | null;
    addresses?: ReadonlyArray<{
      line1?: string | null;
      line2?: string | null;
      city?: string | null;
      state?: string | null;
      zip?: string | null;
    }> | null;
  } | null;
  items?: ReadonlyArray<{
    id?: string;
    description?: string | null;
    notes?: string | null;
    qty?: Num;
    boxes?: Num;
    pieces?: Num;
    unitsPerBox?: Num;
    unitLabel?: string | null;
    unitPrice?: Num;
    discount?: Num;
    originalPrice?: Num;
    msrp?: Num;
    priceType?: string | null;
    promoFreeUnits?: Num;
    taxRate?: Num;
    subtotal?: Num;
    categoryTaxAmount?: Num;
    trackedCategory?: { name?: string | null } | null;
    /** W-1485: the category heading frozen on the line at creation; hashed only on a grouped invoice. */
    productCategoryLabel?: string | null;
    /** The printed item code (barcode / SKU), read live from the product like the PDF does. */
    product?: { unitSku?: string | null; barcode?: string | null; sku?: string | null } | null;
    components?: ReadonlyArray<{
      name?: string | null;
      qty?: Num;
      position?: number;
    }> | null;
  }> | null;
  /** The PDF's payment listing (every non-VOID row); the confirmed ones also feed Amount Paid / Balance Due. */
  payments?: ReadonlyArray<{
    amount?: Num;
    method?: string | null;
    status?: string | null;
    paidAt?: Date | string | null;
    reference?: string | null;
  }> | null;
}

/** The canonical, customer-visible content. Field order is fixed here, so the JSON (and the hash) is stable. */
export function fingerprintContent(src: FingerprintSource): unknown {
  // W-1485 / SA-1308: a grouped invoice also hashes its mode and each line's frozen label; an ungrouped (null) one
  // adds nothing, so its JSON (and hash) is byte-for-byte what it was before the columns existed.
  const grouped = !!src.lineGrouping;
  const parts = (a: ReturnType<typeof invoiceAddresses>["billTo"]) =>
    a ? [text(a.line1), text(a.line2), text(a.city), text(a.state), text(a.zip)] : null;
  const { billTo, shipTo } = invoiceAddresses(src);
  const listed = src.payments ?? [];
  const paid = splitConfirmed(listed.filter((p) => p.status === CONFIRMED_PAYMENT.status) as never);
  const content = {
    n: text(src.invoiceNumber),
    issued: day(src.issueDate),
    due: day(src.dueDate),
    terms: text(src.paymentTermsLabel),
    variant: text(src.variant),
    notes: text(src.notes),
    conditions: text(src.terms),
    subtotal: money(src.subtotal),
    tax: money(src.taxAmount),
    discount: money(src.discount),
    fee: money(src.shippingFee),
    total: money(src.total),
    deposit: [rate4(src.depositPercent), day(src.depositDueDate)],
    ship: [text(src.shippingCarrier), text(src.shippingTrackingNumber)],
    billTo: [
      text(src.customer?.businessName),
      text(src.customer?.contactName),
      text(src.customer?.phone),
      parts(billTo),
    ],
    ...(shipTo ? { shipTo: parts(shipTo) } : {}), // W-3703: an invoice without one keeps the hash it was sent with
    paid: [money(paid.cash), money(paid.creditApplied), money(paid.advanceApplied)],
    // the PDF's Payment History lists every non-VOID row, a DRAFT one as "pending confirmation"
    payments: listed.map((p) => [
      text(p.method),
      text(p.status),
      money(p.amount),
      day(p.paidAt),
      text(p.reference),
    ]),
    items: (src.items ?? []).map((it) => [
      text(it.description),
      text(it.notes),
      qty3(it.qty),
      it.boxes == null ? null : Number(it.boxes.toString()),
      it.pieces == null ? null : Number(it.pieces.toString()),
      it.unitsPerBox == null ? null : Number(it.unitsPerBox.toString()),
      text(it.unitLabel),
      money(it.unitPrice),
      money(it.discount),
      money(it.originalPrice),
      money(it.msrp),
      text(it.priceType),
      it.promoFreeUnits == null ? null : Number(it.promoFreeUnits.toString()),
      rate4(it.taxRate),
      money(it.subtotal),
      money(it.categoryTaxAmount),
      text(it.trackedCategory?.name),
      text(invoiceItemCode(it.product)),
      (it.components ?? [])
        .slice()
        .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
        .map((c) => [text(c.name), qty3(c.qty)]),
      ...(grouped ? [text(it.productCategoryLabel)] : []),
    ]),
  };
  return grouped ? { ...content, grouping: text(src.lineGrouping) } : content;
}

/** `v1:<sha256 hex>` of the customer-visible content. */
export function invoiceFingerprint(src: FingerprintSource): string {
  const hash = createHash("sha256")
    .update(JSON.stringify(fingerprintContent(src)))
    .digest("hex");
  return `${FINGERPRINT_VERSION}:${hash}`;
}

/**
 * ONE item order and ONE payment order for every read that is hashed (SA-874): the live fingerprint
 * (`FINGERPRINT_INCLUDE`) and the send snapshot (`SEND_SNAPSHOT_INCLUDE`) both use these, so the same rows hash alike
 * across the rolled-back dry run and the commit. Items are never re-created by the dry run, so `[createdAt, id]`
 * is stable. A credit applied at commit is a NEW row with a new random id and `paidAt`, so payments order by their
 * HASHED content first (`paidAt, method, status, amount, reference`) and the id only breaks a tie between rows that are
 * identical in every hashed field (interchangeable in the hash).
 */
export const FINGERPRINT_ITEM_ORDER = [{ createdAt: "asc" as const }, { id: "asc" as const }];
export const FINGERPRINT_PAYMENT_ORDER = [
  { paidAt: "asc" as const },
  { method: "asc" as const },
  { status: "asc" as const },
  { amount: "asc" as const },
  { reference: "asc" as const },
  { id: "asc" as const },
];

/** The invoice include that carries every field `invoiceFingerprint` reads. */
export const FINGERPRINT_INCLUDE = {
  customer: {
    select: {
      businessName: true,
      contactName: true,
      phone: true,
      addresses: { orderBy: BILL_TO_ADDRESS_ORDER, take: 1 },
    },
  },
  items: {
    orderBy: FINGERPRINT_ITEM_ORDER,
    include: {
      trackedCategory: { select: { name: true } },
      product: { select: { unitSku: true, barcode: true, sku: true } },
      components: { orderBy: { position: "asc" as const } },
    },
  },
  // the PDF's Payment History: every non-VOID row (the confirmed ones also feed Amount Paid / Balance Due)
  payments: {
    where: { status: { not: "VOID" as const } },
    orderBy: FINGERPRINT_PAYMENT_ORDER,
  },
  order: { select: { status: true, fulfillPath: true, shippedAt: true } },
} as const;

/**
 * Reads the invoice with `FINGERPRINT_INCLUDE` and fingerprints it for `variant` (the stage the PDF / email is for;
 * undefined = the stage a plain send would use, resolved exactly like the PDF does). Null when the invoice does not exist.
 */
export async function invoiceFingerprintOf(
  prisma: PrismaLike,
  featureConfig: any,
  invoiceId: string,
  variant?: string,
): Promise<string | null> {
  const db = prisma.forTenant();
  const inv = await db.invoice.findUnique({
    where: { id: invoiceId },
    include: FINGERPRINT_INCLUDE,
  });
  if (!inv) return null;
  const stage =
    variant ??
    (await resolveInvoiceVariant(featureConfig, prisma.getTenantId(), inv, inv.order, db));
  return invoiceFingerprint({ ...inv, variant: stage });
}

type EmailRow = { createdAt: Date; meta: unknown };
const metaOf = (row: EmailRow): { to: string | null; fp: string | null } => {
  const m = (row.meta ?? {}) as { to?: unknown; fp?: unknown };
  return {
    to: typeof m.to === "string" ? m.to : null,
    fp: typeof m.fp === "string" ? m.fp : null,
  };
};

/** The delivery rows that carried the invoice to its customer: never the staff copy, a CC or a failed send. */
const DELIVERED = {
  entityType: "Invoice",
  status: EmailDeliveryStatus.SENT,
  kind: { in: ["INVOICE_SENT", "INVOICE_REMINDER"] satisfies EmailKind[] },
};

/** W-3651: of those, the ones with no `invoice.emailed` row: a reminder, and a hand-over's other invoices (no `refToken`). */
export const DELIVERED_WITHOUT_ROW = {
  ...DELIVERED,
  OR: [{ kind: "INVOICE_REMINDER" satisfies EmailKind }, { refToken: null }],
};

/** W-3600, the one rule: an email row (History or delivery), or a sent date from before emails were recorded (nobody can say, so it keeps "Sent"). */
export const wasEmailed = (hasEmailRow: boolean, sentAt: Date | null): boolean =>
  hasEmailRow || (sentAt != null && sentAt < TRACKING_SINCE);

type RawDb = { $queryRaw: (sql: Prisma.Sql) => Promise<unknown> };
/** `emailId`: the email that counts, an `invoice.emailed` row (`tracked`) before a delivery row, then the newest. */
type Emails = { sentAt: Date | null; hasRow: boolean; tracked: boolean | null; emailId: string };

/** Was invoice `i` its present customer's at `at`? Whose it was then = who the next move row after it took it from. */
const theirs = (tenantId: string, at: Prisma.Sql) => Prisma.sql`i."customerId" = COALESCE((
      SELECT m.meta #>> '{before,customerId}' FROM "AuditLog" m
      WHERE m."tenantId" = ${tenantId} AND m."entityType" = 'invoice' AND m."entityId" = i.id
        AND m.action = ${CUSTOMER_MOVE_ACTION} AND m."createdAt" >= ${at}
      ORDER BY m."createdAt" LIMIT 1), i."customerId")`;

/**
 * The emails of invoice `i` that count for its present customer. A row that names another customer (W-3664) counts only
 * when no move took the invoice from them: then the two customers were merged. `skip`: a correction row (`note`), a
 * reminder, or the delivery behind a tracked row; shown, but never a reason not to email.
 */
const countedEmails = (tenantId: string) => Prisma.sql`
        SELECT e.* FROM (
          SELECT a.id, a."createdAt", true AS tracked, a.meta->>'customerId' AS "mailedFor", a.meta->>'to' AS "to",
            a.meta->>'fp' AS fp, a.meta->>'note' IS NOT NULL AS skip FROM "AuditLog" a
          WHERE a."tenantId" = ${tenantId} AND a."entityType" = 'invoice' AND a."entityId" = i.id
            AND a.action = ${AUDIT_ACTIONS.INVOICE_EMAILED}
          UNION ALL
          SELECT d.id, d."createdAt", false, NULL::text, d."toAddress",
            NULL::text, d.kind = 'INVOICE_REMINDER' OR d."refToken" IS NOT NULL FROM "EmailDelivery" d
          WHERE d."tenantId" = ${tenantId} AND d."entityType" = ${DELIVERED.entityType} AND d."entityId" = i.id
            AND d.status::text = ${DELIVERED.status} AND d.kind = ANY(${DELIVERED.kind.in}::text[])
        ) e WHERE e."mailedFor" = i."customerId" OR (${theirs(tenantId, Prisma.sql`e."createdAt"`)}
          AND NOT EXISTS (SELECT 1 FROM "AuditLog" f WHERE f."tenantId" = ${tenantId} AND f."entityType" = 'invoice'
            AND f."entityId" = i.id AND f.action = ${CUSTOMER_MOVE_ACTION}
            AND f.meta #>> '{before,customerId}' = e."mailedFor"))`;

/** One email that counts, beside its invoice as it stands (one read, so the two always belong together). */
export interface CountedEmail {
  status: InvoiceStatus;
  updatedAt: Date;
  orderId: string | null;
  customerId: string;
  createdAt: Date;
  tracked: boolean;
  to: string | null;
  fp: string | null;
  skip: boolean;
}

/** W-3664: every email that counts for one invoice, newest first. Never best-effort: an unread history must not mail. */
export async function countedEmailsOf(
  db: RawDb,
  tenantId: string,
  id: string,
): Promise<CountedEmail[]> {
  return (await db.$queryRaw(Prisma.sql`
    SELECT i.status::text AS status, i."updatedAt", i."orderId", i."customerId",
      t."createdAt", t.tracked, t."to", t.fp, t.skip
    FROM "Invoice" i JOIN LATERAL (${countedEmails(tenantId)}) t ON true
    WHERE i."tenantId" = ${tenantId} AND i.id = ${id} ORDER BY t."createdAt" DESC`)) as CountedEmail[];
}

/** W-3650: the email that counts, for a whole page in one read. A failed read leaves the ids out. */
async function emailsOf(
  db: RawDb,
  tenantId: string | null | undefined,
  ids: string[],
): Promise<Map<string, Emails>> {
  if (!tenantId || !ids.length) return new Map();
  try {
    const rows = (await db.$queryRaw(Prisma.sql`
      SELECT i.id, CASE WHEN ${theirs(tenantId, Prisma.sql`i."sentAt"`)} THEN i."sentAt" END AS "sentAt",
        t.id IS NOT NULL AS "hasRow", t.tracked, t.id AS "emailId"
      FROM "Invoice" i LEFT JOIN LATERAL (
        SELECT x.id, x.tracked FROM (${countedEmails(tenantId)}) x
        ORDER BY x.tracked DESC, x."createdAt" DESC LIMIT 1
      ) t ON true
      WHERE i."tenantId" = ${tenantId} AND i.id = ANY(${ids}::text[])`)) as Array<
      { id: string } & Emails
    >;
    return new Map(rows.map((r) => [r.id, r]));
  } catch (err) {
    logger.warn(`emailed read skipped: ${(err as Error)?.message ?? err}`);
    return new Map();
  }
}

/** The same fact for one page of invoices, in one read. An id left out by a failed read reads "Issued". */
export async function emailedByInvoice(
  db: RawDb,
  tenantId: string | null | undefined,
  ids: string[],
): Promise<Map<string, boolean>> {
  const emails = await emailsOf(db, tenantId, ids);
  return new Map([...emails].map(([id, e]) => [id, wasEmailed(e.hasRow, e.sentAt)]));
}

/**
 * The pure decision. `last` = the newest tracked email row (or null); `current` = the invoice's fingerprint now;
 * `legacySentAt` = `Invoice.sentAt` (an invoice emailed before tracking has it but no row); `theirs` = the same, null when
 * another customer had the invoice then.
 */
export function decideSendState(
  last: EmailRow | null,
  current: string | null,
  legacySentAt: Date | null,
  theirs: Date | null = legacySentAt,
): InvoiceSendState {
  if (last) {
    const { to, fp } = metaOf(last);
    const sameVersion = fp != null && current != null && fp.startsWith(`${FINGERPRINT_VERSION}:`);
    return {
      state: !sameVersion
        ? "sentBeforeTracking"
        : fp === current
          ? "unchanged"
          : "changedSinceSent",
      lastSentAt: last.createdAt.toISOString(),
      lastSentTo: to,
    };
  }
  if (legacySentAt) {
    // No row: before tracking began this may well have been an email (changes cannot be checked); on/after it every
    // real email has a row, so this send was only MARKED (Mark as Sent, deposit, a counter sale or hand-over with no email).
    return {
      state: wasEmailed(false, theirs) ? "sentBeforeTracking" : "markedSentNotEmailed",
      lastSentAt: legacySentAt.toISOString(),
      lastSentTo: null,
    };
  }
  return { state: "never", lastSentAt: null, lastSentTo: null };
}

/** The tracked email row that counts for an invoice (tenant-scoped); with no `emails` read, the newest. */
async function lastEmailRow(
  db: any,
  tenantId: string | null | undefined,
  invoiceId: string,
  emails?: Emails,
) {
  if (emails && !emails.tracked) return null;
  return db.auditLog.findFirst({
    where: {
      ...(tenantId ? { tenantId } : {}),
      ...(emails ? { id: emails.emailId } : {}),
      entityType: "invoice",
      entityId: invoiceId,
      action: AUDIT_ACTIONS.INVOICE_EMAILED,
    },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true, meta: true },
  }) as Promise<EmailRow | null>;
}

/** The delivery that counts for an invoice with no tracked row. A failed read is logged and the page opens. */
async function lastDelivery(
  prisma: PrismaLike,
  entityId: string,
  emails?: Emails,
): Promise<EmailRow | null> {
  if (emails && !emails.hasRow) return null;
  try {
    const row = await prisma.forTenant().emailDelivery.findFirst({
      where: {
        ...DELIVERED,
        ...(emails ? { id: emails.emailId } : {}),
        tenantId: prisma.getTenantId() ?? undefined,
        entityId,
      },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true, toAddress: true },
    });
    return row && { createdAt: row.createdAt, meta: { to: row.toAddress } };
  } catch (err) {
    logger.warn(`invoice ${entityId}: delivery read skipped: ${(err as Error)?.message ?? err}`);
    return null;
  }
}

/** What the detail read returns as `sendState`. */
export async function readSendState(
  prisma: PrismaLike,
  featureConfig: any,
  inv: { id: string; sentAt: Date | null },
): Promise<InvoiceSendState> {
  const [db, tenantId] = [prisma.forTenant(), prisma.getTenantId()];
  const emails = (await emailsOf(db, tenantId, [inv.id])).get(inv.id);
  const last = await lastEmailRow(db, tenantId, inv.id, emails);
  const current = last ? await invoiceFingerprintOf(prisma, featureConfig, inv.id) : null;
  const email = last ?? (await lastDelivery(prisma, inv.id, emails));
  return decideSendState(email, current, inv.sentAt, emails ? emails.sentAt : inv.sentAt);
}

/**
 * B1372 (SA-1177 K2, owner box Q2 "Warn, re-send at hand-over"): the numbers of the invoices in THIS email that were emailed
 * before and whose CONTENT differs now. The email then says so: an edit turned a sent invoice back into a draft, and the
 * hand-over or delivery issue is the updated copy. `ids` = the invoice being sent, then a completion email's others.
 * N1 (SA-1177 A2 K2): the stage is not content. The shared fingerprint hashes `variant` (#2088's detail read keeps that), so
 * a recorded `fp` is compared with this invoice's fingerprint at BOTH stages: a draft emailed and then sent final with the
 * same lines matches its "draft" copy and is unchanged. Only a tracked `v1:` record is compared (an older or untracked send
 * cannot be checked). Best-effort: a failed read never stops the email, it only leaves the line out.
 */
export async function changedSinceSentNumbers(
  prisma: PrismaLike,
  ids: string[],
): Promise<string[]> {
  return (await changedSinceEmailed(prisma, ids)).flatMap((c) => c.invoiceNumber || []);
}

type PaymentRow = {
  id: string;
  createdAt: Date;
  status: string;
  paidAt: Date;
  method: string;
  amount: Num;
  reference: string | null;
};

/**
 * The payments with the status they had at `at`: one confirmed since was pending on the copy, one opened again was not on
 * it. A payment that was PAID then keeps its status of now, so taking it back still counts as a change.
 */
async function paymentsAsShown(
  db: any,
  tenantId: string | null | undefined,
  now: PaymentRow[],
  at: Date,
): Promise<PaymentRow[]> {
  const edits: Array<{ entityId: string; meta: any }> = await db.auditLog.findMany({
    where: {
      tenantId: tenantId ?? undefined,
      entityType: "payment",
      entityId: { in: now.map((p) => p.id) },
      action: { in: ["payment.edited", "payment.voided"] },
      createdAt: { gt: at },
    },
    orderBy: { createdAt: "asc" },
    select: { entityId: true, meta: true },
  });
  const was = (p: PaymentRow): string | undefined =>
    edits.find((e) => e.entityId === p.id && e.meta?.before?.status)?.meta.before.status;
  const shown = now.flatMap((p) => {
    const status = was(p) ?? p.status;
    return status === "VOID" ? [] : [status === "PAID" ? p : { ...p, status }];
  });
  if (shown.every((p) => now.includes(p))) return shown;
  // A changed status moves a row, so they are put in FINGERPRINT_PAYMENT_ORDER again (enums as declared, null last).
  const rank = (p: PaymentRow) => [
    +p.paidAt,
    Object.keys(PaymentMethod).indexOf(p.method),
    Object.keys(PaymentStatus).indexOf(p.status),
    Number(p.amount),
  ];
  const ref = (p: PaymentRow) => p.reference ?? "\uffff";
  return shown.sort((a, b) => {
    const [x, y] = [rank(a), rank(b)];
    const i = x.findIndex((v, k) => v !== y[k]);
    return i < 0 ? ref(a).localeCompare(ref(b)) : x[i] - y[i];
  });
}

/**
 * The same answer with each invoice's id and the date of the email that counts (W-3704: the order page says it).
 * `paymentsOnly` (asked only where it matters): the copy is found again by leaving out the newest payments, never one from
 * before the email. The send writes the email's row before the credits it applies, so the email's time alone is no cut.
 */
export async function changedSinceEmailed(
  prisma: PrismaLike,
  ids: string[],
): Promise<
  Array<{
    id: string;
    invoiceNumber: string | null;
    emailedAt: Date;
    paymentsOnly: () => Promise<boolean>;
  }>
> {
  const db = prisma.forTenant();
  const tenantId = prisma.getTenantId();
  const changed: Awaited<ReturnType<typeof changedSinceEmailed>> = [];
  try {
    const emails = await emailsOf(db, tenantId, ids);
    for (const id of ids) {
      const last = await lastEmailRow(db, tenantId, id, emails.get(id));
      const sent = last ? metaOf(last).fp : null;
      if (!last || !sent?.startsWith(`${FINGERPRINT_VERSION}:`)) continue;
      const inv = await db.invoice.findUnique({ where: { id }, include: FINGERPRINT_INCLUDE });
      if (!inv) continue;
      const same = (payments: PaymentRow[]) =>
        ["draft", "final"].some(
          (variant) => invoiceFingerprint({ ...inv, payments, variant }) === sent,
        );
      if (same(inv.payments)) continue;
      changed.push({
        id,
        invoiceNumber: inv.invoiceNumber,
        emailedAt: last.createdAt,
        paymentsOnly: async () => {
          let shown = await paymentsAsShown(db, tenantId, inv.payments, last.createdAt);
          const newest = shown
            .filter((p) => p.createdAt > last.createdAt)
            .sort((a, b) => +b.createdAt - +a.createdAt);
          while (!same(shown)) {
            const out = newest.shift();
            if (!out) return false;
            shown = shown.filter((p) => p !== out);
          }
          return true;
        },
      });
    }
  } catch (err) {
    logger.warn(
      `invoice ${ids[0]}: the changed-since-sent check failed, the line is left out: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  return changed;
}

/** `sendEmail`'s arguments: (invoice id, address override, PDF variant, the sender's user id for the record). */
export type SendEmailArgs = [
  id: string,
  overrideEmail?: string,
  variant?: "draft" | "final",
  actorId?: string | null,
  opts?: SendEmailOpts,
];

/** I-120 (SA-861 rule 8): a COUNTER_COMPLETE send (the completion email): its wording, and the order's other invoices. */
export interface SendEmailOpts {
  kind?: "COUNTER_COMPLETE";
  /** The completed order (its number is the subject's). */
  orderId?: string;
  /** The order's OTHER invoices, attached beside this one. */
  withInvoiceIds?: string[];
  /**
   * W-1443 (R-239 M1/M4): the person who pressed Send, for the private copy. Set ONLY by the send-email route (null in a
   * support session). Absent = no copy: automatic sends, the pickup completion email and every other caller.
   */
  copyActorId?: string | null;
  /**
   * IF-8b (PR 27): present ONLY on the send-email route (staff pressed Send): the business CC list goes on the email, minus
   * the addresses staff removed in the send dialog for this one send. Absent = an automatic send: the list rides only when
   * `invoice.ccAutomaticSends` is on.
   */
  staffCc?: { remove?: string[] };
  /** C-2: who pressed Send, for the credit gate's denial (staff see the figures). Absent = generic (automatic sends). */
  principal?: ChannelPrincipal | null;
  /** W-3455: the invoice's `updatedAt` as the sender saw it; behind the locked row's it is 409 INVOICE_STALE and no email. */
  expectedUpdatedAt?: string;
  /** W-3664: `sendState.lastSentAt` as the sender's screen showed it (null = none). Absent = a door that does not show it. */
  shownLastSentAt?: string | null;
}

export type PrismaLike = { forTenant(): any; getTenantId(): string | null | undefined };

/** Best-effort audit write AFTER the email was delivered: a failed write is logged, never thrown. */
export async function recordInvoiceEmailed(
  prisma: PrismaLike,
  p: {
    id: string;
    actorId: string | null;
    to: string;
    fingerprint: string | null;
    /** W-3664: the customer the recipient was read from; the invoice may be someone else's by the time this is written. */
    customerId?: string;
    variant?: string | null;
    /** I-120: the completion email's kind (COUNTER_COMPLETE); absent for a plain send. */
    kind?: string | null;
    /** A breadcrumb for a CORRECTION record (SA-860): why this row exists beside the one before it. */
    note?: string;
    /** W-1476: the account rows this email's body printed (from the send's one read), as dispute evidence. `[]` = none printed; absent = not recorded. Nothing reads it. */
    bodyAccountRows?: unknown[];
  },
): Promise<void> {
  const tenantId = prisma.getTenantId();
  try {
    await prisma.forTenant().auditLog.create({
      data: {
        ...(tenantId ? { tenantId } : {}),
        userId: p.actorId,
        // a support session's send reads as support, never as the staff member it acts for
        ...(currentImpersonatedBy() ? { impersonatedBy: currentImpersonatedBy() } : {}),
        action: AUDIT_ACTIONS.INVOICE_EMAILED,
        entityType: "invoice",
        entityId: p.id,
        meta: {
          to: p.to,
          fp: p.fingerprint,
          sentAt: new Date().toISOString(),
          ...(p.customerId ? { customerId: p.customerId } : {}),
          ...(p.variant ? { variant: p.variant } : {}),
          ...(p.kind ? { kind: p.kind } : {}),
          ...(p.note ? { note: p.note } : {}),
          ...(p.bodyAccountRows ? { bodyAccountRows: p.bodyAccountRows } : {}),
        },
      },
    });
  } catch (err) {
    logger.error(
      `invoice ${p.id}: the email went out but its send record could not be written: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

/**
 * SA-860: verify after the SENT commit. The money truth is the real tx; if the live invoice no longer hashes to what was
 * emailed (a concurrent credit or edit between the dry run and the commit), append ONE correction record with fp null
 * (the newest row decides: "emailed, changes can't be checked"). Never refuses and never rolls back: the email has gone.
 * Best-effort: the email went and the money committed, so a failed re-read is logged, never thrown (it must not turn
 * the send into a 500 or skip the emit and the notification after it).
 */
export async function recheckEmailedFingerprint(
  prisma: PrismaLike,
  featureConfig: any,
  p: {
    id: string;
    actorId: string | null;
    to: string;
    stage: string;
    fingerprint: string | null;
    customerId?: string;
    variant?: string | null;
    kind?: string | null;
  },
  bodyAccountRows?: unknown[], // W-1476: the rows the email body printed; the correction row carries them too
): Promise<void> {
  try {
    const live = await invoiceFingerprintOf(prisma, featureConfig, p.id, p.stage);
    if (live !== p.fingerprint) {
      await recordInvoiceEmailed(prisma, {
        id: p.id,
        actorId: p.actorId,
        to: p.to,
        fingerprint: null,
        customerId: p.customerId,
        variant: p.variant,
        kind: p.kind, // I-120: a completion email's correction keeps its kind
        note: "the copy emailed may not match the credits applied",
        bodyAccountRows,
      });
    }
  } catch (err) {
    logger.warn(
      `invoice ${p.id}: the post-send fingerprint check failed (${err instanceof Error ? err.message : String(err)})`,
    );
  }
}

// ── per-invoice throttle ─────────────────────────────────────────────────────

export function throttled(what = "invoice"): HttpException {
  return new HttpException(
    {
      code: API_ERROR_CODES.EMAIL_SEND_THROTTLED,
      message: `This ${what} was just emailed several times. Wait a few minutes before emailing it again.`,
    },
    HttpStatus.TOO_MANY_REQUESTS,
  );
}

/**
 * Refuses (429) when this invoice already went out `SEND_THROTTLE_MAX` times in the window (counted from the audit
 * rows, so it holds across replicas). Two sends at once: the `invoice-send` lock (invoice-send-once.ts).
 */
export async function assertSendSlot(
  db: any,
  tenantId: string | null | undefined,
  invoiceId: string,
  now: Date = new Date(),
): Promise<void> {
  const recent = await db.auditLog.count({
    where: {
      ...(tenantId ? { tenantId } : {}),
      entityType: "invoice",
      entityId: invoiceId,
      action: AUDIT_ACTIONS.INVOICE_EMAILED,
      createdAt: { gte: new Date(now.getTime() - SEND_THROTTLE_WINDOW_MS) },
    },
  });
  if (recent >= SEND_THROTTLE_MAX) throw throttled();
}

/** The same cap for a document whose emails are counted by their delivery rows (estimate, credit memo). */
export async function assertUnderSendCap(
  prisma: Pick<PrismaService, "emailDelivery">,
  of: { tenantId: string; kind: EmailKind; entityType: string; entityId: string },
  what: string,
  now: Date,
): Promise<void> {
  const createdAt = { gte: new Date(now.getTime() - SEND_THROTTLE_WINDOW_MS) };
  const recent = await prisma.emailDelivery.count({ where: { ...of, createdAt } });
  if (recent >= SEND_THROTTLE_MAX) throw throttled(what);
}

// ── the pre-delivery lock (ONE predicate for the guard and the read) ─────────────────────────────

/**
 * Is the Send action locked because this order-linked DRAFT mirrors an order that has not been delivered yet (the
 * "pending mirror")? `assertOrderInvoiceUnlocked` (refusal) and the detail read (`sendLocked`) both call this, so
 * what the screen explains is exactly what the server refuses.
 */
export async function sendLockedByOrder(
  deps: { featureConfig: any; tenantId: string | null | undefined },
  inv: { orderId: string | null; status: InvoiceStatus; deliveryBatchId: string | null },
  order: { status?: unknown; fulfillPath?: unknown } | null | undefined,
): Promise<boolean> {
  if (!inv.orderId || inv.status !== InvoiceStatus.DRAFT || inv.deliveryBatchId != null)
    return false;
  if (!order) return false;
  return Boolean(
    await resolvePendingMirror(deps.featureConfig, deps.tenantId, inv as never, order as never),
  );
}

/** The two fields the detail read adds: the tracked send state and the pre-delivery lock. */
export async function sendFieldsFor(
  prisma: PrismaLike,
  featureConfig: any,
  inv: {
    id: string;
    sentAt: Date | null;
    orderId: string | null;
    status: InvoiceStatus;
    deliveryBatchId: string | null;
  },
  order: { status?: unknown; fulfillPath?: unknown } | null | undefined,
): Promise<{ sendState: InvoiceSendState; sendLocked: { reason: "SENDS_AFTER_DELIVERY" } | null }> {
  const tenantId = prisma.getTenantId();
  const locked =
    (await sendLockedByOrder({ featureConfig, tenantId }, inv, order)) &&
    !(await issuedBefore(prisma.forTenant(), inv.id));
  return {
    sendState: await readSendState(prisma, featureConfig, inv),
    sendLocked: locked ? { reason: "SENDS_AFTER_DELIVERY" } : null,
  };
}

/**
 * W-2537 PR-B1: the keys a pending mirror takes. An allow list, so a new PATCH field keeps the lock until it is added
 * here. The issue date is NOT one: the regulated SALE row is written at creation, so moving it would split the invoice
 * from that row, across a filed month.
 */
const HEADER_ONLY_KEYS: ReadonlySet<string> = new Set([
  "notes",
  "terms",
  "referenceNumber",
  "subject",
  "dueDate",
  "paymentTermsLabel",
  "expectedUpdatedAt", // the stale-save tokens, never columns
  "expectedOrderRevisionNumber",
  "paidCut", // W-3353: details move no money, so there is no payment to change
]);

/** Header-only when every PRESENT key is allowed (L-435: undefined is absent; a null or `[]` is present). */
export function isHeaderOnlyEdit(dto: object): boolean {
  return Object.entries(dto).every(([k, v]) => v === undefined || HEADER_ONLY_KEYS.has(k));
}

/** W-2592: the header-only part of a save whose lines are all as stored. */
export function headerOnlyPart<T extends object>(dto: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(dto).filter(([k]) => HEADER_ONLY_KEYS.has(k)),
  ) as Partial<T>;
}

/**
 * The refusal behind `sendLocked`: an order-linked DRAFT that mirrors an un-delivered order cannot be sent, and takes
 * only a header-only edit (400 otherwise). `sending`: this is a send, which `issuedBefore` lets through. `allowPreDelivery` is the narrow WP-D1 escape hatch for the deposit-collect-at-order issuance only.
 */
export async function assertOrderInvoiceUnlockedFor(
  prisma: PrismaLike,
  featureConfig: any,
  inv: {
    id: string;
    orderId: string | null;
    status: InvoiceStatus;
    deliveryBatchId: string | null;
  },
  opts?: { allowPreDelivery?: boolean; headerOnly?: boolean; sending?: boolean },
): Promise<void> {
  if (!inv.orderId || inv.status !== InvoiceStatus.DRAFT || inv.deliveryBatchId != null) return;
  if (opts?.allowPreDelivery) return;
  // W-2537 PR-B1: a header-only save (`isHeaderOnlyEdit`) never touches the order's lines or stock, so a
  // pending mirror takes it. Only update() passes this; send() and every line save keep the refusal.
  if (opts?.headerOnly) return;
  const order = await prisma.forTenant().order.findFirst({
    where: { id: inv.orderId },
    select: { status: true, orderNumber: true, fulfillPath: true },
  });
  if (
    order &&
    (await sendLockedByOrder({ featureConfig, tenantId: prisma.getTenantId() }, inv, order)) &&
    !(opts?.sending && (await issuedBefore(prisma.forTenant(), inv.id)))
  ) {
    throw new BadRequestException({
      code: API_ERROR_CODES.INVOICE_SENDS_AFTER_DELIVERY,
      message: `This invoice mirrors order #${order.orderNumber ?? ""} and can't be sent or edited until the order is delivered. Edit the order instead — the invoice updates automatically.`,
    });
  }
}
