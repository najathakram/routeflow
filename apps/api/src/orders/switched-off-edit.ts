import { InvoiceStatus } from "@prisma/client";
import { invoiceEditRefusal } from "../invoices/invoice-edit-policy";
import { issuedEditSwitchedOff } from "../invoices/issued-edit-permission";
import { selectEditRevertedInvoices } from "../invoices/order-edit-revert-set";
import { roundMoney } from "@routeflow/pricing";
import { shouldSkipInPlaceResync } from "./merge-idempotency";
import { heldLinesOf } from "./order-edit-restrictions";

/**
 * W-2915 (owner 12-26): "Change sent invoices" switched off for a person counts on the order page too. Their order edit
 * saves unless it would change a sent invoice; asked in the edit's own transaction, so a refusal rolls all of it back.
 */
export function switchedOffOrderEdit(
  prisma: Parameters<typeof issuedEditSwitchedOff>[0],
  user: Parameters<typeof issuedEditSwitchedOff>[1],
  orderId: string,
) {
  let off: Promise<boolean> | undefined;
  const isOff = () => (off ??= issuedEditSwitchedOff(prisma, user, prisma.getTenantId()));
  const refusal = () => invoiceEditRefusal({ reason: "NOT_ADMIN", orderId, orderNumber: null });
  return {
    /** The revert of a sent invoice to draft is itself a change of it: not run for a switched-off person. */
    async revert(tx: any, run: () => Promise<unknown>): Promise<void> {
      if ((await selectEditRevertedInvoices(tx, orderId)).length > 0 && (await isOff())) return;
      await run();
    },
    /** For a door that always adds or removes (the at-stop approval): call before its revert. */
    async assertNothingToRevert(tx: any): Promise<void> {
      if ((await selectEditRevertedInvoices(tx, orderId)).length > 0 && (await isOff()))
        throw refusal();
    },
    /** Call after the edit's line and total writes. */
    async assertSentUnchanged(
      tx: any,
      p: {
        heldItems: readonly any[];
        totalBefore: unknown;
        totalAfter: unknown;
        postDeliveryEdit: boolean;
        skipInPlaceResync: boolean;
      },
    ): Promise<void> {
      if (p.postDeliveryEdit && p.skipInPlaceResync) return; // the invoices are left as they are
      const reached = p.postDeliveryEdit
        ? await tx.invoice.findFirst({
            where: { orderId, status: { notIn: [InvoiceStatus.DRAFT, InvoiceStatus.VOID] } },
            select: { id: true },
          })
        : (await selectEditRevertedInvoices(tx, orderId))[0];
      if (!reached || !(await isOff())) return;
      const after = await tx.orderItem.findMany(heldLinesOf(orderId));
      // Partly invoiced: only the billed lines are on the invoice, and the order's total is not its total.
      const part = shouldSkipInPlaceResync(p.heldItems);
      const on = new Set(p.heldItems.filter((l) => Number(l.invoicedQty) > 0).map((l) => l.id));
      const bills = (rows: readonly any[]) =>
        billed(part ? rows.filter((l) => on.has(l.id)) : rows);
      const money = (v: unknown) => roundMoney(Number(v ?? 0));
      if (
        bills(after) === bills(p.heldItems) &&
        (part || money(p.totalAfter) === money(p.totalBefore))
      )
        return;
      throw refusal();
    },
  };
}

/** What the lines bill, in no order: a save that only restates them leaves this as it was. */
const billed = (lines: readonly any[]): string =>
  lines
    .filter((l) => l.status !== "CANCELLED")
    .map((l) =>
      [l.productId, Number(l.qty), l.boxes ?? 0, l.pieces ?? 0, Number(l.unitPrice)].join(),
    )
    .sort()
    .join(";");
