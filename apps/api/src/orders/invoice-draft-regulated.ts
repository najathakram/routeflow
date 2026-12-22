import { BadRequestException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";

/**
 * W-2627: a sale with a tracked-category product is never SAVED as a draft. The draft books its excise ledger rows on the
 * day it is saved and the finalize writes none, so it is issued now (400, before any write). The recurring run calls
 * `draftInvoiceFirstSale` itself and does not pass here.
 */
export async function assertSaleDraftNotRegulated(
  prisma: { forTenant(): any },
  items: ReadonlyArray<{ productId?: string | null }> | undefined,
): Promise<void> {
  const ids = (items ?? []).flatMap((i) => (i.productId ? [i.productId] : []));
  if (ids.length === 0) return;
  const regulated = await prisma.forTenant().product.count({
    where: { id: { in: ids }, trackedCategoryId: { not: null } },
  });
  if (regulated > 0)
    throw new BadRequestException({
      code: API_ERROR_CODES.REGULATED_SALE_ISSUES_NOW,
      message: "A regulated sale is issued now.",
    });
}
