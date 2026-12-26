// W-3129: what a buyer's full-list save would store, without storing it: its own checks, in a READ ONLY transaction.
import { ForbiddenException, NotFoundException } from "@nestjs/common";
import { InvoiceStatus, UserRole } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { assertBuyerLines, portalGateArgs } from "../buyer/buyer-product-visibility";
import { assertNoDuplicateLineIds } from "../common/duplicate-line-ids";
import { assertSellableLines } from "../products/sellable-lines";
import { assertOrderEditNotLocked } from "../regulated/filing-lock";
import { restrictionChannelForPrincipal } from "../selling-restrictions/selling-restrictions.core";
import { denominationGate } from "./buyer-denomination";
import { priceEditAllowedFor } from "../auth/permissions/price-edit";
import { assertBuyerEditInput } from "./buyer-edit-input";
import { guardBuyerEditLineIds, pairEditLines } from "./buyer-edit-lines";
import { replacedLineData } from "./buyer-replace-line";
import * as keep from "./buyer-replace-keep";
import { buyerUnitWrites, takeBuyerUnitLines } from "./buyer-unit-replace";
import { carriedLineFor } from "./carry-line-category";
import { judgeCreditAt } from "./credit-sites";
import { loadCategoryMapForProducts } from "./category-map";
import type { UpdateOrderItemsDto } from "./dto/update-order-items.dto";
import { buyerEditClosed } from "./edit-window";
import * as authorship from "./line-author-channel";
import { assertLockedEditLines, assertRevisionCurrent } from "./locked-edit-guards";
import * as carrierGuard from "./order-carrier-guard";
import * as cancelledLines from "./order-edit-cancelled";
import { heldLinesOf } from "./order-edit-restrictions";
import { assertBuyerDiffShape, classifyEditPayload } from "./order-edit-payload";
import { assertRemovalsNameALine } from "./order-line-removal";
import { customerIsTaxExempt, editedOrderTotals } from "./order-totals"; // discount-source: exempt (the ORDER's own createdAt)
import { resolveOversellAllowed } from "./oversell-policy";
import type { OrdersService } from "./orders.service";
import { editGuards } from "./replace-after-delivery";
import * as rGate from "./order-restriction-gate";
import { creditTotalOf, recomputeLineCategoryTaxes } from "./recompute-line-category-taxes";
import { creditByLineOf } from "../invoices/invoice-edit-policy";
import { captureLineCarry } from "./line-rebuild-carry";
import { markOwnPackToday } from "./live-pack-map";
import * as unitAware from "./unit-aware-guard";
import * as unitEdit from "./unit-line-edit";
import { customerPricing } from "./units-prices-v2";

export async function previewBuyerEdit(
  self: OrdersService,
  orderId: string,
  sent: UpdateOrderItemsDto,
  user: JwtPayload,
) {
  const db = self.prisma.forTenant();
  const dto: UpdateOrderItemsDto = { ...sent, items: sent.items.map((i) => ({ ...i })) }; // the pairing writes on them
  assertNoDuplicateLineIds(dto.items);
  assertRemovalsNameALine(dto.items);
  const order = await db.order.findUnique({
    where: { id: orderId },
    include: { lineItems: true, routeRun: { select: { status: true, startedAt: true } } },
  });
  if (!order) throw new NotFoundException("Order not found");
  const findOwner = () => db.customer.findFirst({ where: { userId: user.sub, deletedAt: null } });
  const owner = await findOwner();
  if (!owner || owner.id !== order.customerId) throw new ForbiddenException();
  assertBuyerEditInput(dto);
  // after that check (it refuses unknown keys): an answered line still names the row it came from
  for (const i of dto.items) Object.assign(i, { sentId: i.orderItemId });
  keep.assertSafeOverrideReasons(dto.items, order.lineItems);
  if (order.status === "CANCELLED") return { estimate: true as const }; // Save refuses, in its own words
  await assertRevisionCurrent(db, orderId, dto.expectedRevisionNumber);
  await assertOrderEditNotLocked(db, orderId, dto as any, {
    tenantId: user.tenantId as string,
    role: user.role,
  });
  const isDiffPayload = classifyEditPayload(order, dto, user);
  await cancelledLines.planCancelledLines(self.prisma, order, dto, user, isDiffPayload); // a read
  await unitAware.assertOrderEditAllowed(order, dto, user, findOwner);
  await assertBuyerDiffShape(order, dto, user, isDiffPayload, findOwner);
  const asBuyer = { buyerLineIds: true };
  if (!isDiffPayload && !dto.namesLines) await markOwnPackToday(db, order.lineItems); // W-3008, as Save
  guardBuyerEditLineIds(order, dto, user, asBuyer, isDiffPayload);
  if (buyerEditClosed(order, order.lineItems))
    throw new ForbiddenException(await carrierGuard.buyerEditClosedMessage(self, order));
  // a per-line diff is not worked out here; the page shows its own figure as an estimate
  if (isDiffPayload) return { estimate: true as const };
  // the save's own refusals, called as it calls them (its licence check is left to Save)
  const { carrier, postDeliveryEdit } = await editGuards(self, order, user, dto, isDiffPayload);
  if (await rGate.editIsJudged(self.prisma, order, orderId)) {
    const tenant = rGate.tenantId(self.prisma, user, (order as any).tenantId);
    const plan = await rGate.editPlan(
      { restrictions: self["sellingRestrictions"], prisma: self.prisma },
      { tenant, order: order as any, user, dto, isDiffPayload },
    );
    if (plan)
      await self["sellingRestrictions"].assertLinesSellable({
        ...plan.params,
        channel: restrictionChannelForPrincipal(user),
      });
  }

  const unitCtx = await unitEdit.prepareUnitEditContext(self, order, dto, user);
  await unitEdit.normalizeDerivedBaseItems(db, order, dto, unitCtx, user);
  const taxRate = await self.getTaxRate();
  const buyerPromos = await self.loadActivePromotions(user.role as UserRole);
  const buyerPriceHistory = await self.getCustomerPriceHistory(order.customerId);
  const bogoPromos = order.lineItems.some((li: any) => Number(li.promoFreeUnits ?? 0) > 0)
    ? buyerPromos
    : [];

  const sentIds = dto.items.map((i) => i.productId).filter(Boolean) as string[];
  const tierCtx = await db.customer.findFirst({
    where: { id: order.customerId },
    select: { pricingTier: true },
  });
  const rows = sentIds.length
    ? await db.customerPrice.findMany({
        where: { customerId: order.customerId, productId: { in: sentIds } },
      })
    : [];
  const pc = await customerPricing(self, order.customerId, sentIds, tierCtx, rows, db as never);
  const allowOversell = await resolveOversellAllowed(self["oversellReader"], {
    tenantId: user.tenantId as string,
    role: user.role,
    source: "edit",
    customerId: order.customerId,
  });
  const creditCheck = await self["resolveCreditMode"]();
  const priceEditAllowed = await priceEditAllowedFor(
    self.prisma,
    user,
    "OrdersService.updateOrderItems",
  );
  // Every read on its own connection ends here: one taken while the transaction holds its own can jam the pool.
  return self.prisma.tenantTransaction(
    async (db) => {
      // Postgres refuses any write or row lock from here on, whatever a called function does with `db`
      await db.$executeRaw`SET TRANSACTION READ ONLY`;
      if (!postDeliveryEdit && !carrier.billsShip)
        await self["invoicesService"].revertLinkedInvoicesForOrderEdit(orderId, db, {
          preflightOnly: true,
        });
      const heldItems = await db.orderItem.findMany(heldLinesOf(orderId));
      cancelledLines.assertHeldCancelledLines(heldItems, dto.items, user, isDiffPayload);
      const heldById = await assertLockedEditLines(db, unitCtx, heldItems, dto.items);
      await unitEdit.normalizeDerivedBaseItems(db, order, dto, unitCtx, user, heldById);
      const productIds = dto.items.map((i) => i.productId).filter(Boolean) as string[];
      const products = await db.product.findMany(portalGateArgs(productIds));
      assertBuyerLines(user, products, { held: heldItems }); // a product this buyer may not see is refused, never priced
      const productMap = new Map<string, any>(products.map((p: any) => [p.id, p]));
      assertSellableLines(products);
      const buyerCategoryMap = await loadCategoryMapForProducts(db, productMap);
      const unit = takeBuyerUnitLines(order.lineItems, heldItems, dto);
      const list = unit ? { ...dto, items: unit.rest } : dto;
      const packLines = order.lineItems.filter((l: any) => !unit?.unitIds.has(l.id));
      const denom = denominationGate(packLines, true, !!dto.namesLines);
      pairEditLines(list, order, productMap, buyerCategoryMap, user, asBuyer);
      const held = keep.heldByName(heldById, order.lineItems, list.items);
      // Save's own carry: it marks each stored line's pack (before the promotion groups) and gives a
      // re-created line its date and composition. It only reads here; restore() writes onto the line in memory.
      const carry = await captureLineCarry(db, order.lineItems, list.items);
      const splitPromos = keep.planPromos(
        list.items,
        held,
        packLines,
        productMap,
        denom.products,
        denom.namesLines,
      );

      // the rows the save keeps (its delete's `where`), with each changed Case count written over its row
      const kept = heldItems.filter(
        (l: any) => l.status !== "CANCELLED" && (!l.productId || unit?.keptIds.includes(l.id)),
      );
      const after = new Map<string, any>(kept.map((l: any) => [l.id, { ...l }]));
      if (unit?.changed.length) {
        const uctx: unitEdit.UnitWriteContext = {
          tx: db,
          orderId,
          ladders: unitCtx.ladders,
          tenantId: self.prisma.getTenantId(),
          tier: (pid) => pc.cpMap.get(pid) ?? pc.defaultTier,
          layerOf: pc.layer,
          overriddenBy: user.sub,
          priceEditAllowed,
          held: heldById,
          flooredDelivered: new Map(),
          repriceTierOnQtyOnly: true,
          categoryMap: await loadCategoryMapForProducts(db, unitCtx.products),
          authorOf: authorship.editedLineAuthors(heldItems, dto.items, user),
        };
        for (const [id, ...args] of buyerUnitWrites(unitCtx, unit))
          after.set(id, { ...after.get(id), ...unitEdit.unitLineData(uctx, id, ...args) });
      }
      const made: any[] = [];
      const now = new Date();
      for (const item of list.items) {
        if (!item.productId || !item.qty) continue;
        const product = productMap.get(item.productId);
        if (!product) return { estimate: true as const }; // Save refuses, in its own words
        const line: any = {
          createdAt: now, // a new row; a carried line keeps its own date below
          ...replacedLineData(item as typeof item & { productId: string; qty: number }, product, {
            held,
            denom,
            isBuyerEdit: true,
            user,
            bogoPromos,
            splitPromos,
            buyerCpMap: pc.cpMap,
            buyerDefaultTier: pc.defaultTier,
            buyerPc: pc,
            buyerPromos,
            buyerPriceHistory,
            buyerCategoryMap,
          }),
          ...carriedLineFor(order.lineItems, item, item.productId),
          orderItemId: (item as any).sentId ?? null,
        };
        const set = async ({ data }: { data: object }) => Object.assign(line, data);
        await carry.restore(
          {
            orderItem: {
              update: set,
              // restore() re-dates a plain line only (its `where`)
              updateMany: async (a: { data: object }) =>
                line.boxes == null && line.pieces == null && line.unitsPerBox == null && set(a),
            },
            orderItemComponent: { createMany: async () => ({}) },
          } as never,
          "",
          item,
        );
        made.push(line);
      }
      const lines = [...after.values(), ...made];
      const subtotal = roundMoney(lines.reduce((s, l) => s + Number(l.subtotal), 0));
      const isTaxExempt = await customerIsTaxExempt(db, order.customerId);
      await recomputeLineCategoryTaxes(db, lines, undefined, isTaxExempt, true, heldItems); // memory only
      const shipping = roundMoney(Number((order as any).shippingFee ?? 0));
      const totals = editedOrderTotals(lines, order, { taxRate, isTaxExempt, shipping, subtotal });
      if (order.status !== "DRAFT") {
        await self["settleStockForEdit"](db, order, heldItems, lines, user, undefined, {
          allowOversell,
          blockCredits: carrier.withCarrier,
          look: true,
        });
        await judgeCreditAt(
          "order.edit",
          { db, check: creditCheck, logger: self["logger"] },
          {
            customerId: order.customerId,
            excludeOrderId: orderId,
            projectedTotal: totals.total,
            storedTotal: Number(order.total),
            raisedTotal: () => creditTotalOf(db, lines, totals.total), // W-3068
            refusalTotal: () =>
              unitEdit.totalWithoutKeptPieces(db, lines, heldItems, order, {
                taxRate,
                isTaxExempt,
                shipping,
              }),
            principal: user,
            preview: true, // nothing logged or recorded
          },
        );
      }
      // The credit floor (judgeTail) judges the rows a save wrote, so it can't be asked here: a bill with anything
      // credited or returned is Save's to answer, never shown as fine.
      const bills = await db.invoice.findMany({
        // discount-source: exempt (line ids only, nothing is priced)
        where: { orderId, status: { not: InvoiceStatus.VOID } },
        select: { id: true, items: { select: { id: true } } },
      });
      for (const bill of bills) {
        const lineIds = bill.items.map((i: { id: string }) => i.id);
        const credit = await creditByLineOf(db, bill.id, lineIds);
        if (credit.uncitedCredit || Object.keys(credit.creditByLine ?? {}).length)
          return { estimate: true as const };
      }
      // named keys only: never a cost, a price layer, a reason or another customer's deal
      return {
        estimate: false as const,
        lines: lines.map((l) => ({
          orderItemId: l.orderItemId ?? l.id ?? null,
          productId: l.productId ?? null,
          qty: Number(l.qty),
          boxes: l.boxes == null ? null : Number(l.boxes),
          pieces: l.pieces == null ? null : Number(l.pieces),
          unitPrice: Number(l.unitPrice),
          subtotal: Number(l.subtotal),
          promoFreeUnits: l.promoFreeUnits == null ? null : Number(l.promoFreeUnits),
        })),
        subtotal,
        tax: totals.regularTax,
        categoryTax: totals.categoryTax,
        shippingFee: shipping,
        discountAmount: Number(order.discountAmount ?? 0),
        total: totals.total,
      };
    },
    // short limits: a preview gives up (the page says Save prices the order) rather than queue behind saves
    { maxWait: 1_000, timeout: 5_000 },
  );
}
