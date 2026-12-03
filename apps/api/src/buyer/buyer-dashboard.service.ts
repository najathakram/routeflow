import { Injectable, Optional } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";
import { RegulatedVisibilityService } from "./regulated-visibility.service";
import { effectiveBuyerPrice, getTierPrice } from "@routeflow/pricing";
import { EntitlementsService } from "../billing/entitlements.service";
import {
  customerPricing,
  type CustomerPricing,
  type LayerProduct,
} from "../orders/units-prices-v2";
import {
  loadCustomerPriceHistory,
  type CustomerPriceHistory,
} from "../orders/customer-price-history-query";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { buyerVisibilityFor, buyerVisibleProductWhere } from "./buyer-product-visibility";
import { firstSignableImageKey } from "../products/product-image-keys";
import { overdueCutoff } from "../common/calendar-date";
import { tenantTimeZone } from "../common/tenant-time-zone";
import { summarizeOpenInvoices } from "../invoices/invoice-balance-classify";
import { OPEN_INVOICE_STATUSES } from "../invoices/invoice-status-sets";
import { CONFIRMED_PAYMENT } from "../invoices/payment-predicates";
import { ACTIVE_ORDER_STATUSES } from "../common/terminal-order-statuses";
import { buyerSpendTotal, tenantDayBefore } from "./buyer-spend";

@Injectable()
export class BuyerDashboardService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly visibility: RegulatedVisibilityService,
    private readonly restrictions: SellingRestrictionsService,
    // S19b: the customer layer (flag.units_prices_v2) prices a tile like the cart; absent = master's tier price.
    @Optional() private readonly entitlements?: EntitlementsService,
  ) {}

  /**
   * S19b: one tile group's tier maps and (flag.units_prices_v2 only) customer layer, as billing reads them. Flag off: master's
   * `customer.pricingTier ?? 1` and the raw per-product tier map. B1246: no layer, tiles price as the catalog and
   * checkout do (`tilePrice`).
   */
  private tilePricing(
    customerId: string,
    productIds: string[],
    customer: Parameters<typeof customerPricing>[3],
    rows: Parameters<typeof customerPricing>[4],
  ) {
    const svc = { prisma: this.prisma, entitlements: this.entitlements };
    return customerPricing(svc, customerId, productIds, customer, rows);
  }

  /**
   * B1246 (SA-813 Q2): a tile's price is what checkout charges. The customer layer wins (flag.units_prices_v2); else the
   * tier price, unless the customer's remembered staff price is above list (the sticky upsell), the same
   * `effectiveBuyerPrice` the buyer catalog shows and `resolveBuyerLinePrice` bills.
   */
  private tilePrice(
    pc: CustomerPricing,
    product: LayerProduct,
    tier: number,
    remembered: CustomerPriceHistory,
  ): number {
    return (
      pc.layer(product)?.price ??
      effectiveBuyerPrice(
        getTierPrice(product, tier),
        Number(product.pricePerUnit),
        remembered[product.id]?.stickyPrice ?? null,
      )
    );
  }

  /** The tenant-scoped buyer visibility context (hidden ids included): no tenant on the request throws, never unscoped (B1211). */
  private buyerVisibility(customerId: string) {
    return buyerVisibilityFor(this.restrictions, this.prisma.getTenantId(), customerId);
  }

  /**
   * Aggregated dashboard data for a buyer at a specific seller.
   * @param frequentWindow - time window for frequently ordered: '30d', '90d', or 'all' (default: 'all')
   */
  async getDashboard(customerId: string, frequentWindow: "30d" | "90d" | "all" = "all") {
    const now = new Date();
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const ninetyDaysAgo = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);

    // Load customer pricing tier
    const customer = await this.prisma
      .forTenant()
      .customer.findFirst({ where: { id: customerId }, select: { pricingTier: true } });
    // B1246: the remembered (sticky) prices, read once for every tile group, as the catalog reads them.
    const remembered = await loadCustomerPriceHistory(this.prisma.forTenant(), customerId);

    // W7 gate: hide regulated products the buyer isn't licensed for on every product
    // surface (featured / new / suggested / frequently-ordered), via the SAME shared
    // visibility service the catalog uses — so the dashboard can't drift and re-expose
    // a product the buyer would be blocked from buying at checkout.
    const { hiddenIds } = await this.visibility.computeGate(customerId, now);
    // One restriction read per request; every product query below applies the same hidden-id set.
    const buyerVis = await this.buyerVisibility(customerId);
    // NULL-safe form: `notIn` never matches NULL, so the old shape hid every
    // UNTRACKED product from the dashboard rails once a license-gated
    // category existed (see products.service.findAll for the full account).
    const gateWhere =
      hiddenIds.size > 0
        ? { OR: [{ trackedCategoryId: null }, { trackedCategoryId: { notIn: [...hiddenIds] } }] }
        : {};

    // Run all queries in parallel
    const [
      recentOrders,
      activeOrderCount,
      pendingDeliveries,
      templateCount,
      frequentlyOrderedRaw,
      newProducts,
      featuredProducts,
      openInvoices,
      sellerZone,
    ] = await Promise.all([
      // Recent orders (last 5)
      this.prisma.forTenant().order.findMany({
        where: { customerId },
        select: {
          id: true,
          orderNumber: true,
          status: true,
          total: true,
          createdAt: true,
          requestedDeliveryDate: true,
          // Business profiles 1B: the buyer badge is the order detail's label, which reads these.
          fulfillPath: true,
          shippedAt: true,
          lineItems: {
            select: { id: true },
          },
        },
        orderBy: { createdAt: "desc" },
        take: 5,
      }),

      // Active orders count (non-terminal)
      this.prisma.forTenant().order.count({
        where: {
          customerId,
          status: { in: [...ACTIVE_ORDER_STATUSES] },
        },
      }),

      // Pending deliveries (confirmed + out for delivery)
      this.prisma.forTenant().order.count({
        where: {
          customerId,
          status: { in: ["CONFIRMED", "OUT_FOR_DELIVERY", "PARTIALLY_DELIVERED"] },
        },
      }),

      // Template count
      this.prisma.forTenant().orderTemplate.count({
        where: { customerId, isActive: true },
      }),

      // Frequently ordered products (top 10 by occurrence count, filtered by time window)
      this.prisma.forTenant().orderItem.groupBy({
        by: ["productId"],
        where: {
          order: {
            customerId,
            status: { not: "CANCELLED" },
            ...(frequentWindow === "30d"
              ? { createdAt: { gte: thirtyDaysAgo } }
              : frequentWindow === "90d"
                ? { createdAt: { gte: ninetyDaysAgo } }
                : {}),
          },
        },
        _count: { productId: true },
        _sum: { qty: true },
        orderBy: { _count: { productId: "desc" } },
        take: 10,
      }),

      // New products (last 30 days)
      this.prisma.forTenant().product.findMany({
        where: buyerVisibleProductWhere(buyerVis, {
          createdAt: { gte: thirtyDaysAgo },
          ...gateWhere,
        }),
        orderBy: { createdAt: "desc" },
        take: 10,
      }),

      // Featured products
      this.prisma.forTenant().product.findMany({
        where: buyerVisibleProductWhere(buyerVis, { isFeatured: true, ...gateWhere }),
        orderBy: { name: "asc" },
        take: 10,
      }),

      // Unpaid invoices over the open statuses (SA-770 r-note): the strip counts what is still OWED, via the
      // same classifier as getAnalytics' summary, so the dashboard strip and the Finances screen never
      // diverge and an overpaid or part-paid invoice shows its balance, never the gross.
      this.prisma.forTenant().invoice.findMany({
        where: { customerId, status: { in: [...OPEN_INVOICE_STATUSES] } },
        select: {
          status: true,
          total: true,
          dueDate: true,
          payments: {
            where: CONFIRMED_PAYMENT,
            select: { amount: true, status: true, method: true },
          },
        },
      }),
      // The seller's own due day (SA-488): an invoice is overdue once ITS tenant's day has ended.
      tenantTimeZone(this.prisma),
    ]);
    const unpaid = summarizeOpenInvoices(openInvoices, overdueCutoff(now, sellerZone));

    // SA-1211 A1.3: spend is the buyer's invoices less credit notes and cash refunds (windows floor at $0), in the seller's days (never orders).
    const db = this.prisma.forTenant();
    const [spend30d, spend90d, spendAllTime] = await Promise.all([
      buyerSpendTotal(db, customerId, sellerZone, tenantDayBefore(sellerZone, 29, now), now),
      buyerSpendTotal(db, customerId, sellerZone, tenantDayBefore(sellerZone, 89, now), now),
      buyerSpendTotal(db, customerId, sellerZone),
    ]);

    // Enrich frequently ordered products with product details + buyer pricing.
    // Unlisted (catalog-free) lines have no productId and can't be reordered.
    const freqProductIds = frequentlyOrderedRaw
      .map((f) => f.productId)
      .filter((id): id is string => !!id);
    const freqProducts =
      freqProductIds.length > 0
        ? await this.prisma.forTenant().product.findMany({
            where: buyerVisibleProductWhere(buyerVis, {
              id: { in: freqProductIds },
              ...gateWhere,
            }),
          })
        : [];
    const freqProductMap = new Map(freqProducts.map((p) => [p.id, p]));

    // Load customer price overrides for frequent products
    const freqCustomerPrices =
      freqProductIds.length > 0
        ? await this.prisma.forTenant().customerPrice.findMany({
            where: { customerId, productId: { in: freqProductIds } },
          })
        : [];
    const freqPc = await this.tilePricing(customerId, freqProductIds, customer, freqCustomerPrices);

    const frequentlyOrdered = await Promise.all(
      frequentlyOrderedRaw
        .filter((f) => !!f.productId && freqProductMap.has(f.productId))
        .map(async (f) => {
          const product = freqProductMap.get(f.productId!)!;
          const effectiveTier = freqPc.cpMap.get(f.productId!) ?? freqPc.defaultTier;
          const thumbKey = firstSignableImageKey(f.productId!, product.imageKeys); // #2533
          const thumbnailUrl = thumbKey ? await this.storage.presignedUrl(thumbKey) : null;
          return {
            productId: product.id,
            name: product.name,
            sku: product.sku,
            unit: product.unit,
            category: product.category,
            buyerPrice: this.tilePrice(freqPc, product, effectiveTier, remembered),
            thumbnailUrl,
            orderCount: f._count.productId,
            totalQty: Number(f._sum.qty ?? 0),
          };
        }),
    );

    // Enrich new products with thumbnails + buyer pricing
    const newProductIds = newProducts.map((p) => p.id);
    const newCpOverrides =
      newProductIds.length > 0
        ? await this.prisma.forTenant().customerPrice.findMany({
            where: { customerId, productId: { in: newProductIds } },
          })
        : [];
    const newPc = await this.tilePricing(customerId, newProductIds, customer, newCpOverrides);

    const newFromSeller = await Promise.all(
      newProducts.map(async (p) => {
        const effectiveTier = newPc.cpMap.get(p.id) ?? newPc.defaultTier;
        const thumbKey = firstSignableImageKey(p.id, p.imageKeys); // #2533
        const thumbnailUrl = thumbKey ? await this.storage.presignedUrl(thumbKey) : null;
        return {
          id: p.id,
          name: p.name,
          sku: p.sku,
          unit: p.unit,
          category: p.category,
          buyerPrice: this.tilePrice(newPc, p, effectiveTier, remembered),
          thumbnailUrl,
        };
      }),
    );

    // ─── Featured Items ──────────────────────────────────────────────────────
    const featuredProductIds = featuredProducts.map((p) => p.id);
    const featCpOverrides =
      featuredProductIds.length > 0
        ? await this.prisma.forTenant().customerPrice.findMany({
            where: { customerId, productId: { in: featuredProductIds } },
          })
        : [];
    const featPc = await this.tilePricing(
      customerId,
      featuredProductIds,
      customer,
      featCpOverrides,
    );

    const featuredItems = await Promise.all(
      featuredProducts.map(async (p) => {
        const effectiveTier = featPc.cpMap.get(p.id) ?? featPc.defaultTier;
        const thumbKey = firstSignableImageKey(p.id, p.imageKeys); // #2533
        const thumbnailUrl = thumbKey ? await this.storage.presignedUrl(thumbKey) : null;
        return {
          id: p.id,
          name: p.name,
          sku: p.sku,
          unit: p.unit,
          category: p.category,
          buyerPrice: this.tilePrice(featPc, p, effectiveTier, remembered),
          thumbnailUrl,
        };
      }),
    );

    // ─── Suggested Items (category affinity) ──────────────────────────────────
    // Products in categories the buyer orders from, but hasn't tried yet
    const orderedProductIds =
      freqProductIds.length > 0
        ? freqProductIds
        : (
            await this.prisma.forTenant().orderItem.findMany({
              where: { order: { customerId, status: { not: "CANCELLED" } } },
              select: { productId: true },
              distinct: ["productId"],
            })
          )
            .map((oi) => oi.productId)
            .filter((id): id is string => !!id);

    // Get categories the buyer has ordered from
    const orderedCategories =
      orderedProductIds.length > 0
        ? ((
            await this.prisma.forTenant().product.findMany({
              where: { id: { in: orderedProductIds }, category: { not: null } },
              select: { category: true },
              distinct: ["category"],
            })
          )
            .map((p) => p.category)
            .filter(Boolean) as string[])
        : [];

    // Find products in those categories that the buyer hasn't ordered
    const suggestedProducts =
      orderedCategories.length > 0
        ? await this.prisma.forTenant().product.findMany({
            where: buyerVisibleProductWhere(buyerVis, {
              category: { in: orderedCategories },
              id: { notIn: orderedProductIds },
              ...gateWhere,
            }),
            orderBy: { createdAt: "desc" },
            take: 8,
          })
        : [];

    // Enrich suggested products with buyer pricing + thumbnails
    const suggestedProductIds = suggestedProducts.map((p) => p.id);
    const sugCpOverrides =
      suggestedProductIds.length > 0
        ? await this.prisma.forTenant().customerPrice.findMany({
            where: { customerId, productId: { in: suggestedProductIds } },
          })
        : [];
    const sugPc = await this.tilePricing(customerId, suggestedProductIds, customer, sugCpOverrides);

    const suggestedItems = await Promise.all(
      suggestedProducts.map(async (p) => {
        const effectiveTier = sugPc.cpMap.get(p.id) ?? sugPc.defaultTier;
        const thumbKey = firstSignableImageKey(p.id, p.imageKeys); // #2533
        const thumbnailUrl = thumbKey ? await this.storage.presignedUrl(thumbKey) : null;
        return {
          id: p.id,
          name: p.name,
          sku: p.sku,
          unit: p.unit,
          category: p.category,
          buyerPrice: this.tilePrice(sugPc, p, effectiveTier, remembered),
          thumbnailUrl,
        };
      }),
    );

    return {
      recentOrders: recentOrders.map((o) => ({
        id: o.id,
        orderNumber: o.orderNumber,
        status: o.status,
        total: Number(o.total),
        createdAt: o.createdAt,
        requestedDeliveryDate: o.requestedDeliveryDate,
        fulfillPath: o.fulfillPath,
        shippedAt: o.shippedAt,
        itemCount: o.lineItems.length,
      })),
      stats: {
        activeOrders: activeOrderCount,
        pendingDeliveries,
        templateCount,
        spend30d,
        spend90d,
        spendAllTime,
        unpaidInvoiceCount: unpaid.unpaidCount + unpaid.overdueCount,
        unpaidInvoiceTotal: unpaid.unpaidTotal,
      },
      frequentlyOrdered,
      newFromSeller,
      featuredItems,
      suggestedItems,
    };
  }
}
