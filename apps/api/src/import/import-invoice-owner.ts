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

/** Of several, the ones spelled as in the file; else the ones with the same whole name; else all. */
function closest<T>(found: T[], name: string, nameOf: (t: T) => string): T[] {
  const spelled = found.filter((t) => nameOf(t) === name);
  if (spelled.length) return spelled;
  const same = found.filter((t) => normalizeNameKey(nameOf(t)) === normalizeNameKey(name));
  return same.length ? same : found;
}

/** The customers with this whole name. Every word first, then the name: blanks and case never make a second customer. */
async function customersNamed(prisma: PrismaService, name: string) {
  const words = name.split(/\s+/).map((contains) => ({
    businessName: { contains, mode: "insensitive" as const },
  }));
  const found = await prisma
    .forTenant()
    .customer.findMany({ where: excludeWalkIn({ deletedAt: null, AND: words }) });
  const same = found.filter((c) => normalizeNameKey(c.businessName) === normalizeNameKey(name));
  return closest(same, name, (c) => c.businessName);
}

const isOnDay = (stamp: Date, day: Date | null) => +startOfCalendarDay(stamp) === +(day ?? 0);

/**
 * The stored invoice comes first, so an old file with a short or former name makes no customer. `stored` is the invoice
 * the row's number (else its Invoice ID) names, or the one that looks most like it; `customer` is null when the row
 * needs a new one; `why` skips the row.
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
  // the ID was used by another invoice before: this row's own one then stands under `ID|customer|total`
  const ownKey = { startsWith: `${row.ref}|`, endsWith: `|${row.total.toFixed(2)}` };
  const keys = priorId
    ? await prisma.forTenant().importExternalRef.findMany({
        where: {
          entityType: ImportEntityType.INVOICE,
          externalSource: IMPORT_INVOICE_REF_SOURCE,
          externalId: ownKey,
        },
      })
    : [];
  // the database reads "_" in an ID as any letter, so the start is checked again here
  const ids = keys.filter((k) => k.externalId.startsWith(ownKey.startsWith)).map((k) => k.entityId);
  const others = ids.length
    ? await prisma
        .forTenant()
        .invoice.findMany({ where: { id: { in: ids } }, include: { customer: true } })
    : [];
  const sameName = await customersNamed(prisma, row.name);
  const nameKey = normalizeNameKey(row.name);
  type Stored = NonNullable<typeof stored>;
  const named = (i: Stored) => normalizeNameKey(i.customer.businessName) === nameKey;
  // a short form of the stored name, or a name nobody has that the import kept as the contact name
  const alias = (i: Stored) =>
    normalizeNameKey(i.customer.businessName).includes(nameKey) ||
    (!sameName.length && normalizeNameKey(i.customer.contactName) === nameKey);
  const sameTotal = (i: Stored) => Number(i.total) === roundMoney(row.total);
  const sameDay = (i: Stored) => isOnDay(i.issueDate, parseImportInvoiceDate(row.date));
  const all = [...(stored ? [stored] : []), ...others];
  const alike = all.filter((i) => sameTotal(i) && alias(i));
  const fits = row.number
    ? all.filter((i) => named(i) || (sameTotal(i) && (alias(i) || sameDay(i))))
    : alike.filter((i) => named(i) || (sameDay(i) && !sameName.length));
  const closestFits = closest(fits, row.name, (i) => i.customer.businessName);
  const papers = closestFits.some(sameDay) ? closestFits.filter(sameDay) : closestFits;
  if (papers.length && papers.every((i) => i.customerId === papers[0].customerId))
    return { stored: papers[0], customer: papers[0].customer, why: null };
  // nothing tells an old short name or an edited date from this customer's own new invoice, so a person decides
  const canBe = papers.length ? papers : alike.filter((i) => !sameName.length || sameDay(i));
  let why: string | null = null;
  if (stored && row.number)
    why = `this number is already on an invoice for ${stored.customer.businessName}, not ${row.name}. If this is the same customer, use the name shown in RouteFlow. If not, give this invoice another number. Then import the file again`;
  else if (sameName.length > 1)
    why = `${sameName.length} customers are named ${row.name}. Rename one of them in RouteFlow, then import the file again`;
  else if (canBe.length)
    why = `this can be ${canBe.map((i) => `${i.invoiceNumber} of ${i.customer.businessName}`).join(" or ")}. If it is, use that customer's name in the file. If not, ${papers.length || sameName.length ? "give this invoice a number" : `add ${row.name} as a customer first`}. Then import the file again`;
  return { stored: alike[0] ?? all[0] ?? null, customer: sameName[0] ?? null, why };
}

/**
 * Why a payment row is not for this invoice, or null. With the invoice's own date a shorter or longer form of its
 * customer's name is enough. A name nobody has is this customer's when the import kept it as the contact name, or when
 * the row pays the whole total and the date fits.
 */
export async function otherPayer(
  prisma: PrismaService,
  row: Record<string, string>,
  invoice: {
    total: unknown;
    issueDate: Date;
    customer: { businessName: string; contactName: string };
  },
  amount: number,
  paidOn: Date,
): Promise<string | null> {
  const payer = (row["Customer Name"] || "").trim();
  if (!payer) return null;
  const payerKey = normalizeNameKey(payer);
  const storedKey = normalizeNameKey(invoice.customer.businessName);
  if (payerKey === storedKey) return null;
  const fileDay = parseImportInvoiceDate(row["Invoice Date"]);
  const sameDay = isOnDay(invoice.issueDate, fileDay);
  if (sameDay && (storedKey.includes(payerKey) || payerKey.includes(storedKey))) return null;
  if ((await customersNamed(prisma, payer)).length === 0) {
    if (payerKey === normalizeNameKey(invoice.customer.contactName)) return null;
    const dayFits = fileDay ? sameDay : paidOn >= invoice.issueDate;
    if (amount === Number(invoice.total) && dayFits) return null;
  }
  return `this invoice is for ${invoice.customer.businessName}, and the file says ${payer}. If the payment is for this invoice, use the name shown in RouteFlow and import the file again. If not, correct the invoice number`;
}
