import { API_ERROR_CODES } from "@routeflow/types";
import type { Invoice } from "@/lib/api/invoices";
import { LONG_TOAST_MS } from "./generic-toast-copy";

/**
 * H4: the invoice edit form sends the `updatedAt` it OPENED with as `expectedUpdatedAt`; when another save
 * landed since, PATCH /invoices/:id answers 409 INVOICE_STALE and writes nothing. Fixed copy: what happened and
 * the next step (the server's own sentence is never shown).
 */
export const INVOICE_STALE_COPY =
  "Someone else saved this invoice after you opened it, so your changes were not saved. Reload to see the latest, then re-apply your changes.";

export function isInvoiceStale(err: unknown): boolean {
  const res = (err as { response?: { status?: number; data?: Record<string, unknown> } } | null)
    ?.response;
  return res?.status === 409 && res.data?.code === API_ERROR_CODES.INVOICE_STALE;
}

/** W-3455: an invoice as the person was shown it: its version, and whatever of it their screen shows. */
export type ShownInvoice = Pick<Invoice, "id"> & Partial<Invoice>;

const text = (v: unknown) => (typeof v === "object" ? JSON.stringify(v ?? null) : String(v));
const FIGURES = ["items", "discount", "shippingFee", "taxAmount", "total", "balanceDue"] as const;
const DATES = ["issueDate", "dueDate", "paymentTermsLabel"] as const;
const PLACES = ["customer", "customerId", "billTo", "shipTo"] as const;
const SENT_FIELDS = [...FIGURES, ...DATES, ...PLACES, "notes", "terms"] as const;
const sentAt = (i: ShownInvoice) => i.sendState?.lastSentAt ?? i.sentAt ?? "";

/** Nothing the person was shown has changed, and it was not sent since: only then may a send repeat itself. */
export const sameAsShown = (shown: ShownInvoice, latest: Invoice): boolean =>
  !(sentAt(latest) > (shown.updatedAt ?? "") && sentAt(latest) !== sentAt(shown)) &&
  SENT_FIELDS.every((k) => !(k in shown) || text(shown[k]) === text(latest[k]));

export const SEND_STOPPED_TOAST = {
  title:
    "This invoice changed after you opened it, so this press sent nothing. Here is the latest.",
  variant: "info",
  duration: LONG_TOAST_MS,
} as const;

/** W-3358: a draft's save was stopped because that invoice was changed, sent or voided since. */
export function isDraftChanged(err: unknown): boolean {
  const data = (err as any)?.response?.data;
  const refused = data?.code === API_ERROR_CODES.INVOICE_EDIT_REFUSED && !data.draft;
  return refused || isInvoiceStale(err);
}
