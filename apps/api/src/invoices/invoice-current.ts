import { ConflictException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";

/**
 * A LEAF module (R-1307, IF-2c0): the invoice token check, importable by any writer without pulling in the invoice
 * edit engine's service graph. credit-notes.service imported it from locked-invoice-edit, whose imports reach back to
 * credit-notes.service, a cycle that left Nest unable to resolve ReturnsService. locked-invoice-edit re-exports it.
 *
 * H4: the editor's `expectedUpdatedAt` must equal the LOCKED invoice's updatedAt, else 409 INVOICE_STALE and
 * nothing is written (a second editor replaying an old form deleted the first editor's changes). Absent = a
 * legacy client: accepted for one release, reported through `onMissing` (a warn log) so it can be made required.
 */
export function assertInvoiceCurrent(
  invoice: { id?: string; updatedAt?: Date | string | null },
  expected: string | null | undefined,
  onMissing?: () => void,
): void {
  if (expected == null) {
    onMissing?.();
    return;
  }
  const current = invoice.updatedAt ? new Date(invoice.updatedAt).getTime() : NaN;
  if (new Date(expected).getTime() !== current) {
    throw invoiceStale();
  }
}

export const invoiceStale = () =>
  new ConflictException({
    code: API_ERROR_CODES.INVOICE_STALE,
    message:
      "This invoice was changed by someone else since you opened it. Reload to see the latest, then re-apply your changes.",
  });
