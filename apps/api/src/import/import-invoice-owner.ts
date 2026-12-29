import { ImportEntityType } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import { startOfCalendarDay } from "../common/calendar-date";
import { excludeWalkIn } from "../customers/walk-in-protected";
import type { PrismaService } from "../prisma/prisma.service";
import type { ExternalRefService } from "./external-ref.service";
import { parseImportInvoiceDate } from "./invoice-import-preconditions";

// W-3479: whose invoice a file's row means. A row never lands on, or settles, another customer's invoice.

/**
 * B268/D4: the external-ref source recorded for invoice CSV rows that carry NO
 * source "Invoice Number". Such a row's only durable identity is the CSV's
 * "Invoice ID" group key, so it is recorded against this source when the invoice
 * is created and looked up before any mint — otherwise every re-upload of the
 * same file reserves a fresh number and duplicates the invoice (and its
 * synthetic payment).
 */
export const IMPORT_INVOICE_REF_SOURCE = "import";

/** Lowercase + collapse whitespace — the "unique within the file" key for name-only matching. */
export function normalizeNameKey(name: string): string {
  return name.toLowerCase().replace(/\s+/g, " ").trim();
}

const isOnDay = (stamp: Date, day: Date | null) => +startOfCalendarDay(stamp) === +(day ?? 0);

/**
 * The stored invoice comes first, so an old file with a short or former name makes no customer. `stored` is the invoice
 * the row's number (else its Invoice ID) names; `customer` is null when the row needs a new one; `why` skips the row.
 */
export async function findInvoiceOwner(
  prisma: PrismaService,
  externalRefs: ExternalRefService,
  row: { number: string; ref: string; date: string; name: string; total: number },
) {
  const priorId =
    !row.number && row.ref
      ? await externalRefs.findLocalId(ImportEntityType.INVOICE, IMPORT_INVOICE_REF_SOURCE, row.ref)
      : null;
  const stored =
    row.number || priorId
      ? await prisma.forTenant().invoice.findFirst({
          where: row.number ? { invoiceNumber: row.number } : { id: priorId! },
          include: { customer: true },
        })
      : null;
  const nameKey = normalizeNameKey(row.name);
  if (stored) {
    const storedKey = normalizeNameKey(stored.customer.businessName);
    const sameTotal = Number(stored.total) === roundMoney(row.total);
    const samePaper = row.number
      ? storedKey === nameKey ||
        (sameTotal && isOnDay(stored.issueDate, parseImportInvoiceDate(row.date)))
      : sameTotal && storedKey.includes(nameKey);
    if (samePaper) return { stored, customer: stored.customer, why: null };
    if (row.number) {
      const why = `this number is already on an invoice for ${stored.customer.businessName}, not ${row.name}`;
      return { stored, customer: null, why };
    }
  }
  // every word first, then the whole name: blanks and case never make a second customer
  const words = row.name.split(/\s+/).map((contains) => ({
    businessName: { contains, mode: "insensitive" as const },
  }));
  const sameName = (
    await prisma
      .forTenant()
      .customer.findMany({ where: excludeWalkIn({ deletedAt: null, AND: words }) })
  ).filter((c) => normalizeNameKey(c.businessName) === nameKey);
  const why = sameName.length > 1 ? `${sameName.length} customers are named ${row.name}` : null;
  return { stored, customer: sameName[0] ?? null, why };
}

/** Why a payment row is not for this invoice, or null. A renamed customer shows by the whole total and the date. */
export function otherPayer(
  row: Record<string, string>,
  invoice: { total: unknown; issueDate: Date; customer: { businessName: string } },
  amount: number,
  paidOn: Date,
): string | null {
  const payer = (row["Customer Name"] || "").trim();
  if (!payer || normalizeNameKey(payer) === normalizeNameKey(invoice.customer.businessName))
    return null;
  const fileDay = parseImportInvoiceDate(row["Invoice Date"]);
  const dayFits = fileDay ? isOnDay(invoice.issueDate, fileDay) : paidOn >= invoice.issueDate;
  if (amount === Number(invoice.total) && dayFits) return null;
  return `this invoice is for ${invoice.customer.businessName}, not ${payer}`;
}
