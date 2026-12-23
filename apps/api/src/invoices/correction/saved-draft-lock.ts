import { ConflictException } from "@nestjs/common";
import { InvoiceStatus, OrderStatus } from "@prisma/client";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import { underKey } from "../../orders/invoice-first-sale";
import { readIssuableSale, type IssuableInvoice } from "../../orders/invoice-issue-offer";
import type { PrismaService } from "../../prisma/prisma.service";
import type { UpdateInvoiceDto } from "../dto/update-invoice.dto";

/**
 * W-2672: the line save of an issuable sale (a saved draft) takes its turn on the sale lock, so it never runs beside the
 * issue of that sale. Whatever the wait changed is refused, nothing written. Any other save runs as before. The lock is
 * the finalize's own and stays outermost; a save with no lines (the details alone) never takes it.
 */
export async function underSaleLock<T>(
  prisma: Pick<PrismaService, "forTenant" | "getTenantId">,
  inv: Record<string, any>,
  dto: UpdateInvoiceDto,
  run: () => Promise<T>,
): Promise<T> {
  if (!dto.items || inv.status !== InvoiceStatus.DRAFT) return run();
  const db = prisma.forTenant();
  const sale = await readIssuableSale(db, inv as IssuableInvoice);
  if (!sale) return run();
  const statusNow = async () =>
    (await db.order.findUnique({ where: { id: inv.orderId }, select: { status: true } }))?.status; // discount-source: exempt (status only)
  const before = await statusNow();
  return underKey(prisma.getTenantId() ?? null, sale.key, async () => {
    const invoice = await db.invoice.findUnique({
      where: { id: inv.id },
      select: { status: true },
    });
    const moved = before === OrderStatus.DRAFT && (await statusNow()) !== OrderStatus.DRAFT;
    if (moved || invoice?.status !== InvoiceStatus.DRAFT)
      throw new ConflictException({
        code: API_ERROR_CODES.ORDER_CHANGED_DURING_EDIT,
        message: invoice ? "This invoice was issued." : "This invoice was deleted.",
      });
    return run();
  });
}
