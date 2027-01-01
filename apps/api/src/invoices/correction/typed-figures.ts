import { roundMoney } from "@routeflow/pricing";
import type { OverpayJudgeScope } from "../../orders/edit-overpay-judge";
import type { UpdateInvoiceDto } from "../dto/update-invoice.dto";
import { assertInvoiceCurrent } from "../invoice-current";
import type { InvoicesService } from "../invoices.service";
import type { SaleRevisionInput } from "./sale-revision";

/** W-3150: the discount and the shipping a person typed on one invoice of a sale. An absent one was left alone. */
export interface TypedFigures {
  invoiceId: string;
  discount?: number;
  shippingFee?: number;
  /** What it changes of the order's own: what each of the sale's live invoices has, together. */
  order: OrderFigures;
  /** The order's own as read before its lock. */
  was: OrderFigures;
}
type OrderFigures = { discountAmount?: unknown; shippingFee?: unknown };

type Figures = { discount?: unknown; shippingFee?: unknown };
const money = (v: unknown) => roundMoney(Number(v ?? 0));

/** Undefined: neither changed. */
export function typedFiguresOf(
  inv: Record<string, any>,
  dto: UpdateInvoiceDto,
  live: ReadonlyArray<{ id: string } & Figures>,
  was: OrderFigures = {},
): TypedFigures | undefined {
  const typed = (key: keyof Figures) =>
    dto[key] != null && money(dto[key]) !== money(inv[key]) ? money(dto[key]) : undefined;
  const all = (key: keyof Figures) =>
    roundMoney(
      live.reduce((n, i) => n + ((i.id === inv.id ? typed(key) : undefined) ?? money(i[key])), 0),
    );
  const [discount, shippingFee] = [typed("discount"), typed("shippingFee")];
  if (discount === undefined && shippingFee === undefined) return undefined;
  // A figure nobody typed follows the invoices only when they have one; it never takes away the order's own. That is the
  // discount (a draft keeps its own to itself): the order page sets the shipping, and its invoice may still be behind.
  const order = {
    discountAmount: all("discount") || (discount === undefined ? undefined : 0),
    shippingFee: shippingFee === undefined ? undefined : all("shippingFee"),
  };
  return { invoiceId: inv.id, discount, shippingFee, order, was };
}

/**
 * What an order edit changes of the order's own figures: a sale's typed ones, or the shipping staff send. `stored`: the
 * order's own under its lock; when they moved since the sale was read, the typed ones answer a stale page: 409.
 */
export function editedFigures(
  dto: { shippingFee?: number | null },
  user: { role?: string } | undefined,
  sale: SaleRevisionInput | undefined,
  stored: OrderFigures,
): OrderFigures {
  const own = (o: OrderFigures) => [money(o.discountAmount), money(o.shippingFee)].join();
  if (sale?.typed && own(sale.typed.was) !== own(stored))
    assertInvoiceCurrent({}, sale.expectedUpdatedAt);
  const staff = user?.role === "OPERATOR" || user?.role === "TENANT_ADMIN";
  const sent = staff && dto.shippingFee != null ? money(Math.max(0, dto.shippingFee)) : undefined;
  const { discountAmount, shippingFee = sent } = sale?.typed?.order ?? {};
  return {
    ...(discountAmount !== undefined && { discountAmount }),
    ...(shippingFee !== undefined && { shippingFee }),
  };
}

type Planner = Pick<InvoicesService, "projectEditedInvoiceTotals" | "followPartialPrices">;

/** The edit's judge plans the invoices with the figures the save will write. */
export function plansTyped(invoices: Planner, sale: SaleRevisionInput | undefined): Planner {
  const typed = sale?.typed;
  if (!typed) return invoices;
  return {
    projectEditedInvoiceTotals: (tx, orderId, scope: OverpayJudgeScope) =>
      invoices.projectEditedInvoiceTotals(tx, orderId, { ...scope, typed }),
    followPartialPrices: (...args) => invoices.followPartialPrices(...args),
  };
}

/**
 * The order's shipping over the invoices a rebuild writes. When what they have (`typed` on its own) comes to the order's,
 * or a person typed only a discount, each keeps its own: a person may have put it on one of them. Else all of it goes to
 * the one with the most goods.
 */
export function placeShipping(
  parts: ReadonlyArray<{
    draft: { id: string; shippingFee?: unknown };
    subtotal: number;
    shippingFee: number;
  }>,
  orderFee: number,
  typed: TypedFigures | undefined,
): void {
  const own = parts.map(({ draft }) =>
    money((typed?.invoiceId === draft.id ? typed.shippingFee : undefined) ?? draft.shippingFee),
  );
  const kept =
    (typed && typed.shippingFee === undefined) ||
    roundMoney(own.reduce((a, b) => a + b, 0)) === orderFee;
  const most = parts.reduce((at, p, i) => (p.subtotal > parts[at].subtotal ? i : at), 0);
  for (const [i, p] of parts.entries()) p.shippingFee = kept ? own[i] : i === most ? orderFee : 0;
}
