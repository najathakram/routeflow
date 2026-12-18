import { Injectable, Logger, NotFoundException } from "@nestjs/common";
import { StockAlertStatus } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { buyerVisibilityFor, buyerVisibleProductWhere } from "../buyer/buyer-product-visibility";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { NotificationsService } from "../notifications/notifications.service";

/**
 * Phase 5 (P5-03): buyer "Notify me when back in stock".
 *
 * One StockAlert row per (tenant, customer, product). Subscribing upserts the
 * row to PENDING (idempotent; re-subscribing after a NOTIFIED restock re-arms
 * it). Restocks call {@link fireForProducts} AFTER the inventory transaction
 * commits: for each product with on-hand > 0, every PENDING alert gets exactly
 * one push (NotificationsService.sendToCustomer — push-only per G9) and is
 * flipped PENDING → NOTIFIED. Because only PENDING rows ever fire, calling
 * this from multiple restock paths is idempotent — a second call finds no
 * PENDING rows and fires nothing.
 *
 * Tenant scoping rides forTenant() on every read/write (callers run inside a
 * tenant ALS context). No costing/lot/pricing math lives here.
 */
@Injectable()
export class StockAlertService {
  private readonly logger = new Logger(StockAlertService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly restrictions: SellingRestrictionsService,
  ) {}

  /**
   * Subscribe (idempotent upsert on the unique key). Only meaningful when the
   * product is OOS, but an in-stock subscribe is NOT hard-blocked — the row is
   * simply kept and fires on the next restock-from-zero.
   */
  async subscribe(
    customerId: string,
    productId: string,
    tenantId: string,
  ): Promise<{ subscribed: true }> {
    const visibility = await buyerVisibilityFor(this.restrictions, tenantId, customerId);
    const product = await this.prisma.forTenant().product.findFirst({
      where: buyerVisibleProductWhere(visibility, { id: productId }),
      select: { id: true },
    });
    if (!product) throw new NotFoundException("Product not found");

    await this.prisma.forTenant().stockAlert.upsert({
      where: { tenantId_customerId_productId: { tenantId, customerId, productId } },
      create: { tenantId, customerId, productId, status: StockAlertStatus.PENDING },
      // Re-subscribing after a NOTIFIED restock re-arms the alert.
      update: { status: StockAlertStatus.PENDING, notifiedAt: null },
    });
    return { subscribed: true };
  }

  /** Unsubscribe (deleteMany → no-op safe when none exists). */
  async unsubscribe(customerId: string, productId: string): Promise<{ subscribed: false }> {
    await this.prisma.forTenant().stockAlert.deleteMany({
      where: { customerId, productId },
    });
    return { subscribed: false };
  }

  /** Product ids this buyer has a PENDING alert on (tile subscribed-state). */
  async subscriptionsFor(customerId: string): Promise<{ productIds: string[] }> {
    const rows = await this.prisma.forTenant().stockAlert.findMany({
      where: { customerId, status: StockAlertStatus.PENDING },
      select: { productId: true },
    });
    return { productIds: rows.map((r) => r.productId) };
  }

  /** Whether this buyer has a PENDING alert on the product (detail DTO flag). */
  async isSubscribed(customerId: string, productId: string): Promise<boolean> {
    const row = await this.prisma.forTenant().stockAlert.findFirst({
      where: { customerId, productId, status: StockAlertStatus.PENDING },
      select: { id: true },
    });
    return row != null;
  }

  /**
   * Restock fire. For each (deduped) product: if current on-hand > 0, send
   * exactly one push per PENDING alert, then flip it PENDING → NOTIFIED.
   * A push failure is swallowed per-alert and the entry is re-armed to PENDING (B115), so the
   * buyer is told on the next restock instead of losing the alert.
   */
  async fireForProducts(productIds: string[]): Promise<{ notified: number }> {
    const unique = [...new Set(productIds)];
    if (unique.length === 0) return { notified: 0 };

    // One restriction read per customer for the whole call (not per product, not per alert).
    const restrictedFor = new Map<string, Promise<ReadonlySet<string> | null>>();
    const isRestricted = async (
      tenantId: string | null,
      customerId: string,
      productId: string,
    ): Promise<boolean> => {
      // No tenant to resolve rules against (a legacy row outside any tenant): no tenant rule can apply.
      if (!tenantId) return false;
      let read = restrictedFor.get(customerId);
      if (!read) {
        read = this.restrictions.restrictedProductIdsFor(tenantId, customerId).catch((err) => {
          this.logger.warn(`Stock-alert restriction read failed for ${customerId}: ${String(err)}`);
          return null; // unreadable: fail closed, nobody is pushed on a guess
        });
        restrictedFor.set(customerId, read);
      }
      const ids = await read;
      return ids === null || ids.has(productId);
    };

    // Row 562 S1 (T15): ONE read of every product's PENDING alerts, then ONE read of just the products that have
    // any (it was two queries per product: a count that restocks 50 products made 100).
    const allPending = await this.prisma.forTenant().stockAlert.findMany({
      where: { productId: { in: unique }, status: StockAlertStatus.PENDING },
    });
    if (allPending.length === 0) return { notified: 0 };
    const pendingBy = new Map<string, typeof allPending>();
    for (const a of allPending) {
      const list = pendingBy.get(a.productId);
      if (list) list.push(a);
      else pendingBy.set(a.productId, [a]);
    }
    const products = await this.prisma.forTenant().product.findMany({
      where: { id: { in: [...pendingBy.keys()] } },
      select: { id: true, name: true, currentStock: true },
    });
    const productById = new Map(products.map((p) => [p.id, p]));

    let notified = 0;
    for (const productId of unique) {
      const product = productById.get(productId);
      // In-stock guard: never fire while on-hand is still 0 or negative (its alerts stay PENDING).
      if (!product || Number(product.currentStock) <= 0) continue;
      const pending = pendingBy.get(productId) ?? [];

      for (const alert of pending) {
        // A buyer this product is hidden from (a selling restriction) is never told it is back: their alert is left
        // PENDING, unclaimed, so it fires on a later restock if the limit is lifted.
        const tenantId = alert.tenantId ?? this.prisma.getTenantId() ?? null;
        if (await isRestricted(tenantId, alert.customerId, product.id)) continue;

        // Claim the alert atomically BEFORE pushing: updateMany is guarded on
        // status: PENDING, so a concurrent restock of the same product can only
        // win the claim once. Losers (count === 0) skip the push, which keeps the
        // "exactly one notification" guarantee under concurrent restock paths.
        const { count } = await this.prisma.forTenant().stockAlert.updateMany({
          where: { id: alert.id, status: StockAlertStatus.PENDING },
          data: { status: StockAlertStatus.NOTIFIED, notifiedAt: new Date() },
        });
        if (count !== 1) continue;

        try {
          await this.notifications.sendToCustomer(
            alert.customerId,
            "Back in stock",
            `${product.name} is back in stock — order now before it sells out.`,
            { type: "STOCK_ALERT", productId: product.id },
          );
        } catch {
          // B115: a push that never went out must not consume the buyer's alert. Hand it back; it re-fires
          // on the next restock (not in a loop: this call has already moved past it).
          this.logger.warn(`Stock-alert push failed for alert ${alert.id} (re-armed)`);
          await this.prisma.forTenant().stockAlert.updateMany({
            where: { id: alert.id, status: StockAlertStatus.NOTIFIED },
            data: { status: StockAlertStatus.PENDING, notifiedAt: null },
          });
          continue;
        }
        notified += 1;
      }
    }
    return { notified };
  }
}
