import { ConflictException } from "@nestjs/common";
import { InvoiceStatus } from "@prisma/client";
import { INVOICE_EDIT_REFUSAL_MESSAGES, invoiceEditRefusal } from "../invoices/invoice-edit-policy";
import { carryProductCategoryLabels } from "../invoices/invoice-line-grouping";
import { LINE_NAME_PRODUCT_SELECT } from "../invoices/invoice-line-name";
import { issuedEditSwitchedOff } from "../invoices/issued-edit-permission";
import { splitKeptItems } from "../invoices/kept-invoice-lines";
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
  invoices?: { projectEditedInvoiceTotals(...args: any[]): Promise<any[]> },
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
  /** Would a colleague's save leave every issued invoice's rows and total as they are? Unknown counts as no. */
  const wouldStay = async (tx: any) => {
    const sent = await tx.invoice.findMany({
      where: { orderId, status: { notIn: [InvoiceStatus.DRAFT, InvoiceStatus.VOID] } },
      include: { items: { include: { product: { select: LINE_NAME_PRODUCT_SELECT } } } },
    });
    const scope = { resync: true, partials: false };
    const plans = (await invoices?.projectEditedInvoiceTotals(tx, orderId, scope)) ?? [];
    return sent.every((inv: any) => {
      const plan = plans.find((p) => p.invoiceId === inv.id);
      if (!plan?.lines || roundMoney(plan.projectedTotal) !== roundMoney(Number(inv.total)))
        return false;
      const rows = inv.items.filter((i: any) => i.orderItemId); // a hand-added fee row is kept as it is
      const lines = plan.lines.map(({ position: _, ...l }: any) => l); // where a line sits is not what it says
      const next = splitKeptItems(rows, carryProductCategoryLabels(lines, rows));
      return !next.create.length && !next.updates.length && next.keepIds.length === rows.length;
    });
  };
  const sentFee = async (tx: any) => {
    const rows = await tx.invoice.findMany({
      where: { orderId, status: { notIn: [InvoiceStatus.DRAFT, InvoiceStatus.VOID] } },
      select: { shippingFee: true },
    });
    return roundMoney(rows.reduce((n: number, r: any) => n + Number(r.shippingFee ?? 0), 0));
  };
  /** The order lines the issued invoices bill; by invoiced count where an issued line carries no link. */
  const sentLines = async (tx: any, heldItems: readonly any[]) => {
    const rows = await tx.invoiceItem.findMany({
      where: { invoice: { orderId, status: { notIn: [InvoiceStatus.DRAFT, InvoiceStatus.VOID] } } },
      select: { orderItemId: true },
    });
    const linked = rows.every((r: any) => r.orderItemId);
    const counted = heldItems.filter((l) => Number(l.invoicedQty) > 0).map((l) => l.id);
    return new Set<string>(linked ? rows.map((r: any) => r.orderItemId) : counted);
  };
  /** Do the lines in `on` (null: all) bill the same after the edit's writes? `words`: compare what they say too. */
  const billsTheSame = async (
    tx: any,
    heldItems: readonly any[],
    on: Set<string> | null,
    words: boolean,
  ) => {
    const after = await tx.orderItem.findMany(heldLinesOf(orderId));
    const bills = (rows: readonly any[]) =>
      billed(on ? rows.filter((l) => on.has(l.id)) : rows, words);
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
    isOff,
    /** For the in-transaction restatement: "drafts" = write no issued invoice. Asked before any payment rule. */
    async keeps(tx: any, heldItems: readonly any[]): Promise<false | "drafts"> {
      if (!(await isOff()) || !(await issued(tx))) return false;
      const on = await sentLines(tx, heldItems);
      if (!(await billsTheSame(tx, heldItems, on, false)) && !(await wouldStay(tx)))
        throw refusal();
      return "drafts";
    },
    async assertSentUnchanged(
      tx: any,
      heldItems: readonly any[],
      totalBefore: unknown,
      totalAfter: unknown,
      postDeliveryEdit: boolean,
      feeBefore: unknown,
      feeAfter: unknown,
    ): Promise<void> {
      const money = (v: unknown) => roundMoney(Number(v ?? 0));
      // Delivered, a changed fee is the drafts' to carry (or waits unbilled); only one below what was sent changes that.
      const fee = postDeliveryEdit ? money(feeAfter) - money(feeBefore) : 0;
      if (fee < 0 && (await isOff()) && money(feeAfter) < (await sentFee(tx))) throw refusal();
      // Partly invoiced: only the billed lines are on the invoice, and the order's total is not its total.
      const part = shouldSkipInPlaceResync(heldItems);
      if (postDeliveryEdit && part) return; // the invoices are left as they are (`keepsPart` where they are not)
      if (!(await isOff())) return;
      const mirror = !postDeliveryEdit && (await depositMirror(tx));
      const reached = postDeliveryEdit
        ? await issued(tx)
        : mirror || (await selectEditRevertedInvoices(tx, orderId)).length > 0;
      if (!reached) return;
      // Delivered: only what the issued invoices bill counts. Before delivery a deposit invoice takes every line.
      const sent = postDeliveryEdit ? await sentLines(tx, heldItems) : null;
      const counted = new Set(heldItems.filter((l) => Number(l.invoicedQty) > 0).map((l) => l.id));
      const on = sent ?? (part && !mirror ? (counted as Set<string>) : null);
      const only = !!on && heldItems.some((l) => l.status !== "CANCELLED" && !on.has(l.id));
      const sameTotal = only || money(money(totalAfter) - fee) === money(totalBefore);
      // Delivered, the sent invoice is not restated, so a note cannot reach it; before delivery it can.
      if (sameTotal && (await billsTheSame(tx, heldItems, on, !postDeliveryEdit))) return;
      if (postDeliveryEdit && (await wouldStay(tx))) return;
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

/** What the lines bill (`words`: and say), in no order: a save that only restates them leaves this as it was. */
const billed = (lines: readonly any[], words: boolean): string =>
  lines
    .filter((l) => l.status !== "CANCELLED")
    .map((l) => {
      const said = words ? [l.notes, l.unitLabel] : [];
      return [
        l.productId,
        l.name,
        Number(l.qty),
        l.boxes ?? 0,
        l.pieces ?? 0,
        Number(l.unitPrice),
        ...said,
      ].join();
    })
    .sort()
    .join(";");
