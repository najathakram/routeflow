import { BadRequestException } from "@nestjs/common";
import { addCalendarDays, calendarFieldStamp } from "../common/calendar-date";
import { termDays } from "./payment-terms";

/**
 * W-1790: the due date and stored terms label of a split (partial) invoice. The server is the rule's only owner:
 * - a posted due date (dto first, then a caller override) wins, and the posted label is stored as posted, else null:
 *   exactly master's behaviour (lead ruling, round 5: mobile posts its label with a device-clock date, and their
 *   consistency is W-1759's; the web never posts both);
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
  if (postedDueDate)
    return {
      dueDate: calendarFieldStamp(postedDueDate, "dueDate"),
      paymentTermsLabel: label ?? null,
    }; // #2256
  if (label) {
    const days = termDays(label);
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
