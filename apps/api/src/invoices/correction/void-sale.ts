import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  NotFoundException,
  OnModuleInit,
  Optional,
} from "@nestjs/common";
import { MovementType, OrderStatus, type Product, type StockMovement } from "@prisma/client";
import type { GoodsStillOut } from "@routeflow/types";
import type { JwtPayload } from "../../auth/jwt-payload.interface";
import { FeatureConfigService } from "../../billing/feature-config.service";
import { AfterCommit } from "../../common/after-commit";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import { IdempotencyService } from "../../common/idempotency.service";
import { retryStockTx } from "../../common/tx-retry";
import { RouteFlowGateway } from "../../gateways/routeflow.gateway";
import { billReceiptNote } from "../../inventory/bill-revert";
import * as carrierGuard from "../../orders/order-carrier-guard";
import { assertNoWrittenOffInvoice } from "../../orders/edit-overpay-judge";
import { counterPay } from "../counter-payment-guard";
import {
  cancelBlockedMessage,
  cancelBlockers,
  moneyBlockers,
  lockOrderAndInvoicesInTx,
  lockOrderForCancel,
} from "../../orders/order-cancel-impact";
import { readInvoiceLed } from "../../orders/delivered-line-facts";
import { beganAsInvoiceFirstDraft, savedToDeliverLater } from "../../orders/invoice-first-origin";
import { underKey } from "../../orders/invoice-first-sale";
import { throwIfWithCarrier } from "../../orders/order-status-invoicing";
import { CANCEL_CREDITS_FROM } from "../../orders/order-status-transitions";
import { OrdersService } from "../../orders/orders.service";
import { bookedPieces, orderStockReference } from "../../orders/order-stock";
import { SHIPPED_STATUSES } from "../../orders/shipment-notifications";
import { PrismaService } from "../../prisma/prisma.service";
import type { ShippedLineAnswer } from "../dto/update-invoice.dto";
import type { VoidSaleDto } from "../dto/void-sale.dto";
import { basisFromRows, deliveredBasisByLine, evidenceOrigin } from "../delivered-basis-by-line";
import { assertInvoiceCurrent } from "../invoice-current";
import type { InvoiceLedConfig } from "../invoice-led";
import { InvoicesService } from "../invoices.service";
import { withDeliveredCounts } from "../../orders/old-delivered-count";
import { isShippedLine } from "./invoice-line-to-order-edit";
import type { UnissuedSaleVoider } from "./sale-revision";
import { lockReturnCustomersOf } from "../../returns/return-customer-lock";
import { bookedOutByProduct } from "../../returns/returns-pieces.util";
import { liveInvoicesOfSale, saleHasSiblings, type SaleInvoiceLink } from "./sale-invoice-links";
import {
  assertNoCashRefundOfSale,
  assertNoReturnCreditMemoInTx,
  assertNotAlreadyReturnedInTx,
  lockInlineReturnsOfSale,
  takeBackPaymentsInTx,
} from "./take-back-payments";
import { readVoidSaleRecord } from "./void-sale-record";

/**
 * IF-1S.5 PR 5a (decision 2026-12-01, "PR 5 - void sale"): cancel an invoice-led sale's order and void its one live
 * invoice in ONE transaction. It composes writers that already exist and owns no lock or transaction rule of its own:
 *  - the order cancel unwind (`cancelOrderInTx`): stock back, credits released, the invoice void with its R18 audit row
 *    (`voidInvoiceInTx`, B1664's live-return guard inside it), the cash-refund / paid-invoice refusals, the carrier
 *    re-check and the legacy missing-quantities refusal (B692);
 *  - a line that CAME BACK is written first, inside the same transaction: its office evidence rows are restated to 0
 *    (`restateOfficeRows`, the correction's own writer) and its delivered column set to 0, so the row, the evidence and
 *    the stock agree and a later reopen re-takes the full quantity. The cancel then credits `max(qty, delivered)` through
 *    its existing `bookedFloor`. A KEPT line is left alone: the cancel's own settle keeps its delivered units booked.
 * It takes the cancel's own Order lock first so it can judge under it, plus the house idempotency lock when a key is sent.
 */

/** A sale in these statuses never left: derived from the two owners (what a cancel credits, what counts as shipped). */
const NOT_SHIPPED: readonly OrderStatus[] = CANCEL_CREDITS_FROM.filter(
  (s) => !SHIPPED_STATUSES.has(s),
);

type SaleLine = {
  id: string;
  qty: unknown;
  deliveredQty: unknown;
  unitPrice?: unknown;
  unitLabel?: string | null;
  unitsPerBox?: number | null;
  boxes?: number | null;
  pieces?: number | null;
  productId?: string | null;
  countFromInvoice?: true;
};

const notASale = (message: string) =>
  new ConflictException({ code: API_ERROR_CODES.INVOICE_VOID_SALE_NOT_A_SALE, message });

/**
 * The pure judgment, run on an unlocked read and again under the Order lock: the one live invoice, the order's status,
 * and an answer for every shipped line. `live` is a list (not an id) so the sibling group of IF-1S PR 8 can be accepted
 * later by this one function. A line is shipped by `isShippedLine` (the correction's rule) over its delivered figure
 * (`withDeliveredCounts`, filled by `readSale`).
 */
export function judgeVoidSale(
  invoiceId: string,
  orderId: string,
  live: ReadonlyArray<Pick<SaleInvoiceLink, "id">>,
  order: { status: OrderStatus },
  lines: ReadonlyArray<SaleLine>,
  answers: ReadonlyMap<string, ShippedLineAnswer>,
): { cameBack: string[]; delivered: boolean; shipped: string[] } {
  if (live.length > 1) throw saleHasSiblings(orderId);
  if (live.length === 0 || live[0].id !== invoiceId)
    throw notASale("This invoice is not the live invoice of a sale. Use Void invoice.");
  const delivered = order.status === OrderStatus.DELIVERED;
  if (!delivered && !NOT_SHIPPED.includes(order.status))
    throw notASale(
      "This sale is part-way through delivery, so it cannot be voided from the invoice.",
    );
  const shipped = lines.filter(isShippedLine).map((l) => l.id); // W-2606: a charge (productId null) is never shipped
  if (!delivered && shipped.length > 0)
    throw notASale("This sale has delivered goods but its order is not delivered. Open the order.");
  const unknown = [...answers.keys()].filter((k) => !shipped.includes(k));
  if (unknown.length > 0)
    throw new BadRequestException(
      "An answer names a line that is not a shipped line of this sale.",
    );
  const missing = shipped.filter((id) => !answers.has(id));
  const countFromInvoice = lines
    .filter((l) => l.countFromInvoice && missing.includes(l.id))
    .map((l) => l.id);
  if (missing.length > 0)
    throw new ConflictException({
      code: API_ERROR_CODES.INVOICE_VOID_SALE_ANSWER_MISSING,
      message: "Say for each shipped line whether the customer kept it or it came back.",
      orderItemIds: missing,
      ...(countFromInvoice.length > 0 ? { countFromInvoice } : {}),
    });
  return { cameBack: shipped.filter((id) => answers.get(id) === "CAME_BACK"), delivered, shipped };
}

/** What one read of the sale gives the judgment (the same read under the lock and before it). */
const readSale = async (reader: any, orderId: string) => {
  const live = await liveInvoicesOfSale(reader, orderId);
  const order = await reader.order.findUnique({ where: { id: orderId } });
  const stored: SaleLine[] = await reader.orderItem.findMany({
    where: { orderId, status: { not: "CANCELLED" } },
    select: {
      id: true,
      qty: true,
      deliveredQty: true,
      productId: true,
      unitPrice: true,
      unitLabel: true,
      unitsPerBox: true,
      boxes: true,
      pieces: true,
    },
  });
  const basis = await deliveredBasisByLine(reader, orderId);
  return { live, order, lines: withDeliveredCounts(stored, basis, order?.status) };
};

/**
 * Everything the route refuses BEFORE it takes a lock, in one place: not a sale's invoice, a sibling invoice, a sale part-way
 * through delivery, an unanswered or unknown shipped line, external payments, a cash refund. Throws the route's own refusal.
 * The route runs it, and `voidSaleAccepts` (the Void sale menu item's flag) runs the same code, so the offer and the route
 * cannot disagree. A refusal decided only under the lock (a payment or delivery that landed in between, a driver-recorded
 * delivery, the carrier) is still the route's alone. The web never shows this message: it picks fixed copy by the refusal's
 * code (B986), and the uncoded payments refusal gets its own fixed sentence.
 */
export async function assertVoidSaleAcceptable(
  featureConfig: InvoiceLedConfig,
  tenantId: string,
  reader: any,
  invoiceId: string,
  inv: { orderId?: string | null; status?: unknown },
  answers: ReadonlyMap<string, ShippedLineAnswer> = new Map(),
  takeBack = false, // W-2588: the take-back turns the payments into credit under the lock, so they do not refuse it here
  unissued = false, // W-2860: a deliver-later draft, whose goods are out of stock already
): Promise<void> {
  // The sale test first: an order-less or draft invoice reads nothing. Any other reads the switch (the database, when the
  // cached answer is not "on"), and a tenant that is not invoice-led reads nothing after that.
  if (
    !inv.orderId ||
    (inv.status === "DRAFT" && !unissued) ||
    !(await readInvoiceLed({ featureConfig }, reader, tenantId))
  )
    throw notASale("This invoice is not a sale's invoice. Use Void invoice.");
  const orderId = inv.orderId as string;
  // B1607: a written-off invoice is never restated, and the void would leave its bad-debt entry standing (the route
  // refuses it again under the lock). The one rule, shared with the order edit; the menu flag runs it too.
  await assertNoWrittenOffInvoice(reader, orderId);
  const first = await readSale(reader, orderId);
  if (!first.order) throw new NotFoundException("Order not found");
  // Money before the line questions, the order the under-lock path uses: a sale that will be refused for a payment or a
  // cash refund is never asked which lines came back.
  const withPayments = await reader.invoice.findMany({
    where: { id: { in: first.live.map((l) => l.id) } },
    select: {
      invoiceNumber: true,
      payments: { select: { method: true, amount: true, status: true } },
    },
  });
  const blockers = takeBack ? [] : moneyBlockers(cancelBlockers(withPayments));
  if (blockers.length > 0) throw new BadRequestException(cancelBlockedMessage(blockers));
  await assertNoCashRefundOfSale(reader, orderId);
  if (unissued) await assertNoReturnCreditMemoInTx(reader, orderId); // asked again under the lock, as the rest is
  judgeVoidSale(invoiceId, orderId, first.live, first.order, first.lines, answers);
}

/**
 * The Void sale menu item's flag: true when the route would take this invoice, asking it for its answers if any shipped
 * line needs one. Never throws a refusal; an unexpected error is rethrown.
 */
export async function voidSaleAccepts(
  featureConfig: InvoiceLedConfig,
  tenantId: string,
  reader: any,
  inv: { id: string; orderId?: string | null; status?: unknown },
): Promise<boolean> {
  try {
    // W-2588: judged WITH the take-back, so Void sale shows on a paid sale (the save refuses in words what it can't take back)
    await assertVoidSaleAcceptable(featureConfig, tenantId, reader, inv.id, inv, new Map(), true);
    return true;
  } catch (e) {
    if (!(e instanceof HttpException)) throw e;
    return (
      e instanceof ConflictException &&
      (e.getResponse() as { code?: unknown })?.code ===
        API_ERROR_CODES.INVOICE_VOID_SALE_ANSWER_MISSING
    );
  }
}

/** The units of a line that go back when it came back: pieces kept in an earlier edit (delivered above qty) stay kept. */
const unitsBack = (l: SaleLine) => Math.min(Number(l.deliveredQty), Number(l.qty));

/**
 * W-3319: the goods a delivered sale still has booked out after its last invoice was voided, or null when there is nothing
 * to offer. The void leaves them out on purpose (the order can be billed again); the voided invoice's page says so and
 * offers Void sale for them. The page and the route both read this, so the offer and the save cannot disagree.
 */
export async function goodsStillOut(
  db: any,
  inv: { orderId?: string | null; status?: unknown },
): Promise<GoodsStillOut | null> {
  if (inv.status !== "VOID" || !inv.orderId) return null;
  const orderId = inv.orderId;
  const { live, order, lines } = await readSale(db, orderId);
  // W-3346: an order set back keeps what it delivered. With goods left to deliver it is billed at that delivery instead.
  // Shipped by a carrier: the cancel refuses it (`carrierCancelBlockedReason`), so nothing is offered.
  const setBack =
    NOT_SHIPPED.includes(order?.status) &&
    !order.shippedAt &&
    lines.every((l) => !l.productId || Number(l.deliveredQty) >= Number(l.qty));
  if (live.length > 0 || !(setBack || order?.status === OrderStatus.DELIVERED)) return null;
  const shipped = lines.filter(isShippedLine);
  const out = shipped.filter((l) => unitsBack(l) > 0);
  if (out.length === 0) return null;
  // Every product of the sale: the cancel books back a refused line's too.
  const productIds = [...new Set(lines.flatMap((l) => l.productId ?? []))];
  const booked = await bookedOutByProduct(db, orderId);
  if (out.some((l) => !booked.get(l.productId as string))) return null;
  const invoices: Array<{ id: string }> = await db.invoice.findMany({
    where: { orderId },
    select: { id: true },
  });
  // The first void: a correction made after it answered this sign, and a later void must not bring the goods back again.
  const firstVoid = await db.auditLog.findFirst({
    where: {
      action: "invoice.voided",
      entityType: "invoice",
      entityId: { in: invoices.map((i) => i.id) },
    },
    orderBy: { createdAt: "asc" },
    select: { createdAt: true },
  });
  if (!firstVoid) return null;
  const wentOut = await db.stockMovement.findFirst({
    where: { reference: orderStockReference(orderId), type: MovementType.SALE },
    orderBy: { createdAt: "asc" },
  });
  const moved: StockMovement[] = await db.stockMovement.findMany({
    where: {
      productId: { in: productIds },
      type: { in: [MovementType.ADJUSTMENT, MovementType.PURCHASE, MovementType.RETURN] },
      createdAt: { gt: wentOut.createdAt },
    },
  });
  const counted = moved.filter((m) => m.type === MovementType.ADJUSTMENT);
  if (counted.some((m) => m.createdAt > firstVoid.createdAt)) return null;
  // It may have been these goods or others: the page says what was added by hand, and a loss never hides it.
  const added = new Map<string, number>();
  const cameIn = new Map<string, number>(); // on a supplier bill, purchase order or return: named in the question only
  for (const { productId, quantity, receiptLineId, notes, type } of moved) {
    if (Number(quantity) <= 0) continue;
    const paper = receiptLineId || notes?.startsWith(billReceiptNote(""));
    const sum = paper || type === MovementType.RETURN ? cameIn : added;
    sum.set(productId, Number(((sum.get(productId) ?? 0) + Number(quantity)).toFixed(3)));
  }
  try {
    await assertNoCashRefundOfSale(db, orderId);
    await assertNoReturnCreditMemoInTx(db, orderId);
    await assertNotAlreadyReturnedInTx(db, orderId, productIds);
  } catch (e) {
    if (!(e instanceof HttpException)) throw e;
    return null;
  }
  const rows = await db.deliveryMutation.findMany({ where: { orderId } });
  const byDriver = basisFromRows(rows.filter((r: any) => evidenceOrigin(r) === "route")).byLineId;
  const products: Product[] = await db.product.findMany({ where: { id: { in: productIds } } });
  // The cancel books back every line in full, a short or refused one too: its own sum, in pieces.
  const goingBack = ({ id, unitsPerBox }: Product) =>
    bookedPieces(
      [],
      lines.filter((l) => l.productId === id),
      unitsPerBox,
    ).after;
  // More than went out: the pack size changed since, so the figure is wrong. Less is right (a line cut after delivery).
  if (products.some((p) => goingBack(p) > (booked.get(p.id) ?? 0) + 0.0005)) return null;
  const names = new Map(products.map((p) => [p.id, p.name]));
  return {
    orderId,
    seen: moved.length,
    orderNumber: order.orderNumber ?? null,
    driver: out.some((l) => (byDriver.get(l.id) ?? 0) > 0),
    added: [...added].map(([id, pieces]) => ({ name: names.get(id) ?? "Item", pieces })),
    stock: products.map((p) => {
      const from = Number(p.currentStock);
      const to = Number((from + goingBack(p)).toFixed(3));
      return { name: p.name, from, to, cameIn: cameIn.get(p.id) };
    }),
    lines: shipped.map((l) => {
      const qty = unitsBack(l);
      const pack = l.boxes != null && l.unitsPerBox ? l.unitsPerBox : null; // a boxed line's qty is in pieces
      return {
        orderItemId: l.id,
        name: names.get(l.productId as string) ?? "Item",
        qty,
        unitLabel: l.unitLabel ?? null,
        boxes: pack && Math.floor(qty / pack),
        pieces: pack && qty % pack,
      };
    }),
  };
}

/** The carrier rule the office cancel applies. */
const carrierOf = async (deps: Pick<VoidSaleDeps, "prisma" | "featureConfig">, orderId: string) =>
  carrierGuard.carrierEditGuard(
    { featureConfig: deps.featureConfig, prisma: deps.prisma } as any,
    (await deps.prisma.forTenant().order.findUnique({ where: { id: orderId } })) as any,
  );

/**
 * W-2860: does voiding this draft cancel its sale? Only for a sale saved to deliver later, and only where Void sale's own
 * rules take it (one live invoice, no return credited, the goods not out with a driver or a carrier); any other draft voids as it always did.
 */
export async function voidCancelsSale(
  deps: Pick<VoidSaleDeps, "prisma" | "featureConfig">,
  inv: { id: string; orderId?: string | null; status?: unknown },
): Promise<boolean> {
  const tenantId = deps.prisma.getTenantId();
  if (inv.status !== "DRAFT" || !inv.orderId || !tenantId) return false;
  const db = deps.prisma.forTenant();
  if (!(await savedToDeliverLater(db, { id: inv.orderId }))) return false;
  try {
    const { featureConfig } = deps;
    await assertVoidSaleAcceptable(
      featureConfig,
      tenantId,
      db,
      inv.id,
      inv,
      new Map(),
      false,
      true,
    );
    return !(await carrierOf(deps, inv.orderId)).withCarrier;
  } catch (e) {
    if (!(e instanceof HttpException)) throw e;
    return false;
  }
}

export interface VoidSaleDeps {
  prisma: PrismaService;
  featureConfig?: InvoiceLedConfig;
  orders: Pick<OrdersService, "cancelOrderInTx">;
  invoices: Pick<InvoicesService, "findOne">;
  gateway?: Pick<RouteFlowGateway, "emitOrderStatusChanged">;
  idempotency?: Pick<IdempotencyService, "acquireLock" | "check" | "saveOrThrow" | "hashFor">;
}

const SCOPE = "invoice-void-sale";

export async function voidSale(
  deps: VoidSaleDeps,
  id: string,
  dto: VoidSaleDto,
  user: JwtPayload,
  key?: string,
  unissued = false,
) {
  const tenantId = deps.prisma.getTenantId();
  if (!tenantId) throw new NotFoundException("Invoice not found");
  await counterPay.voidScope(deps.prisma, id, user); // W-2292: VOID_SALE on a till invoice, before any read
  const inv = (await deps.invoices.findOne(id, user)) as Record<string, any>; // 404 when missing
  const answers = new Map<string, ShippedLineAnswer>();
  for (const a of dto.shippedLines ?? []) {
    if (answers.has(a.orderItemId))
      throw new BadRequestException("A shipped line is answered more than once.");
    answers.set(a.orderItemId, a.answer);
  }
  const orderId: string = inv.orderId;
  // 1. Before any write: the sale test, the judgment and the carrier rule the office cancel applies.
  const replayable = key && deps.idempotency; // a retry of a committed void must reach the keyed replay below
  if (!replayable || inv.status !== "VOID") {
    await assertVoidSaleAcceptable(
      deps.featureConfig,
      tenantId,
      deps.prisma.forTenant(),
      id,
      inv,
      answers,
      dto.takeBack === true,
      unissued,
    );
  }
  const carrier = await carrierOf(
    { featureConfig: (deps.orders as any).featureConfig, prisma: deps.prisma },
    orderId,
  );
  if (carrier.withCarrier) throwIfWithCarrier("WITH_CARRIER");

  // 2. The cancel, in one Serializable transaction, judged again under the Order lock.
  const after = new AfterCommit();
  const outcome = await retryStockTx(`void sale invoice=${id}`, () =>
    deps.prisma.tenantTransaction(
      async (tx) => {
        after.reset();
        // The cancel's own first statements, run up front: lock Order > Invoices, then refuse a payment or cash refund
        // BEFORE the came-back / kept writes below (the cancel runs them again, idempotently, under the same locks).
        // W-2588: the take-back locks the same rows without the payments refusal; the cancel re-runs it after the move.
        // First the returns lock a credit memo capture takes, so none is priced on this sale while it is being voided.
        await lockReturnCustomersOf(tx, [orderId]);
        await lockInlineReturnsOfSale(tx, orderId);
        if (dto.takeBack) await lockOrderAndInvoicesInTx(tx, orderId);
        else await lockOrderForCancel(tx, orderId);
        await assertNoCashRefundOfSale(tx, orderId);
        await assertNoWrittenOffInvoice(tx, orderId); // B1607, under the lock, before any write
        if (key && deps.idempotency) {
          await deps.idempotency.acquireLock(deps.idempotency.hashFor(key, tenantId, SCOPE), tx);
          const stored = await deps.idempotency.check(key, tenantId, `${SCOPE}:${id}`, tx);
          if (stored)
            return {
              replayed: true,
              credit: (stored as { takeBackCredit?: number }).takeBackCredit,
            };
        }
        let credit: number | undefined;
        const now = await readSale(tx, orderId);
        if (!now.order) throw new NotFoundException("Order not found");
        // W-3319: a void invoice is taken only for goods it left out, never as the live one of a sale unvoided meanwhile.
        const isVoid = inv.status === "VOID";
        const goods = isVoid && !dto.takeBack ? await goodsStillOut(tx, inv) : null;
        // Somebody moved these goods since the question was read: its figures are old, so nothing is put back.
        const live = goods && dto.seen === goods.seen ? [{ id }] : isVoid ? [] : now.live;
        const order = goods ? { status: OrderStatus.DELIVERED } : now.order; // W-3346: goods out = delivered in full
        const judged = judgeVoidSale(id, orderId, live, order, now.lines, answers);
        // The figures and the returns are written INSIDE the cancel (its own writer), around its B692 check.
        const cameBackLines = new Map<string, number>();
        const keptLines = new Map<string, number>();
        // An old sale's charge isn't asked about; its figure is still written, or the cancel calls the sale uncounted.
        for (const l of now.lines)
          if (l.countFromInvoice && !judged.shipped.includes(l.id))
            keptLines.set(l.id, Number(l.deliveredQty));
        for (const lineId of judged.shipped) {
          const line = now.lines.find((l) => l.id === lineId)!;
          const d = Number(line.deliveredQty);
          const back = unitsBack(line);
          if (judged.cameBack.includes(lineId) && back > 0) cameBackLines.set(lineId, back);
          else keptLines.set(lineId, d);
        }
        await assertNoReturnCreditMemoInTx(tx, orderId); // both paths, before the first move (nothing written yet)
        if (dto.takeBack) {
          const locked = await tx.invoice.findUnique({
            where: { id },
            select: { updatedAt: true },
          });
          assertInvoiceCurrent(locked ?? {}, dto.expectedUpdatedAt); // the DTO requires it with takeBack
        }
        const products = [...cameBackLines.keys()]
          .map((k) => now.lines.find((l) => l.id === k)?.productId ?? null)
          .filter((p): p is string => p != null); // a custom line has no product, so no return of it
        await assertNotAlreadyReturnedInTx(tx, orderId, products); // both paths: never shelve the same goods twice
        // No record when the invoice was void already: this undoes no void, so Unvoid asks for Reopen order first.
        const record = goods ? undefined : await readVoidSaleRecord(tx, id, orderId, now.lines);
        if (dto.takeBack && record) {
          const made = new Map<string, string>(); // W-2697: each credit named by the step that made it
          const ctx = { user, tenantId, timeZone: null }; // no zone: voided below
          credit = await takeBackPaymentsInTx(tx, ctx, id, made);
          for (const p of record.payments) p.creditId = made.get(p.id);
        }
        const target = { id: orderId }; // a variable, so the caller pin reads the OPTIONS literal below
        await deps.orders.cancelOrderInTx(tx, target, {
          statusUpdateData: { status: OrderStatus.CANCELLED },
          carrier,
          user,
          notes: "CANCEL",
          voidReason: dto.reason ?? null,
          cameBackLines,
          keptLines,
          voidSale: record,
          fromStatuses: judged.delivered ? [now.order.status] : NOT_SHIPPED, // as read: a set-back order too
          keepDeliveredUnits: judged.delivered, // KEPT lines keep their units; B692 stays on
        });
        if (key && deps.idempotency)
          await deps.idempotency.saveOrThrow(
            key,
            tenantId,
            `${SCOPE}:${id}`,
            { voided: true, ...(credit == null ? {} : { takeBackCredit: credit }) },
            tx,
          );
        // The event the counter-sale void emits, queued for after the commit (a failing emit never fails the void).
        if (deps.gateway)
          after.defer(deps.gateway).emitOrderStatusChanged(tenantId, {
            orderId,
            orderNumber: now.order.orderNumber ?? "",
            customerId: now.order.customerId,
            status: OrderStatus.CANCELLED,
            previousStatus: now.order.status,
          } as any);
        return { replayed: false, credit };
      },
      { isolationLevel: "Serializable", timeout: 15_000 },
    ),
  );
  if (!outcome.replayed) after.flush();
  const invoice = await deps.invoices.findOne(id, user);
  // W-2588: the credit the take-back made (`VoidSaleTakeBackResult`), so the screen can say it after the save.
  return outcome.credit == null ? invoice : { ...invoice, takeBackCredit: outcome.credit };
}

/** The OrdersModule provider: Nest wires OrdersService here (InvoicesService cannot import it: no module cycle). */
@Injectable()
export class InvoiceSaleVoider implements OnModuleInit, UnissuedSaleVoider {
  constructor(
    readonly prisma: PrismaService,
    readonly invoices: InvoicesService,
    readonly orders: OrdersService,
    @Optional() readonly featureConfig?: FeatureConfigService,
    @Optional() readonly gateway?: RouteFlowGateway,
    @Optional() readonly idempotency?: IdempotencyService,
  ) {}

  onModuleInit(): void {
    this.invoices.attachSaleVoider(this);
  }

  /**
   * W-2860: the void of an invoice whose sale the invoice-first finalize may be finishing takes the finalize's own lock, so
   * it never lands between the delivery and the send, and reads everything again inside it. A deliver-later draft cancels
   * its sale; one Void sale doesn't take voids alone, and the answer says the sale was not cancelled.
   */
  async voidUnissued(
    inv: { id: string; orderId?: string | null },
    reason: string | undefined,
    user: object,
    plainVoid: () => Promise<any>,
  ): Promise<any> {
    if (!inv.orderId) return null;
    const db = this.prisma.forTenant();
    const readOrder = () =>
      db.order.findUnique({
        where: { id: inv.orderId! },
        select: { id: true, status: true, idempotencyKey: true },
      });
    const order = await readOrder();
    if (!order?.idempotencyKey || !(await beganAsInvoiceFirstDraft(db, order))) return null;
    return underKey(this.prisma.getTenantId() ?? null, order.idempotencyKey, async () => {
      const now = await db.invoice.findUnique({
        where: { id: inv.id },
        select: { id: true, orderId: true, status: true },
      });
      if (now && (await voidCancelsSale(this, now)))
        try {
          return await voidSale(this, inv.id, { reason }, user as JwtPayload, undefined, true);
        } catch (e) {
          if (!(e instanceof HttpException) || e.getStatus() >= 500) throw e;
        }
      const voided = await plainVoid();
      if (now?.status !== "DRAFT" || !(await savedToDeliverLater(db, order))) return voided;
      const status = (await readOrder())?.status;
      const goodsOut = status && status !== OrderStatus.DRAFT && status !== OrderStatus.CANCELLED;
      return goodsOut ? { ...voided, saleNotCancelled: true } : voided;
    });
  }

  voidSale(id: string, dto: VoidSaleDto, user: JwtPayload, key?: string) {
    const { prisma, featureConfig, orders, invoices, gateway, idempotency } = this;
    return voidSale(
      { prisma, featureConfig, orders, invoices, gateway, idempotency },
      id,
      dto,
      user,
      key,
    );
  }
}
