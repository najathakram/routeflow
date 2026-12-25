import { ConflictException } from "@nestjs/common";
import type { SavedWithoutInvoice } from "@routeflow/types";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { deliveredBasisByLine } from "./delivered-basis-by-line";
import { remainingToBill } from "./remaining-to-bill";

/**
 * W-2934: the attempt lost the order's lines. When that is because somebody else billed them, the SAME 409 names the
 * invoice that exists instead of saying nothing was billed. Reads only: no second try. Any other reason (or a failed
 * read) keeps the refusal as it was.
 */
export async function billedMeanwhile(
  db: any,
  read: {
    id: string;
    orderNumber?: string | null;
    lineItems: Array<{ id: string; invoicedQty?: unknown }>;
  },
  err: unknown,
): Promise<unknown> {
  if (!(err instanceof ConflictException)) return err;
  const body = err.getResponse() as { code?: string };
  if (body.code !== API_ERROR_CODES.ORDER_LINE_CHANGED) return err;
  try {
    const lines: any[] = await db.orderItem.findMany({
      where: { orderId: read.id, status: { not: "CANCELLED" } },
    });
    const before = new Map(read.lineItems.map((li) => [li.id, Number(li.invoicedQty)]));
    if (!lines.some((li) => Number(li.invoicedQty) > (before.get(li.id) ?? 0))) return err;
    const invoice = await db.invoice.findFirst({
      where: { orderId: read.id, status: { notIn: ["VOID", "WRITTEN_OFF"] } },
      orderBy: { createdAt: "asc" },
      select: { id: true, invoiceNumber: true },
    });
    if (!invoice) return err;
    const basis = await deliveredBasisByLine(db, read.id);
    const fact: SavedWithoutInvoice = {
      saved: { orderId: read.id, orderNumber: read.orderNumber ?? null },
      missing: lines.some((li) => remainingToBill(li, basis, "evidence") > 0.001)
        ? "rest"
        : "nothing",
      invoice: { id: invoice.id, number: invoice.invoiceNumber },
    };
    Object.assign(body, fact, {
      invoiceId: invoice.id,
      message: `Invoice ${invoice.invoiceNumber} was already made for this order.`,
    });
  } catch {
    return err;
  }
  return err;
}
