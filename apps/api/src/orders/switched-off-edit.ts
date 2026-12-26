import { ConflictException } from "@nestjs/common";
import { InvoiceStatus } from "@prisma/client";
import { INVOICE_EDIT_REFUSAL_MESSAGES, invoiceEditRefusal } from "../invoices/invoice-edit-policy";
import { issuedEditSwitchedOff } from "../invoices/issued-edit-permission";
import { selectEditRevertedInvoices } from "../invoices/order-edit-revert-set";
import { soleDraftTarget } from "../invoices/order-draft-plan";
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
  /** A sent deposit invoice stays sent but is rewritten after the commit (`soleDraftTarget`): it counts too. */
  const depositMirror = async (tx: any) =>
    !!(await soleDraftTarget(tx, orderId, null))?.isDepositMirror;
  const issued = async (tx: any) =>
    !!(await tx.invoice.findFirst({
      where: { orderId, status: { notIn: [InvoiceStatus.DRAFT, InvoiceStatus.VOID] } },
      select: { id: true },
    }));
  /** Do the lines bill the same after the edit's writes? `only`: judge just the lines already on the invoice. */
  const billsTheSame = async (tx: any, heldItems: readonly any[], only: boolean) => {
    const after = await tx.orderItem.findMany(heldLinesOf(orderId));
    const on = new Set(heldItems.filter((l) => Number(l.invoicedQty) > 0).map((l) => l.id));
    const bills = (rows: readonly any[]) => billed(only ? rows.filter((l) => on.has(l.id)) : rows);
    return bills(after) === bills(heldItems);
  };
  return {
    /** The revert of a sent invoice to draft is itself a change of it: not run for a switched-off person. */
    async revert(tx: any, run: () => Promise<unknown>): Promise<void> {
      if ((await isOff()) && (await selectEditRevertedInvoices(tx, orderId)).length > 0) return;
      await run();
    },
    /** For a door that always adds or removes (the at-stop approval): call before its revert. */
    async assertNothingToRevert(tx: any): Promise<void> {
      if (!(await isOff())) return;
      const reverts = (await selectEditRevertedInvoices(tx, orderId)).length > 0;
      if (!reverts && !(await depositMirror(tx))) return;
      // Its own sentence: here the way out is that someone else approves; the request stays open.
      throw new ConflictException({
        ...(refusal().getResponse() as object),
        message: AT_STOP_REFUSAL,
      });
    },
    /** Partly invoiced where the invoice leads: billed lines the same leaves the sent invoice (true), else refused. */
    async keepsPart(tx: any, heldItems: readonly any[]) {
      if (!shouldSkipInPlaceResync(heldItems)) return false;
      if (!(await isOff()) || !(await issued(tx))) return false;
      if (!(await billsTheSame(tx, heldItems, true))) throw refusal();
      return true;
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
      if (postDeliveryEdit && part) return; // the invoices are left as they are (`keepsPart` where they are not)
      if (!(await isOff())) return;
      const mirror = !postDeliveryEdit && (await depositMirror(tx));
      const reached = postDeliveryEdit
        ? await issued(tx)
        : mirror || (await selectEditRevertedInvoices(tx, orderId)).length > 0;
      if (!reached) return;
      const only = part && !mirror; // a deposit invoice is rebuilt from every live line
      const money = (v: unknown) => roundMoney(Number(v ?? 0));
      const sameTotal = only || money(totalAfter) === money(totalBefore);
      if (sameTotal && (await billsTheSame(tx, heldItems, only))) return;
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

/** W-2915: a bulk price change is judged whole, before its first write: nothing is saved when one sent invoice would change. */
export function assertBulkRepriceAllowed(
  off: boolean,
  plans: ReadonlyArray<{
    inv: { status: string; items: ReadonlyArray<{ id: string; unitPrice: unknown }> };
    localMap: ReadonlyMap<string, number>;
  }>,
): void {
  if (!off) return;
  const reaches = plans.some(
    ({ inv, localMap }) =>
      inv.status !== InvoiceStatus.DRAFT &&
      inv.items.some((i) => localMap.has(i.id) && Number(i.unitPrice) !== localMap.get(i.id)),
  );
  if (!reaches) return;
  throw new ConflictException({
    ...(invoiceEditRefusal({ reason: "NOT_ADMIN" }).getResponse() as object),
    message: `Nothing was changed: some of these invoices were already sent. ${INVOICE_EDIT_REFUSAL_MESSAGES.NOT_ADMIN}`,
  });
}

/** What the lines bill, in no order: a save that only restates them leaves this as it was. */
const billed = (lines: readonly any[]): string =>
  lines
    .filter((l) => l.status !== "CANCELLED")
    .map((l) =>
      [l.productId, l.name, Number(l.qty), l.boxes ?? 0, l.pieces ?? 0, Number(l.unitPrice)].join(),
    )
    .sort()
    .join(";");
