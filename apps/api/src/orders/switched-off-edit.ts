import { ConflictException } from "@nestjs/common";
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
  deps: {
    prisma: Parameters<typeof issuedEditSwitchedOff>[0];
    invoicesService?: {
      revertLinkedInvoicesForOrderEdit(id: string, tx: any, opts: any): Promise<unknown>;
    };
  },
  user: Parameters<typeof issuedEditSwitchedOff>[1],
  orderId: string,
) {
  const { prisma } = deps;
  let off: Promise<boolean> | undefined;
  const isOff = () => (off ??= issuedEditSwitchedOff(prisma, user, prisma.getTenantId()));
  const refusal = () => invoiceEditRefusal({ reason: "NOT_ADMIN", orderId, orderNumber: null });
  return {
    /** The revert of a sent invoice to draft is itself a change of it: not run for a switched-off person. */
    async revert(tx: any, opts: unknown): Promise<void> {
      if ((await selectEditRevertedInvoices(tx, orderId)).length > 0 && (await isOff())) return;
      await deps.invoicesService!.revertLinkedInvoicesForOrderEdit(orderId, tx, opts);
    },
    /** For a door that always adds or removes (the at-stop approval): call before its revert. */
    async assertNothingToRevert(tx: any): Promise<void> {
      if ((await selectEditRevertedInvoices(tx, orderId)).length === 0 || !(await isOff())) return;
      // Its own sentence: here the way out is that someone else approves; the request stays open.
      throw new ConflictException({
        ...(refusal().getResponse() as object),
        message: AT_STOP_REFUSAL,
      });
    },
    /** Call after the edit's line and total writes. */
    async assertSentUnchanged(
      tx: any,
      heldItems: readonly any[],
      totalBefore: unknown,
      totalAfter: unknown,
      postDeliveryEdit: boolean,
    ): Promise<void> {
      // Partly invoiced: only the billed lines are on the invoice, and the order's total is not its total.
      const part = shouldSkipInPlaceResync(heldItems);
      if (postDeliveryEdit && part) return; // the invoices are left as they are
      const reached = postDeliveryEdit
        ? await tx.invoice.findFirst({
            where: { orderId, status: { notIn: [InvoiceStatus.DRAFT, InvoiceStatus.VOID] } },
            select: { id: true },
          })
        : (await selectEditRevertedInvoices(tx, orderId))[0];
      if (!reached || !(await isOff())) return;
      const after = await tx.orderItem.findMany(heldLinesOf(orderId));
      const on = new Set(heldItems.filter((l) => Number(l.invoicedQty) > 0).map((l) => l.id));
      const bills = (rows: readonly any[]) =>
        billed(part ? rows.filter((l) => on.has(l.id)) : rows);
      const money = (v: unknown) => roundMoney(Number(v ?? 0));
      if (bills(after) === bills(heldItems) && (part || money(totalAfter) === money(totalBefore)))
        return;
      throw refusal();
    },
  };
}

const AT_STOP_REFUSAL =
  "Approving this changes a sent invoice, and you can't change sent invoices. Ask an admin or a colleague who can to approve it.";

/** W-2915: a bulk price change by a switched-off person leaves a sent invoice alone. */
export function assertRepriceAllowed(off: boolean, status: string, changedLines: number): void {
  if (off && status !== InvoiceStatus.DRAFT && changedLines > 0)
    throw invoiceEditRefusal({ reason: "NOT_ADMIN" });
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
