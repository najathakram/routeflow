import { ConflictException } from "@nestjs/common";
import type {
  UpdateFromOrderNextStep,
  UpdateFromOrderPreview,
  UpdateFromOrderRefusal,
  UpdateFromOrderRefusalBody,
} from "@routeflow/types";
import { API_ERROR_CODES } from "../common/api-error-codes";

// B1659 PR-C1: every refusal of "Update from order" names the real next step (beta O-09), so the web renders a
// control for it instead of a generic conflict line. Nothing is written on any of these.

const NEXT: Record<UpdateFromOrderRefusal, UpdateFromOrderNextStep | null> = {
  PAYMENT: "OPEN_PAYMENTS",
  NOT_DRAFT: "CREDIT_MEMO",
  NO_ORDER: null,
  BATCH: "OPEN_INVOICE",
  GROUP: "OPEN_INVOICE",
  CITED: "CREDIT_MEMO",
  CREDITED_TOTAL: "CREDIT_MEMO",
  WRITTEN_OFF: "OPEN_ORDER",
  UNLINKED_ELSEWHERE: "OPEN_INVOICE",
};

const WORDS: Record<UpdateFromOrderRefusal, string> = {
  PAYMENT:
    "A payment is recorded on this invoice, so it can't be updated from the order. Open the payment, void or move it, then update the invoice again.",
  NOT_DRAFT:
    "This invoice has been issued, so it can't be updated from the order. Change it with a credit memo, or void it.",
  NO_ORDER: "This invoice has no order to update from.",
  BATCH:
    "This invoice is part of a delivery batch, so it can't be updated from the order. Change its lines on the invoice.",
  GROUP:
    "This invoice is one of a group, so it can't be updated from the order. Change its lines on the invoice.",
  CITED:
    "A credit memo or a return names a line on this invoice, so it can't be updated from the order. Use a credit memo for the change.",
  CREDITED_TOTAL:
    "This update would lower an invoice that already has a credit memo. Void the credit memo first, or leave the invoice as it is.",
  WRITTEN_OFF:
    "Another invoice of this order is written off, so this one can't be updated from the order. Take the write-off back on that invoice first.",
  UNLINKED_ELSEWHERE:
    "Another invoice for this order has a line that can't be matched to a single order line. Open that invoice and fix the line, then update this invoice again.",
};

export function refusalBody(reason: UpdateFromOrderRefusal): UpdateFromOrderRefusalBody {
  return { reason, nextStep: NEXT[reason], message: WORDS[reason] };
}

export function notAllowed(reason: UpdateFromOrderRefusal): ConflictException {
  return new ConflictException({
    code: API_ERROR_CODES.UPDATE_FROM_ORDER_NOT_ALLOWED,
    ...refusalBody(reason),
  });
}

/** `invoicePreview` (the combined save, amendment 3): the fresh plan the sheet refreshes from, never a dead end. */
export function staleUpdate(invoicePreview?: UpdateFromOrderPreview): ConflictException {
  return new ConflictException({
    code: API_ERROR_CODES.UPDATE_FROM_ORDER_STALE,
    message: "This invoice or order changed. Check the lines again.",
    ...(invoicePreview ? { invoicePreview } : {}),
  });
}

export function choiceMissing(keys: string[]): ConflictException {
  return new ConflictException({
    code: API_ERROR_CODES.UPDATE_FROM_ORDER_CHOICE_MISSING,
    keys,
    message: "Choose for each line before updating the invoice.",
  });
}
