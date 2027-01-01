import { InvoiceStatus } from "@prisma/client";
import { invoiceCreateFingerprint } from "./invoice-create-replay";
import { configReaderOf, seedLineGrouping } from "./invoice-line-grouping";
import type { splitPaidBack } from "./invoice-edit-figures";
import { afterIssuedEditInTx, INCLUDE, type IssuedEditDeps } from "./issued-invoice-edit";
import type { IssuedEditCtx } from "./locked-invoice-edit";

/** The added goods' invoice id: one per invoice, person and body, so the same save can only ever make one. */
const goodsIdOf = (id: string, dto: object, by?: { sub?: string }) => {
  const hash = invoiceCreateFingerprint({ id, dto, by: by?.sub });
  return hash.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*/, "$1-$2-$3-$4-$5");
};
const SAID = { id: true, invoiceNumber: true, total: true };

/** On `InvoicesService.update`: a save whose answer was lost, sent again, gets the invoice the first one made. */
export function onceForGoods(_: object, _name: string, method: PropertyDescriptor) {
  const save = method.value;
  method.value = async function (this: { prisma: any }, ...sent: any[]) {
    try {
      return await save.apply(this, sent);
    } catch (e) {
      if ((e as any)?.status < 409) throw e; // the request itself is wrong: nothing to look up
      const db = this.prisma.forTenant();
      const goodsId = goodsIdOf(sent[0], sent[1], sent[2]);
      const made = await db.invoice.findUnique({ where: { id: goodsId }, select: SAID });
      if (made?.id !== goodsId) throw e;
      const now = await db.invoice.findUnique({ where: { id: sent[0] }, include: INCLUDE });
      return { ...now, goodsInvoice: { ...made, total: Number(made.total) } };
    }
  };
}

/**
 * W-3415: the second half of `splitPaidBack`, right after the edit's write. The added rows move, ids and all, to an ordinary
 * invoice of the same customer, dates and terms: no order, no mark, no mail. The ledger, commission and history are written
 * here for the new invoice and by the caller for the old one. Returns the id of the invoice the added lines are on.
 */
export async function moveGoodsInTx(
  deps: IssuedEditDeps & {
    number: (tx: any) => Promise<string>;
    ledger: (invoiceId: string, orderId: any, rows: any[], tx: any) => Promise<unknown>;
  },
  tx: any,
  saved: any,
  edit: IssuedEditCtx,
  split: ReturnType<typeof splitPaidBack>,
): Promise<string> {
  if (!split) return saved.id;
  const { keep, goods } = split;
  const isKept = (r: any) => keep.includes(r.id);
  let on = saved;
  if (goods) {
    const issued = edit.mode === "ISSUED";
    on = await tx.invoice.create({
      data: {
        id: goodsIdOf(saved.id, edit.dto, edit.actor),
        invoiceNumber: await deps.number(tx),
        createdAt: goods.createdAt,
        customerId: saved.customerId,
        status: issued ? InvoiceStatus.SENT : InvoiceStatus.DRAFT,
        sentAt: issued ? new Date() : null,
        issueDate: saved.issueDate,
        dueDate: saved.dueDate,
        paymentTermsLabel: saved.paymentTermsLabel,
        terms: saved.terms,
        billTo: saved.billTo ?? undefined,
        shipTo: saved.shipTo ?? undefined,
        subtotal: goods.subtotal,
        taxAmount: goods.tax,
        discount: goods.discount,
        shippingFee: goods.shipping,
        total: goods.total,
        lineGrouping: await seedLineGrouping(configReaderOf(tx, edit.tenantId)),
      },
    });
  }
  const rows = saved.items.filter((r: any) => !isKept(r));
  const moved = { invoiceId: on.id, systemKind: null }; // a pay-out line turned into goods is no longer a fee line
  const ids = rows.map((r: any) => r.id);
  await tx.invoiceItem.updateMany({ where: { id: { in: ids } }, data: moved });
  for (const r of rows) Object.assign(r, moved);
  if (!goods) return on.id;

  saved.items = saved.items.filter(isKept);
  if (rows.length) await deps.ledger(on.id, null, rows, tx);
  const nothing = { ...on, subtotal: 0, taxAmount: 0, discount: 0, shippingFee: 0, total: 0 };
  const before = { invoice: nothing, storedRows: [], payments: [], isTaxExempt: false };
  const after = { ...on, items: rows };
  await afterIssuedEditInTx(deps, tx, before, after, edit, { money: true, unsent: true });
  saved.goodsInvoice = { id: on.id, invoiceNumber: on.invoiceNumber, total: goods.total };
  return on.id;
}
