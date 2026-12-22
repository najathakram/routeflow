import { API_ERROR_CODES } from "@routeflow/types";
import type { Invoice, UpdateInvoiceItem } from "@/lib/api/invoices";
import { isServerWordedEditRefusal } from "@/lib/issued-edit-local-refusal";
import { isInvoiceStale } from "@/lib/invoice-stale";
import { isPendingMirrorInvoice } from "@/lib/invoice-pending-mirror";

/**
 * W-2593: the draft invoice of an order not yet delivered. `linesEditableBeforeDelivery` is read only under
 * `EDIT_ORDER`: a delivered draft says false and is editable.
 */
export const mirrorLines = (
  i: Parameters<typeof isPendingMirrorInvoice>[0] &
    Pick<Invoice, "editAction" | "linesEditableBeforeDelivery">,
): boolean =>
  isPendingMirrorInvoice(i) &&
  i.editAction === "EDIT_ORDER" &&
  i.linesEditableBeforeDelivery === true;

/** Taken when the form opens: whether it is a pending mirror, whether its lines open here, and the order's revision. */
export const mirrorState = (i: Invoice) => ({
  mirror: isPendingMirrorInvoice(i),
  lines: mirrorLines(i),
  revision: i.orderRevisionNumber,
});

/** The invoice's own details and nothing else: no lines, money or issue date, so it saves with the order untouched. */
export function headerOnlyBody(dto: {
  id: string;
  expectedUpdatedAt?: string;
  notes: string;
  terms: string;
  referenceNumber: string;
  subject: string;
  dueDate?: string | null;
  paymentTermsLabel?: string;
  items?: UpdateInvoiceItem[];
}) {
  const { id, expectedUpdatedAt, notes, terms, referenceNumber, subject } = dto;
  const { dueDate, paymentTermsLabel } = dto;
  return {
    id,
    expectedUpdatedAt,
    notes,
    terms,
    referenceNumber,
    subject,
    dueDate,
    paymentTermsLabel,
  };
}

/** The server's own sentence, for the refusals written for people (they name the line). Any other code: null. */
export function mirrorRefusalWords(err: unknown, mirror: boolean): string | null {
  if (!isServerWordedEditRefusal(err)) return null;
  const { data } = (err as { response: { data: { code?: unknown; message?: unknown } } }).response;
  // A sent sale keeps its own words for this one.
  if (!mirror && data.code === API_ERROR_CODES.ORDER_EDIT_EMPTIES_INVOICE) return null;
  const said = data.message;
  return typeof said === "string" ? said : null;
}

/** The invoice, or the order behind it, changed since the form opened: Reload is the way on. */
export function isEditStale(err: unknown): boolean {
  const code = (err as { response?: { data?: { code?: unknown } } } | null)?.response?.data?.code;
  return (
    isInvoiceStale(err) ||
    code === API_ERROR_CODES.ORDER_REVISION_STALE ||
    code === API_ERROR_CODES.ORDER_CHANGED_DURING_EDIT
  );
}
