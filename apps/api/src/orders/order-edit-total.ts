import { ServiceUnavailableException } from "@nestjs/common";
import type { OrderEditTotal } from "@routeflow/types";
import { UserRole } from "@prisma/client";
import { countedDiscount, sumSignedMoney } from "@routeflow/pricing";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { AfterCommit } from "../common/after-commit";
import { LOCK_UNAVAILABLE_BODY } from "../common/lock-conflict.filter";
import type { InvoicesService } from "../invoices/invoices.service";
import type { EditAsk } from "./correction-void-draft";
import type { UpdateOrderItemsDto } from "./dto/update-order-items.dto";
import { EditDryRun } from "./edit-dry-run";
import { sortOrderLines, type RankableLine } from "./line-position";
import { syncInvoicesAfterEdit } from "./order-edit-invoice-sync";
import type { notesOnly } from "./note-alone";
import type { OrdersService } from "./orders.service";

/**
 * W-3683: "what would this edit cost?" is answered by the Save itself. The edit runs with `askOnly` up to where it would
 * commit, the invoice step that follows a commit runs on the same transaction (it can settle a cent onto the order), the
 * stored figures are read, and the answer is thrown so that everything rolls back.
 */

/** The two routes' own limit: a page asks after every pause in typing. */
export const ASK_THROTTLE = { default: { ttl: 60_000, limit: 600 } };

type StoredLine = RankableLine &
  Record<"qty" | "unitPrice" | "subtotal" | "categoryTaxAmount", unknown> & {
    status: string;
    productId: string | null;
    promoFreeUnits: number | null;
  };
type StoredOrder = Record<"subtotal" | "tax" | "shippingFee" | "total", unknown> & {
  discountAmount: unknown;
  lineItems: StoredLine[];
};

/** Field by field: a cost or a name never reaches the answer. */
export function totalOf(order: StoredOrder): OrderEditTotal {
  const live = sortOrderLines(order.lineItems.filter((l) => l.status !== "CANCELLED"));
  return {
    subtotal: Number(order.subtotal),
    tax: Number(order.tax),
    categoryTax: sumSignedMoney(live.map((l) => Number(l.categoryTaxAmount ?? 0))),
    shippingFee: Number(order.shippingFee ?? 0),
    discount: countedDiscount(Number(order.discountAmount ?? 0), Number(order.subtotal)),
    total: Number(order.total),
    lines: live.map((l) => ({
      id: l.id,
      productId: l.productId,
      qty: Number(l.qty),
      freeUnits: l.promoFreeUnits ?? 0,
      unitPrice: Number(l.unitPrice),
      subtotal: Number(l.subtotal),
    })),
  };
}

const answer = async (tx: any, orderId: string): Promise<never> => {
  const order = await tx.order.findUniqueOrThrow({
    where: { id: orderId },
    include: { lineItems: true },
  });
  throw new EditDryRun(totalOf(order));
};

const staff = (user: JwtPayload) =>
  user.role === UserRole.OPERATOR || user.role === UserRole.TENANT_ADMIN;

/** The invoice step that follows a commit, on the edit's own transaction. `after` is never flushed: nothing is sent. */
async function followInvoices(
  tx: any,
  invoices: InvoicesService,
  orderId: string,
  routing: Parameters<typeof syncInvoicesAfterEdit>[2],
  user: JwtPayload,
): Promise<void> {
  const after = new AfterCommit();
  const onTx: Pick<
    InvoicesService,
    "resyncOrderInvoicesForEdit" | "reconcileOrderDraftInvoice" | "followPartialPrices"
  > = {
    resyncOrderInvoicesForEdit: (id, unbilled, _tx, _after, actor) =>
      invoices.resyncOrderInvoicesForEdit(id, unbilled, tx, after, actor),
    reconcileOrderDraftInvoice: (id, opts) =>
      invoices.reconcileOrderDraftInvoice(id, { ...opts, tx, after }),
    followPartialPrices: (id, _tx, drop, unbilled, only) =>
      invoices.followPartialPrices(id, tx, drop, unbilled, only),
  };
  await syncInvoicesAfterEdit(
    onTx as InvoicesService,
    orderId,
    routing,
    user.sub ?? null,
    staff(user),
    { db: tx, logger: { error: () => undefined }, tenantId: user.tenantId }, // nothing was saved: no "was saved but" log
  );
}

/**
 * At most three asks at a time per process, first come first served. A limit on load, not a lock on data: an ask holds a
 * connection and may need a second, and ten at once held the whole pool, Saves included. A Save never takes a place.
 */
let freePlaces = 3;
const waiting: (() => void)[] = [];
async function inPlace<T>(work: () => Promise<T>): Promise<T> {
  if (freePlaces > 0) freePlaces--;
  else
    await new Promise<void>((resolve, reject) => {
      const start = () => (clearTimeout(timer), resolve());
      const timer = setTimeout(() => {
        waiting.splice(waiting.indexOf(start), 1);
        reject(new ServiceUnavailableException(LOCK_UNAVAILABLE_BODY));
      }, 4_000);
      waiting.push(start);
    });
  try {
    return await work();
  } finally {
    const next = waiting.shift(); // the place goes straight on: a newcomer can't slip in between
    if (next) next();
    else freePlaces++;
  }
}

/**
 * Both routes. A return and another dry run have no place in a total. `notes`: the office route's save falls back to
 * saving notes alone when money on the invoice refuses the edit, so its ask does too.
 */
export async function askEditTotal(
  orders: Pick<OrdersService, "updateOrderItems" | "saveNotesAlone" | "invoicesService">,
  orderId: string,
  dto: UpdateOrderItemsDto,
  user: JwtPayload,
  notes?: ReturnType<typeof notesOnly>,
): Promise<OrderEditTotal> {
  // W-3803: the page names a typed return with `previewReturn` alone: its goods change no total, but a price beside it counts
  const besideReturn = staff(user) && dto.previewReturn === true && !dto.inlineReturn;
  delete dto.inlineReturn;
  delete dto.previewReturn;
  if (dto.invoiceUpdate?.dryRun) delete dto.invoiceUpdate;
  // the sent-invoice question is the save's to ask; a customer is never asked it, and their edit takes no such field
  if (user.role === UserRole.CUSTOMER) delete dto.ackSentRevert;
  else dto.ackSentRevert = true;
  const askOnly: EditAsk = {
    timeout: 5_000,
    ...(besideReturn && { besideReturn }),
    stop: async (tx, routing) => {
      await followInvoices(tx, orders.invoicesService, orderId, routing, user);
      return answer(tx, orderId);
    },
  };
  const run = async () => {
    try {
      return await orders.updateOrderItems(orderId, dto, user, {
        buyerLineIds: user.role === UserRole.CUSTOMER,
        askOnly,
        ...(notes && { keepSent: true }),
      });
    } catch (refusal) {
      if (refusal instanceof EditDryRun || !notes) throw refusal;
      const stop = (tx: any) => answer(tx, orderId);
      return orders.saveNotesAlone({ orderId, sent: notes, user, refusal, stop });
    }
  };
  try {
    // resolves only when the edit has nothing to do: the order as it stands is the answer
    return totalOf((await inPlace(run)) as unknown as StoredOrder);
  } catch (e) {
    if (e instanceof EditDryRun) return e.result as OrderEditTotal;
    throw e;
  }
}
