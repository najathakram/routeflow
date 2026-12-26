import { BadRequestException } from "@nestjs/common";
import { InvoiceStatus } from "@prisma/client";
import { isNsfLine } from "./nsf-line";

/** The status and NSF refusals of applyPriceAdjustment (size-ratchet move, W-2915). */
export function assertRepriceableStatus(status: InvoiceStatus): void {
  // Block adjustments on fully PAID invoices — create a credit note instead
  if (
    status === InvoiceStatus.PAID ||
    status === InvoiceStatus.WRITTEN_OFF ||
    status === InvoiceStatus.VOID
  ) {
    throw new BadRequestException(
      `Cannot adjust prices on a ${status} invoice. Issue a credit memo instead.`,
    );
  }
}

export function assertNoNsfReprice(
  items: ReadonlyArray<{ id: string } & Parameters<typeof isNsfLine>[0]>,
  changes: ReadonlyArray<{ itemId: string }>,
): void {
  // #2392 (d) / SA-478: the NSF bounce-fee line is a system charge, never re-priced by hand.
  const nsfIds = new Set(items.filter((li) => isNsfLine(li)).map((li) => li.id));
  if (changes.some((i) => nsfIds.has(i.itemId))) {
    throw new BadRequestException(
      "The NSF fee line can't be re-priced. Void the bounce or issue a credit memo instead.",
    );
  }
}
