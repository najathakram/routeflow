import { BadRequestException, ConflictException } from "@nestjs/common";
import type {
  UpdateFromOrderNextStep,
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
  WRITTEN_OFF: "OPEN_ORDER",
};

const WORDS: Record<UpdateFromOrderRefusal, string> = {
  PAYMENT:
    "A payment is recorded on this invoice, so it can't be updated from the order. Open the payment, void or move it, then update the invoice again.",
  NOT_DRAFT:
    "This invoice has been sent, so it can't be updated from the order. Change it with a credit memo, or void it.",
  NO_ORDER: "This invoice has no order to update from.",
  BATCH:
    "This invoice is part of a delivery batch, so it can't be updated from the order. Change its lines on the invoice.",
  GROUP:
    "This invoice is one of a group, so it can't be updated from the order. Change its lines on the invoice.",
  CITED:
    "A credit memo or a return names a line on this invoice, so it can't be updated from the order. Use a credit memo for the change.",
  WRITTEN_OFF:
    "Another invoice of this order is written off, so this one can't be updated from the order. Open the order to review it.",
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

export function staleUpdate(): ConflictException {
  return new ConflictException({
    code: API_ERROR_CODES.UPDATE_FROM_ORDER_STALE,
    message: "This invoice or order changed. Check the lines again.",
  });
}

export function choiceMissing(keys: string[]): ConflictException {
  return new ConflictException({
    code: API_ERROR_CODES.UPDATE_FROM_ORDER_CHOICE_MISSING,
    keys,
    message: "Choose for each line before updating the invoice.",
  });
}

/** The apply's three expected values are required: an absent one is a 400, a different one a 409 STALE. */
export function assertExpectedPresent(body: Record<string, unknown>): void {
  const absent = ["expectedUpdatedAt", "expectedNewTotal", "expectedOrderTotal"].filter(
    (k) => body[k] === undefined || body[k] === null,
  );
  if (absent.length) throw new BadRequestException(`Missing ${absent.join(", ")}.`);
}
