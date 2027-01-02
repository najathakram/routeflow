import { NotFoundException } from "@nestjs/common"; // discount-source: exempt (writes no money; reads the invoice for its details only)
import type { JwtPayload } from "../../auth/jwt-payload.interface";
import { addCalendarDays } from "../../common/calendar-date";
import type { PrismaService } from "../../prisma/prisma.service";
import type { UpdateInvoiceDto } from "../dto/update-invoice.dto";
import { editedIssueDate, invoiceHeaderData } from "../invoice-edit-plan";
import { lockInvoiceRow } from "../invoice-send-guard";
import { auditTermsChanged, nextTerms } from "../invoice-terms-edit";
import { afterIssuedEditInTx } from "../issued-invoice-edit";
import { assertInvoiceCurrent, assertModeUnderLock } from "../locked-invoice-edit";
import { withOrderBillingLock } from "../order-billing-lock";
import { termDays } from "../payment-terms";
import { appendStoredRevisionInTx } from "../../orders/order-revisions";
import { monthRange, periodBucketOf } from "../../regulated/period";
import {
  SaleEditDryRun,
  dryRunMoneyOf,
  type SaleEditDryRunFigures,
  type SaleHeader,
} from "./sale-revision";

/**
 * W-2580: the invoice's own details on an invoice-led sale (notes, terms, payment-terms label, Reference, Subject, due
 * date; W-3148: the invoice date once sent). With a line change they ride in the order edit and are written by the restatement (`SaleRevision.headerOf`), in
 * that one transaction. Alone, `saveSaleHeader` writes them here under the invoice lock and token the terms edit takes.
 */
const TEXTS = ["notes", "terms", "paymentTermsLabel", "referenceNumber", "subject"] as const;

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const day = (v: unknown) => (v ? new Date(v as string).toISOString().slice(0, 10) : null);
const num = (v: unknown) => Number(v ?? 0);

/** The details an invoice-led sale can't take from the invoice, in plain words, each only when it really changed. */
function refusedDetails(inv: Record<string, any>, dto: UpdateInvoiceDto): string[] {
  const d = dto as Record<string, any>;
  const out: string[] = [];
  const ask = (key: string, name: string, same: (a: unknown, b: unknown) => boolean) => {
    if (d[key] !== undefined && !same(d[key], inv[key]) && !out.includes(name)) out.push(name);
  };
  if (inv.status === "DRAFT") ask("issueDate", "invoice date", (a, b) => day(a) === day(b));
  ask("depositPercent", "deposit", (a, b) => num(a) === num(b));
  ask("depositDueDate", "deposit", (a, b) => day(a) === day(b));
  ask("customerId", "customer", (a, b) => a === b);
  for (const k of ["shippingCarrier", "shippingTrackingNumber"])
    ask(k, "tracking", (a, b) => text(a) === text(b));
  return out;
}

/** Those details as one message, `null` when there are none. Tracking has its own door, so the words point to its card. */
export function refusedWords(inv: Record<string, any>, dto: UpdateInvoiceDto): string | null {
  const names = refusedDetails(inv, dto);
  if (names.length === 0) return null;
  const others = names.filter((n) => n !== "tracking");
  const card = inv.shippingCarrier || inv.shippingTrackingNumber ? "invoice" : "order"; // on the invoice once saved
  return [
    others.length > 0 &&
      `The ${new Intl.ListFormat("en").format(others)} can't change ${inv.status === "DRAFT" ? "here until the order is delivered" : "on a sent sale"}.`,
    others.length < names.length && `Tracking is changed in the Shipment card on the ${card}.`,
    `Put ${names.length > 1 ? "them" : "it"} back, then save your other changes.`,
  ]
    .filter(Boolean)
    .join(" ");
}

/** The details this save changes, as the columns to write; `null` when each one sent equals the stored one. */
export function saleHeaderOf(
  inv: Record<string, any>,
  dto: UpdateInvoiceDto,
  actor: JwtPayload | undefined,
): SaleHeader | null {
  const sent = Object.fromEntries(
    TEXTS.filter((k) => dto[k] !== undefined && text(dto[k]) !== text(inv[k])).map((k) => [
      k,
      dto[k],
    ]),
  );
  const issueDate = editedIssueDate(dto.issueDate, inv.issueDate); // the same day is no change
  // W-3148: a day counted from the invoice date (due: the term's days; deposit: that day itself) moves with it; a typed
  // one stays, a sent one wins.
  const after = (from: unknown, n: number) =>
    day(addCalendarDays(new Date(from as string), n)) as string;
  const counted = (stored: unknown, n: number | null) =>
    issueDate && inv.issueDate && n != null && day(stored) === after(inv.issueDate, n)
      ? after(issueDate, n)
      : undefined;
  const days = termDays(inv.paymentTermsLabel);
  const dueDay = sent.paymentTermsLabel === undefined ? counted(inv.dueDate, days) : undefined; // a new term: `nextTerms`
  const next = nextTerms(
    { ...inv, issueDate: issueDate ?? inv.issueDate },
    {
      dueDate: dto.dueDate === undefined ? dueDay : dto.dueDate,
      paymentTermsLabel: sent.paymentTermsLabel,
    },
  );
  const deposit = counted(inv.depositDueDate, 0);
  const data = {
    ...invoiceHeaderData(sent, { dueDate: null, depositDueDate: null }, issueDate),
    ...(next.changed && { dueDate: next.dueDate, paymentTermsLabel: next.label }), // W-2581: an emptied date too
    ...(deposit && { depositDueDate: new Date(deposit) }),
  };
  if (Object.keys(data).length === 0) return null;
  const followed = dueDay !== undefined && day(next.dueDate) === dueDay; // the term did not change: no terms row
  return { data, terms: next.changed && !followed ? next : null, actor };
}

/**
 * W-3148: the date of a sale with regulated goods moves within its own month, or into the one month the ledger has them in (filed
 * or not: no row moves). `null`: the save may go on. Ordinary goods have no ledger row and move anywhere.
 */
export async function regulatedMonthWords(
  db: any,
  inv: Record<string, any>,
  header: SaleHeader | null,
): Promise<string | null> {
  const to: Date | undefined = header?.data.issueDate;
  if (!to || !inv.issueDate || periodBucketOf(inv.issueDate) === periodBucketOf(to)) return null;
  // The months the goods are booked in, which a late sale (W-965) or a later correction can set apart from the invoice's.
  const rows: { periodBucket: string }[] = await db.regulatedSalesLedger.findMany({
    where: { invoiceId: inv.id, entryType: "SALE" },
    select: { periodBucket: true },
  });
  const months = [...new Set(rows.map((r) => r.periodBucket))].sort();
  // Two months: the monthly tobacco report counts by invoice date, so the sale stays in the invoice's own month.
  if (months.length === 0 || (months.length === 1 && months[0] === periodBucketOf(to))) return null;
  const name = (m: string) =>
    monthRange(m).from.toLocaleDateString("en-US", {
      month: "long",
      year: "numeric",
      timeZone: "UTC",
    });
  const within = months.length > 1 ? name(periodBucketOf(inv.issueDate)) : "that month";
  return `This sale has regulated goods already counted in ${new Intl.ListFormat("en").format(months.map(name))}. The invoice date can move within ${within}.`;
}

/** An invoice's own figures as a preview answers them; the details move no stock. */
export const storedFigures = async (db: any, id: string): Promise<SaleEditDryRunFigures> => ({
  ...(await dryRunMoneyOf(db, id)),
  stock: [],
});

export type SaleHeaderPrisma = Pick<PrismaService, "tenantTransaction" | "getTenantId">;

/**
 * The details alone: no order edit, no stock row, no money. The invoice row lock, then the token on the locked row, as
 * the terms edit does; the status is re-judged for a moved due date and one `invoice.revised` row is written by the
 * issued edit's own epilogue. `dryRun` (the preview) runs the same body and throws the figures, so nothing is kept.
 */
export async function saveSaleHeader(
  prisma: SaleHeaderPrisma,
  id: string,
  dto: UpdateInvoiceDto,
  header: SaleHeader,
  opts: {
    expectedUpdatedAt: string | undefined;
    dryRun?: boolean;
    commission?: { syncInvoiceCommissionSafe(id: string, db?: any): Promise<void> };
  },
): Promise<void> {
  const tenantId = prisma.getTenantId() ?? null;
  await prisma.tenantTransaction(async (tx: any) => {
    // W-3164: a charge's name is the order's too
    if (header.wording) await withOrderBillingLock(tx, tenantId, header.wording.orderId);
    const invoice = await lockInvoiceRow(tx, id, null);
    if (!invoice) throw new NotFoundException("Invoice not found");
    assertModeUnderLock(invoice, "ISSUED", opts.expectedUpdatedAt);
    assertInvoiceCurrent(invoice, opts.expectedUpdatedAt);
    await saveSaleHeaderInTx(tx, invoice, dto, header, tenantId);
    // W-3148: with no order date of its own, the invoice date is the day of the sale that commission is counted by.
    if (header.data.issueDate) await opts.commission?.syncInvoiceCommissionSafe(id, tx);
    if (opts.dryRun) throw new SaleEditDryRun(await storedFigures(tx, id));
  });
}

/** W-3164: the new texts; a charge's is its order line's name too, and an order page open on the old one goes stale. */
async function writeWording(
  tx: any,
  storedRows: any[],
  { actor }: SaleHeader,
  { orderId, texts }: NonNullable<SaleHeader["wording"]>,
  tenantId: string | null,
): Promise<void> {
  for (const [id, description] of texts)
    await tx.invoiceItem.update({ where: { id }, data: { description } });
  const charges = storedRows.filter((r) => texts.has(r.id) && !r.productId);
  for (const { id, orderItemId } of charges)
    await tx.orderItem.update({ where: { id: orderItemId }, data: { name: texts.get(id) } });
  if (charges.length > 0) await appendStoredRevisionInTx(tx, tenantId, orderId, "EDIT", actor);
}

/** The write itself, on an invoice row the caller locked and judged: this file's save and an order's moved day (W-3627). */
export async function saveSaleHeaderInTx(
  tx: any,
  invoice: any,
  dto: UpdateInvoiceDto,
  header: SaleHeader,
  tenantId: string | null,
): Promise<any> {
  const storedRows: any[] = await tx.invoiceItem.findMany({ where: { invoiceId: invoice.id } });
  if (header.wording) await writeWording(tx, storedRows, header, header.wording, tenantId);
  const written = await tx.invoice.update({
    where: { id: invoice.id },
    data: { ...header.data, pdfUrl: null },
    include: { items: true },
  });
  const after = await afterIssuedEditInTx(
    {},
    tx,
    { invoice, storedRows, payments: invoice.payments, isTaxExempt: false },
    written,
    {
      mode: invoice.status === "DRAFT" ? "DRAFT" : "ISSUED", // a draft takes the columns alone (W-3627)
      actor: header.actor,
      tenantId,
      mayEdit: true, // both callers (the sale edit, the order's dates) refused anyone else before this write
      dto,
      due: { dueDate: header.terms?.dueDate ?? null, depositDueDate: null },
    },
  );
  await auditTermsChanged(tx, tenantId, invoice, header.terms, header.actor, after.status);
  return after;
}
