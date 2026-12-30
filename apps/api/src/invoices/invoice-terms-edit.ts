import { BadRequestException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { InvoiceStatus } from "@prisma/client";
import { writeAuditEvent } from "../audit/audit-event";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { addCalendarDays } from "../common/calendar-date";
import { tenantTimeZone } from "../common/tenant-time-zone";
import { calendarFieldStamp } from "./invoice-due-dates";
import { lockInvoiceRow } from "./invoice-send-guard";
import { mayEditIssuedInvoice } from "./issued-edit-permission";
import { termDays } from "./payment-terms";
import { statusFromPayments } from "./invoice-status";
import { sumConfirmed } from "./payment-predicates";

/** The collaborator the terms edit needs, bound by the caller (InvoicesService passes its own). */
export interface InvoiceTermsDeps {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- PrismaService and its test mock both fit
  prisma: any;
}

/**
 * WP3: narrow post-issue correction for exactly `{ dueDate?, paymentTermsLabel?,
 * referenceNumber?, subject? }` — NEVER items/discount/shipping/deposit, which
 * still require a credit note (money already sent to the customer) or a DRAFT
 * edit. Allowed on any status EXCEPT VOID/WRITTEN_OFF — unlike
 * applyPriceAdjustment, which also blocks PAID; a paid invoice's label/reference
 * can still be corrected without touching its money.
 *
 * A dueDate change can flip SENT↔OVERDUE, so recomputeStatus re-runs on every
 * call (a no-op when dueDate is unchanged) — the SAME status contract used
 * everywhere else in this file, byte-identical, never re-derived here.
 *
 * Deliberately does NOT call recomputeOrderFromInvoices: this edit never
 * changes subtotal/tax/fee (the order's total is defined off those), so there
 * is nothing for the linked order to resync — pinned by a spec.
 *
 * W-1487 item 22 (owner ruling 12-01): after issue, a request that CHANGES the payment terms label or the due date
 * needs `mayEditIssuedInvoice` (else 403 INVOICE_TERMS_ADMIN_ONLY, nothing written) and writes one `invoice.terms-changed`
 * audit row (actor, before and after) in the same transaction, after the invoice row lock. "Changes" compares with the
 * stored values, so anyone else still corrects the reference and subject. A DRAFT is unchanged. A new term with no due
 * date in the request moves the due date to issue date + the term's days (the create path's arithmetic); an explicit
 * due date wins; null empties it (W-2581). The internalNotes breadcrumb stays. W-2580: who may change the terms is who may edit the issued invoice, one rule.
 */
export type InvoiceTermsInput = {
  dueDate?: string | null;
  paymentTermsLabel?: string;
  referenceNumber?: string;
  subject?: string;
};

/** W-1487 item 22: who is changing the terms (the request's JWT). */
export type TermsActor = { sub?: string; role?: string | null; impersonatedBy?: string | null };

const asDate = (d: unknown): Date | null =>
  d == null ? null : d instanceof Date ? d : new Date(d as string);
const isoDay = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
const labelOf = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);

/** The label and due date this request leaves, and whether either differs from the stored one (W-1487 item 22). */
export function nextTerms(
  inv: { paymentTermsLabel?: unknown; dueDate?: unknown; issueDate?: unknown },
  dto: InvoiceTermsInput,
) {
  const sent =
    dto.paymentTermsLabel !== undefined
      ? labelOf(dto.paymentTermsLabel)
      : labelOf(inv.paymentTermsLabel);
  const oldDueDate = asDate(inv.dueDate);
  const issueDate = asDate(inv.issueDate);
  const days = sent !== labelOf(inv.paymentTermsLabel) ? termDays(sent) : null;
  // W-2581: null empties the due date, and its label goes with it (the two always agree: finance.prisma)
  const emptied = dto.dueDate === null && oldDueDate != null && days == null;
  const label = emptied ? null : sent;
  const dueDate = dto.dueDate
    ? calendarFieldStamp(dto.dueDate, "dueDate") // #2256
    : days != null && issueDate
      ? addCalendarDays(issueDate, days)
      : emptied
        ? null
        : oldDueDate;
  const dueChanged = isoDay(dueDate) !== isoDay(oldDueDate);
  return {
    label,
    dueDate,
    dueChanged,
    changed: dueChanged || label !== labelOf(inv.paymentTermsLabel),
  };
}

export async function updateInvoiceTerms(
  deps: InvoiceTermsDeps,
  id: string,
  dto: InvoiceTermsInput,
  actor?: TermsActor,
) {
  const tz = await tenantTimeZone(deps.prisma); // SA-495a: the tenant's due day, once per call
  const tenantId: string | null = deps.prisma.getTenantId() ?? null;
  const mayEdit = await mayEditIssuedInvoice(deps.prisma, actor as JwtPayload, tenantId); // once, before the transaction
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the tenant tx client and its test mock both fit
  return deps.prisma.tenantTransaction(async (tx: any) => {
    // The invoice row only (this edit writes no order row), as the first statement; the read under it.
    const inv = await lockInvoiceRow(tx, id, null);
    if (!inv) throw new NotFoundException("Invoice not found");
    if (inv.status === InvoiceStatus.VOID || inv.status === InvoiceStatus.WRITTEN_OFF) {
      throw new BadRequestException(`Cannot edit terms on a ${inv.status} invoice.`);
    }
    const next = nextTerms(inv, dto);
    const issued = inv.status !== InvoiceStatus.DRAFT;
    if (issued && next.changed && !mayEdit) {
      throw new ForbiddenException({
        code: API_ERROR_CODES.INVOICE_TERMS_ADMIN_ONLY,
        message:
          "You can't change the payment terms of an issued invoice. Ask an admin to change them.",
      });
    }

    const oldDueDate = asDate(inv.dueDate);
    // F03/R1: CONFIRMED (PAID) payments only — same predicate every other status computation uses.
    const totalPaid = sumConfirmed(inv.payments);
    const newStatus = statusFromPayments(
      totalPaid,
      Number(inv.total),
      next.dueDate,
      inv.status,
      tz,
      "NOT_PAID",
    );
    const auditLine = `[${new Date().toLocaleDateString()} — Terms updated: ${isoDay(oldDueDate) ?? "none"} → ${isoDay(next.dueDate) ?? "none"}]`;
    const existingInternal = inv.internalNotes ?? "";

    const updated = await tx.invoice.update({
      where: { id },
      data: {
        ...(next.dueChanged && { dueDate: next.dueDate }),
        // "" is how the Edit Terms modal CLEARS a field: store null, never an empty string. Absent (undefined) still
        // means "leave unchanged".
        ...((dto.paymentTermsLabel !== undefined || next.changed) && {
          paymentTermsLabel: next.label,
        }),
        ...(dto.referenceNumber !== undefined && {
          referenceNumber: dto.referenceNumber || null,
        }),
        ...(dto.subject !== undefined && { subject: dto.subject || null }),
        status: newStatus,
        internalNotes: existingInternal ? `${existingInternal}\n${auditLine}` : auditLine,
      },
      include: {
        customer: { select: { id: true, businessName: true } },
        items: true,
        payments: true,
      },
    });
    if (issued && next.changed) await auditTermsChanged(tx, tenantId, inv, next, actor, newStatus);
    return updated;
  });
}

/**
 * The one `invoice.terms-changed` row of a change to an issued invoice's payment terms, in the caller's transaction: this
 * edit and an invoice-led sale's (W-2580). `terms` null: they did not change, so no row. `before` is the row as it was.
 */
export async function auditTermsChanged(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the tenant tx client and its test mock both fit
  tx: any,
  tenantId: string | null,
  before: { id: string; paymentTermsLabel?: unknown; dueDate?: unknown; status: unknown },
  terms: { label: string | null; dueDate: Date | null } | null,
  actor?: TermsActor,
  status?: string,
): Promise<void> {
  if (!terms) return;
  await writeAuditEvent(tx, {
    tenantId: tenantId as string,
    action: "invoice.terms-changed",
    entity: { type: "invoice", id: before.id },
    actor: {
      userId: actor?.sub ?? null,
      impersonatedBy: actor?.impersonatedBy ?? null,
      via: "STAFF",
    },
    before: {
      paymentTermsLabel: labelOf(before.paymentTermsLabel),
      dueDate: isoDay(asDate(before.dueDate)),
      status: before.status as string,
    },
    after: {
      paymentTermsLabel: terms.label,
      dueDate: isoDay(terms.dueDate),
      ...(status && { status }),
    },
    refs: [],
  });
}
