import { ConflictException, Injectable, NotFoundException, Optional } from "@nestjs/common";
import { OrderStatus } from "@prisma/client";
import type { JwtPayload } from "../../auth/jwt-payload.interface";
import { FeatureConfigService } from "../../billing/feature-config.service";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import { retryStockTx } from "../../common/tx-retry";
import { lockOrderAndInvoicesInTx } from "../../orders/order-cancel-impact";
import { OrdersService } from "../../orders/orders.service";
import { PrismaService } from "../../prisma/prisma.service";
import type { ShippedLineAnswer } from "../dto/update-invoice.dto";
import type { VoidSaleDto } from "../dto/void-sale.dto";
import { isSaleEdit, type InvoiceLedConfig } from "../invoice-led";
import { InvoicesService } from "../invoices.service";
import { RouteFlowGateway } from "../../gateways/routeflow.gateway";
import { isShippedLine } from "./invoice-line-to-order-edit";
import { liveInvoicesOfSale, saleHasSiblings, type SaleInvoiceLink } from "./sale-invoice-links";

/**
 * IF-1S.5 PR 5a (decision 2026-12-01, "PR 5 - void sale"): cancel an invoice-led sale's order and void its one live
 * invoice in ONE transaction. It composes writers that already exist and owns no lock or transaction rule of its own:
 *  - the order cancel unwind (`cancelOrderInTx`): stock back, credits released, the invoice void with its R18 audit row
 *    (`voidInvoiceInTx`, B1664's live-return guard inside it) and the cash-refund / paid-invoice refusals;
 *  - "came back" lines go to the cancel as `returnedLines`: its stock credit reads them as undelivered (one stock writer).
 * Shipped units stay booked unless their line came back: a shipped line's stock is held at its delivered figure by the
 * cancel's own settle (`settleStockForEdit`), so KEPT needs no stock code here. It takes the cancel's own Order lock
 * first so it can judge under it, and no other lock.

 */

/** A sale in these statuses never left: the cancel returns its stock. Nothing delivered, so no answer is asked. */
const NOT_SHIPPED: readonly OrderStatus[] = [OrderStatus.PENDING, OrderStatus.CONFIRMED];

type SaleLine = { id: string; qty: unknown; deliveredQty: unknown };

const notASale = (message: string) =>
  new ConflictException({ code: API_ERROR_CODES.INVOICE_VOID_SALE_NOT_A_SALE, message });

/**
 * The pure judgment, run on an unlocked read and again under the Order lock: the one live invoice, the order's status,
 * and an answer for every shipped line. `live` is a list (not an id) so the sibling group of IF-1S PR 8 can be accepted
 * later by this one function.
 */
export function judgeVoidSale(
  invoiceId: string,
  orderId: string,
  live: ReadonlyArray<Pick<SaleInvoiceLink, "id">>,
  order: { status: OrderStatus },
  lines: ReadonlyArray<SaleLine>,
  answers: ReadonlyMap<string, ShippedLineAnswer>,
): { cameBack: string[]; delivered: boolean } {
  if (live.length > 1) throw saleHasSiblings(orderId);
  if (live.length === 0 || live[0].id !== invoiceId)
    throw notASale("This invoice is not the live invoice of a sale. Use Void invoice.");
  const delivered = order.status === OrderStatus.DELIVERED;
  if (!delivered && !NOT_SHIPPED.includes(order.status))
    throw notASale(
      "This sale is part-way through delivery, so it cannot be voided from the invoice.",
    );
  const shipped = lines.filter(isShippedLine);
  if (!delivered && shipped.length > 0)
    throw notASale("This sale has delivered goods but its order is not delivered. Open the order.");
  const missing = shipped.filter((l) => !answers.has(l.id)).map((l) => l.id);
  if (missing.length > 0)
    throw new ConflictException({
      code: API_ERROR_CODES.INVOICE_VOID_SALE_ANSWER_MISSING,
      message: "Say for each shipped line whether the customer kept it or it came back.",
      orderItemIds: missing,
    });
  return {
    cameBack: shipped.filter((l) => answers.get(l.id) === "CAME_BACK").map((l) => l.id),
    delivered,
  };
}

export interface VoidSaleDeps {
  prisma: Pick<PrismaService, "forTenant" | "getTenantId" | "tenantTransaction">;
  featureConfig: InvoiceLedConfig;
  orders: Pick<OrdersService, "cancelOrderInTx">;
  gateway?: Pick<RouteFlowGateway, "emitOrderStatusChanged">;
  invoices: Pick<InvoicesService, "findOne">;
}

export async function voidSale(deps: VoidSaleDeps, id: string, dto: VoidSaleDto, user: JwtPayload) {
  const inv = (await deps.invoices.findOne(id, user)) as Record<string, any>; // 404 when missing
  if (!(await isSaleEdit(deps.featureConfig, deps.prisma.getTenantId(), inv)))
    throw notASale("This invoice is not a sale's invoice. Use Void invoice.");
  const orderId: string = inv.orderId;
  const answers = new Map<string, ShippedLineAnswer>(
    (dto.shippedLines ?? []).map((a) => [a.orderItemId, a.answer]),
  );
  const read = async (reader: any) => ({
    live: await liveInvoicesOfSale(reader, orderId),
    order: await reader.order.findUnique({ where: { id: orderId }, select: { status: true } }),
    lines: (await reader.orderItem.findMany({
      where: { orderId, status: { not: "CANCELLED" } },
      select: { id: true, qty: true, deliveredQty: true },
    })) as SaleLine[],
  });

  // 1. Advice before any write: the same judgment the transaction repeats under the lock.
  const first = await read(deps.prisma.forTenant());
  if (!first.order) throw new NotFoundException("Order not found");
  judgeVoidSale(id, orderId, first.live, first.order, first.lines, answers);
  // 2. The cancel, in one Serializable transaction, judged again under the Order lock.
  const before = first.order.status;
  await retryStockTx(`void sale invoice=${id}`, () =>
    deps.prisma.tenantTransaction(
      async (tx) => {
        await lockOrderAndInvoicesInTx(tx, orderId);
        const now = await read(tx);
        if (!now.order) throw new NotFoundException("Order not found");
        const judged = judgeVoidSale(id, orderId, now.live, now.order, now.lines, answers);
        const target = { id: orderId };
        const shared = {
          statusUpdateData: { status: OrderStatus.CANCELLED },
          carrier: null,
          user,
          notes: "CANCEL",
          voidReason: dto.reason ?? null,
          returnedLines: new Set(judged.cameBack), // CAME_BACK lines: the cancel credits them in full
        };
        return judged.delivered
          ? deps.orders.cancelOrderInTx(tx, target, {
              ...shared,
              fromStatuses: [OrderStatus.DELIVERED],
              skipDeliveryStateCheck: true, // every shipped line is answered: KEPT stays booked, CAME_BACK is credited via returnedLines
            })
          : deps.orders.cancelOrderInTx(tx, target, { ...shared, fromStatuses: NOT_SHIPPED });
      },
      { isolationLevel: "Serializable", timeout: 15_000 },
    ),
  );
  // After commit, the event the counter-sale void emits: dashboards refresh on the order's CANCELLED.
  const o = await deps.prisma.forTenant().order.findUnique({
    where: { id: orderId },
    select: { orderNumber: true, customerId: true },
  });
  deps.gateway?.emitOrderStatusChanged(deps.prisma.getTenantId()!, {
    orderId,
    orderNumber: o?.orderNumber ?? "",
    customerId: o?.customerId,
    status: OrderStatus.CANCELLED,
    previousStatus: before,
  } as any);
  return deps.invoices.findOne(id, user);
}

/** The OrdersModule provider: Nest wires OrdersService here (InvoicesService cannot import it: no module cycle). */
@Injectable()
export class InvoiceSaleVoider {
  constructor(
    private readonly prisma: PrismaService,
    private readonly invoices: InvoicesService,
    private readonly orders: OrdersService,
    @Optional() private readonly featureConfig?: FeatureConfigService,
    @Optional() private readonly gateway?: RouteFlowGateway,
  ) {}

  voidSale(id: string, dto: VoidSaleDto, user: JwtPayload) {
    const { prisma, featureConfig, orders, invoices, gateway } = this;
    return voidSale({ prisma, featureConfig, orders, invoices, gateway }, id, dto, user);
  }
}
