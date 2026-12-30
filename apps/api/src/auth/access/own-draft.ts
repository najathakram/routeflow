import type { PrismaService } from "../../prisma/prisma.service";
import { readInvoiceLedStrict } from "../../invoices/invoice-led";
import { beganAsInvoiceFirstDraft } from "../../orders/invoice-first-origin";
import type { JwtPayload } from "../jwt-payload.interface";

export type OwnDraft = NonNullable<Awaited<ReturnType<typeof readDraft>>>;

const readDraft = (db: ReturnType<PrismaService["forTenant"]>, id: string) =>
  db.invoice.findFirst({
    where: { id, status: "DRAFT", order: { status: "DRAFT" } },
    select: {
      orderId: true,
      issueDate: true,
      discount: true,
      shippingFee: true,
      items: {
        select: { id: true, productId: true, qty: true, unitPrice: true, discount: true, lineDiscount: true, taxRate: true, promoFreeUnits: true, unitsPerBox: true }, // prettier-ignore
      },
    },
  });

/**
 * W-3531: the invoice, when it is a draft sale this person saved in an invoice-first business and nobody finished it; the one
 * answer behind `PATCH /invoices/:id` and `editableByMe`. Null for anything else, and for a read that fails. The save itself
 * asks again under the sale's lock.
 */
export async function ownSavedDraft(
  prisma: PrismaService,
  { sub, tenantId }: JwtPayload,
  id: string,
): Promise<OwnDraft | null> {
  try {
    const db = prisma.forTenant();
    const draft = await readDraft(db, id);
    if (!draft?.orderId || !(await readInvoiceLedStrict(prisma, tenantId!))) return null;
    return (await beganAsInvoiceFirstDraft(db, { id: draft.orderId }, sub, true)) ? draft : null;
  } catch {
    return null;
  }
}
