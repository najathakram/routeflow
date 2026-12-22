import { BadRequestException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import type { PrismaService } from "../prisma/prisma.service";
import { confirmInvoiceLed } from "../orders/delivered-line-facts";

/**
 * W-2587 G1: the plain invoice form never takes stock, so an invoice-led business may not bill a NEW product line on an
 * invoice with no order through it. An order-linked invoice is let through: once ISSUED its edit goes through the sale
 * translator; a DRAFT does not. Only the controller's create, edit and duplicate doors call this: repeating runs,
 * import and from-order do not.
 */
type Line = { productId?: string | null };
type Db = Pick<PrismaService, "forTenant" | "getTenantId" | "tenantFeatureConfig">;

const storedInvoice = (prisma: Db, id: string) =>
  prisma.forTenant().invoice.findUnique({
    where: { id },
    select: { orderId: true, items: { select: { productId: true } } },
  });

async function refuseWhenInvoiceLed(prisma: Db): Promise<void> {
  const tenantId = prisma.getTenantId();
  if (!tenantId || !(await confirmInvoiceLed(prisma, tenantId))) return;
  throw new BadRequestException({
    code: API_ERROR_CODES.INVOICE_PRODUCT_LINE_NEEDS_SALE,
    message: "Nothing was saved. Open New invoice to bill products, so your stock count goes down.",
  });
}

/** Create (no `invoiceId`) and edit: a product is new when the payload names it on more lines than are stored. */
export async function assertNoNewProductLines(
  prisma: Db,
  lines: Line[] | undefined,
  invoiceId?: string,
): Promise<void> {
  const sent = (lines ?? []).flatMap((l) => (l.productId ? [l.productId] : []));
  if (sent.length === 0) return;
  const stored = invoiceId ? await storedInvoice(prisma, invoiceId) : null;
  if (invoiceId && (!stored || stored.orderId)) return; // missing: the service answers 404
  const held = (stored?.items ?? []).map((i) => i.productId);
  const isNew = sent.some((productId) => {
    const at = held.indexOf(productId);
    if (at < 0) return true;
    held.splice(at, 1);
    return false;
  });
  if (isNew) await refuseWhenInvoiceLed(prisma);
}

/** Duplicate: every product line of the copy is new. */
export async function assertDuplicateTakesNoProducts(prisma: Db, invoiceId: string): Promise<void> {
  const stored = await storedInvoice(prisma, invoiceId);
  if (!stored || stored.orderId || !stored.items.some((i) => i.productId)) return;
  await refuseWhenInvoiceLed(prisma);
}
