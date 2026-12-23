import { API_ERROR_CODES, type InvoiceEditPreview } from "@routeflow/types";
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

/** W-2672: a saved draft (the hidden order is DRAFT too) whose lines open here: saved at once, no order in the words. */
export const savedDraftLines = (i: Parameters<typeof mirrorLines>[0]): boolean =>
  mirrorLines(i) && i.order?.status === "DRAFT";

/** Taken when the form opens: whether it is a pending mirror, whether its lines open here, and the order's revision. */
export const mirrorState = (i: Invoice) => ({
  mirror: isPendingMirrorInvoice(i),
  lines: mirrorLines(i),
  draft: savedDraftLines(i),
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

/** What a refused line edit of a pending mirror gets, however the server says it; other codes are the review's. */
export type MirrorStop = "stale" | "empties" | "ownInvoice";
const STOPS: Record<string, MirrorStop> = {
  [API_ERROR_CODES.ORDER_REVISION_STALE]: "stale",
  [API_ERROR_CODES.ORDER_CHANGED_DURING_EDIT]: "stale",
  [API_ERROR_CODES.INVOICE_STALE]: "stale",
  [API_ERROR_CODES.ORDER_EDIT_EMPTIES_INVOICE]: "empties",
  [API_ERROR_CODES.INVOICE_LINE_NEEDS_OWN_INVOICE]: "ownInvoice",
};
export const OWN_INVOICE_WORDS =
  "A product you added needs a separate invoice. Take it off here, then add it on a new invoice.";

/** The dry run answers 200 with `wouldRefuse`; no sale edit at all means the order was delivered meanwhile. */
export function mirrorStopOfAnswer(p: InvoiceEditPreview): MirrorStop | null {
  if (!p.saleEdit) return "stale";
  return STOPS[p.saleEdit.byAnswer.CAME_BACK.wouldRefuse ?? p.wouldRefuse ?? ""] ?? null;
}

type Failed = { response?: { status?: number; data?: { code?: string } } } | null;

/** The same for a thrown refusal. */
export const mirrorStopOfError = (err: unknown): MirrorStop | null =>
  STOPS[(err as Failed)?.response?.data?.code ?? ""] ?? null;

/** A 400 with no code says nothing: a delivered order's unit line answers one, so read the invoice again. */
export function isBare400(err: unknown): boolean {
  const res = (err as Failed)?.response;
  return res?.status === 400 && !res.data?.code;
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
