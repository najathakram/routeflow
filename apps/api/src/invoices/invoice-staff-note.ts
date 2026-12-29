import { ConflictException, NotFoundException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { writeAuditEvent } from "../audit/audit-event";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { seesHandOverStamp } from "../orders/handover-stamp";
import type { PrismaService } from "../prisma/prisma.service";

/**
 * W-3530: `Invoice.staffNote`, the staff's private note on an invoice. `PrismaService` leaves it out of EVERY query
 * (the shape of customer-identity-fields.ts), so a customer, a driver, the portal, a PDF, an email or a copy never
 * carries it. A reader asks for it by name and is listed in `INVOICE_STAFF_NOTE_READERS` with its reason.
 * The next staff-only invoice column goes here too.
 */
export const INVOICE_STAFF_OMIT = {
  invoice: { staffNote: true },
} as const satisfies Prisma.GlobalOmitConfig;

/** Every non-spec file under `apps/api/src` that names `staffNote`, with why (`invoice-staff-note.pin.spec.ts`). */
export const INVOICE_STAFF_NOTE_READERS: ReadonlyArray<{ file: string; reason: string }> = [
  { file: "invoices/invoice-staff-note.ts", reason: "the omit, the save door and the merge carry" },
  { file: "invoices/invoice-find-one.ts", reason: "the invoice page, staff only" },
  { file: "invoices/invoice-list.ts", reason: "the invoices list, staff only" },
  { file: "common/testing/customer-leak-fixtures.ts", reason: "test data: a key no customer gets" },
];

/** Staff who may read the note: never a driver, a customer, no caller, or the buyer portal's OPERATOR pseudo-user. */
export function seesStaffNote(user: Pick<JwtPayload, "role" | "type"> | null | undefined): boolean {
  return seesHandOverStamp(user) && user?.type !== "BUYER";
}

/**
 * Saves the note on an invoice of any status. A raw UPDATE, because a Prisma one would move `updatedAt`, the edit
 * token (invoice-pdf-pointer.ts): an edit form open elsewhere must still save. `expected` is the note the writer was
 * looking at; another text there now is a 409 that carries it, so nobody's words are replaced unseen.
 */
export async function saveInvoiceStaffNote(
  prisma: PrismaService,
  id: string,
  dto: { note: string; expected?: string | null },
  user: JwtPayload,
): Promise<{ id: string; staffNote: string | null }> {
  const tenantId = prisma.getTenantId();
  const note = dto.note || null;
  const expected = dto.expected || null;
  return prisma.tenantTransaction(async (tx) => {
    const saved: number = await tx.$executeRaw`
      UPDATE "Invoice" SET "staffNote" = ${note}
      WHERE id = ${id} AND "tenantId" = ${tenantId}
        AND "staffNote" IS NOT DISTINCT FROM ${expected} AND "staffNote" IS DISTINCT FROM ${note}`;
    if (saved === 0) {
      const now = await tx.invoice.findFirst({ where: { id }, select: { staffNote: true } });
      if (!now) throw new NotFoundException("Invoice not found");
      if (now.staffNote !== note)
        throw new ConflictException({
          code: API_ERROR_CODES.INVOICE_NOTE_CHANGED,
          message: "Someone changed this note. Nothing was saved.",
          note: now.staffNote,
        });
      return { id, staffNote: note };
    }
    // The history says that a note changed, never what it says.
    await writeAuditEvent(tx, {
      tenantId: tenantId as string,
      action: "invoice.note-changed",
      entity: { type: "invoice", id },
      actor: { userId: user.sub, impersonatedBy: user.impersonatedBy ?? null, via: "STAFF" },
      before: { privateNote: expected !== null },
      after: { privateNote: note !== null },
      refs: [],
    });
    return { id, staffNote: note };
  });
}

/**
 * An order merge deletes the loser's draft. Its note goes on a new line under the kept order's draft's own note; when
 * the kept order has no draft, the returned line goes into that order's history (staff only), whole.
 */
export async function carryStaffNote(
  tx: Prisma.TransactionClient,
  tenantId: string | null,
  from: { id: string; invoiceNumber: string },
  to: { id: string } | null,
): Promise<string | null> {
  if (to) {
    await tx.$executeRaw`
      UPDATE "Invoice" w SET "staffNote" = concat_ws(E'\\n', w."staffNote", l."staffNote")
      FROM "Invoice" l
      WHERE w.id = ${to.id} AND w."tenantId" = ${tenantId}
        AND l.id = ${from.id} AND l."tenantId" = ${tenantId} AND l."staffNote" IS NOT NULL`;
    return null;
  }
  const row = await tx.invoice.findFirst({ where: { id: from.id }, select: { staffNote: true } });
  return row?.staffNote
    ? `Private note from invoice ${from.invoiceNumber}: ${row.staffNote}`
    : null;
}
