import { ConflictException } from "@nestjs/common";
import type { SavedWithoutInvoice } from "@routeflow/types";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { deliveredBasisByLine } from "./delivered-basis-by-line";
import { remainingToBill } from "./remaining-to-bill";
import { withKeptOrder } from "./send-after-commit";

/** The look runs while the database may be busy: it gives up rather than hold the answer. */
const LOOK_MS = 2000;

/**
 * W-2934: what the order's invoices really are, for an answer about a step that did not finish. Never throws: a look
 * that fails or takes too long claims nothing ("unchecked"). `invoiceId` is the newest one, for the link.
 */
export async function lookForInvoice(
  db: any,
  order: { id: string; orderNumber?: string | null },
  status?: SavedWithoutInvoice["saved"]["status"],
): Promise<SavedWithoutInvoice & { invoiceId?: string }> {
  const saved = { orderId: order.id, orderNumber: order.orderNumber ?? null, status };
  const look = async (): Promise<SavedWithoutInvoice & { invoiceId?: string }> => {
    if (order.orderNumber === undefined) {
      const row = await db.order.findFirst({
        where: { id: order.id },
        select: { orderNumber: true },
      });
      saved.orderNumber = row?.orderNumber ?? null;
    }
    const all: Array<{ id: string; invoiceNumber: string; status?: string }> =
      await db.invoice.findMany({
        where: { orderId: order.id },
        orderBy: { createdAt: "asc" },
        select: { id: true, invoiceNumber: true, status: true },
      });
    const rows = all.filter((inv) => inv.status !== "VOID" && inv.status !== "WRITTEN_OFF");
    // only dead invoices: the order page draws no Generate button then, so no claim either way
    if (!rows.length) return { saved, missing: all.length ? "unchecked" : "invoice" };
    const lines: any[] = await db.orderItem.findMany({
      where: { orderId: order.id, status: { not: "CANCELLED" } },
    });
    const basis = await deliveredBasisByLine(db, order.id);
    return {
      saved,
      missing: lines.some((li) => remainingToBill(li, basis, "evidence") > 0.001)
        ? "rest"
        : "nothing",
      invoices: rows.map((r) => ({ id: r.id, number: r.invoiceNumber })),
      invoiceId: rows[rows.length - 1].id,
    };
  };
  let timer: NodeJS.Timeout | undefined;
  const tooLong = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("invoice look timed out")), LOOK_MS);
  });
  return Promise.race([look(), tooLong])
    .catch((): SavedWithoutInvoice => ({ saved, missing: "unchecked" }))
    .finally(() => clearTimeout(timer));
}

/**
 * W-2934: the attempt lost the order's lines. When that is because somebody else billed them, the SAME 409 names what
 * exists instead of saying nothing was billed. Reads only: no second try. Any other reason keeps the refusal as it was.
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
  const lines: Array<{ id: string; invoicedQty?: unknown }> = await db.orderItem
    .findMany({ where: { orderId: read.id, status: { not: "CANCELLED" } } })
    .catch(() => []);
  const before = new Map(read.lineItems.map((li) => [li.id, Number(li.invoicedQty)]));
  if (!lines.some((li) => Number(li.invoicedQty) > (before.get(li.id) ?? 0))) return err;
  const found = await lookForInvoice(db, read);
  if (found.missing === "nothing" || found.missing === "rest")
    Object.assign(body, found, { message: "An invoice was already made for this order." });
  return err;
}

/** createSale's delivery stamp failed after the order committed: the answer keeps the order. A replay's error passes. */
export async function keptStampFailure(
  db: any,
  err: unknown,
  order: { id: string; orderNumber?: string | null },
  replay: boolean,
): Promise<never> {
  if (replay) throw err;
  const fact = await lookForInvoice(db, order);
  throw withKeptOrder(err, order.id, { fact }, "delivery stamp");
}
