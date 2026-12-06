import { BadRequestException } from "@nestjs/common";
import { addCalendarDays, calendarFieldStamp } from "../common/calendar-date";
import { termDays } from "./payment-terms";

/**
 * W-1790: the due date and stored terms label of a split (partial) invoice. The server is the rule's only owner;
 * the stored label always describes the arithmetic that set the date (finance invariant):
 * - a posted due date (dto first, then a caller override) wins, and the posted label is kept only when
 *   `issueDate + termDays(label)` is that date; another date, or a label no rule reads, stores null (mobile posts both);
 * - posted terms with no date set the date from THOSE terms; a label no rule reads is a 400;
 * - nothing posted: the default terms (the customer's, else the business's) from the issue date.
 */
export function resolvePartialInvoiceTerms(input: {
  postedDueDate?: string;
  postedLabel?: string;
  issueDate: Date;
  defaultTerms: string;
  defaultDays: number;
}): { dueDate: Date; paymentTermsLabel: string | null } {
  const { postedDueDate, issueDate } = input;
  const label = input.postedLabel?.trim() || undefined;
  const days = label ? termDays(label) : null;
  if (postedDueDate) {
    const dueDate = calendarFieldStamp(postedDueDate, "dueDate"); // #2256
    const counted =
      days != null && addCalendarDays(issueDate, days).getTime() === dueDate.getTime();
    return { dueDate, paymentTermsLabel: counted ? label! : null };
  }
  if (label) {
    if (days == null)
      throw new BadRequestException(
        `Payment terms "${label}" are not a term a due date can be counted from`,
      );
    return { dueDate: addCalendarDays(issueDate, days), paymentTermsLabel: label };
  }
  return {
    dueDate: addCalendarDays(issueDate, input.defaultDays),
    paymentTermsLabel: input.defaultTerms,
  };
}
