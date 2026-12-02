import { BadRequestException } from "@nestjs/common";
import type { PaymentMethod } from "@prisma/client";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { parseCalendarDay } from "../common/calendar-date";
import { normalizePaymentRef } from "./payment-ref-dedupe";

/**
 * W-1474 R2: the ONE rule for a check's details on the staff payment writers (invoice record, standalone record,
 * advance record, payment edit; pinned by payment-check-writers.census.spec.ts).
 *
 * - For a CHECK, the check number IS the reference: a non-blank check number is written to `checkNumber` and to
 *   `reference`, so the duplicate check (which keys on `reference`) sees it, and old rows (number in `reference`,
 *   `checkNumber` null) and new rows match each other both ways. Readers use `checkNumber ?? reference`.
 * - A different non-blank reference in the same body is 400 `CHECK_REFERENCE_MISMATCH`.
 * - The check date is stored as given, post-dated included (the payment keeps today's status); only an impossible
 *   calendar day is refused. The check number stays optional.
 * - A method other than CHECK carries no check details: the three columns are written null.
 */
export interface CheckFieldsBody {
  method: PaymentMethod | string;
  reference?: string | null;
  checkNumber?: string | null;
  checkDate?: string | null;
  bankName?: string | null;
}

export interface CheckColumns {
  checkNumber: string | null;
  checkDate: Date | null;
  bankName: string | null;
}

const blank = (v: string | null | undefined): string | null => v?.trim() || null;

/** The stored check date: a strict YYYY-MM-DD real calendar day at UTC midnight (the column is a DATE). */
function checkDateOf(v: string | null | undefined): Date | null {
  const s = blank(v);
  if (!s) return null;
  const d = parseCalendarDay(s);
  if (!d) {
    throw new BadRequestException("checkDate must be a real calendar day (YYYY-MM-DD)");
  }
  return new Date(Date.UTC(d.year, d.month - 1, d.day));
}

/** The reference a CHECK body records: its check number when it has one (a different reference is refused). */
function checkReference(body: CheckFieldsBody): string | null | undefined {
  const num = blank(body.checkNumber);
  if (body.method !== "CHECK" || !num) return body.reference;
  const ref = blank(body.reference);
  if (ref && normalizePaymentRef(ref) !== normalizePaymentRef(num)) {
    throw new BadRequestException({
      code: API_ERROR_CODES.CHECK_REFERENCE_MISMATCH,
      message: "For a check, the check number is the reference. Leave the reference empty.",
    });
  }
  return num;
}

/** A new payment's reference and check columns (the create writers spread it into the row). */
export function resolveCheckFields(
  body: CheckFieldsBody,
): { reference: string | null | undefined } & CheckColumns {
  const reference = checkReference(body);
  if (body.method !== "CHECK") {
    return { reference, checkNumber: null, checkDate: null, bankName: null };
  }
  return {
    reference,
    checkNumber: blank(body.checkNumber),
    checkDate: checkDateOf(body.checkDate),
    bankName: blank(body.bankName),
  };
}

/**
 * An edit's reference and check columns. Omitted fields keep the stored value; null clears it. Leaving CHECK clears
 * the three columns; changing a CHECK row's reference moves a stored check number with it.
 */
export function resolveCheckEdit(
  body: CheckFieldsBody,
  stored: { checkNumber: string | null },
): { reference: string | null | undefined } & Partial<CheckColumns> {
  const fields = resolveCheckFields(body);
  if (body.method !== "CHECK") return fields;
  const out: { reference: string | null | undefined } & Partial<CheckColumns> = {
    reference: fields.reference,
  };
  if (blank(body.checkNumber)) out.checkNumber = fields.checkNumber;
  else if (body.reference !== undefined && stored.checkNumber != null) {
    out.checkNumber = blank(body.reference);
  }
  if (body.checkDate !== undefined) out.checkDate = fields.checkDate;
  if (body.bankName !== undefined) out.bankName = fields.bankName;
  return out;
}

/** The request hash's check part: a field only when non-blank after trim, so a body without one hashes as before. */
export function checkHashFields(body: Omit<CheckFieldsBody, "method" | "reference">) {
  const out: Record<string, string> = {};
  for (const k of ["checkNumber", "checkDate", "bankName"] as const) {
    const v = blank(body[k]);
    if (v) out[k] = v;
  }
  return out;
}
