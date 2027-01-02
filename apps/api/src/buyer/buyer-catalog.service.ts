import { ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { ProductsService } from "../products/products.service";
import { StorageService } from "../storage/storage.service";
import { RegulatedVisibilityService } from "./regulated-visibility.service";
import { OrdersService } from "../orders/orders.service";
import { buyerShownPrice, customerPricing } from "../orders/units-prices-v2";
import {
  BuyerBackorderViewResolver,
  NO_BACKORDER_VIEW,
  maskStockForBuyer,
  type BuyerBackorderView,
} from "../orders/buyer-backorder-view";
import { ReplenishmentService } from "./replenishment.service";
import { PromotionsService } from "../promotions/promotions.service";
import { signableImageKeys } from "../products/product-image-keys";
import type { BuyerProduct } from "@routeflow/types";
import {
  BUYER_INHERITS_FAMILY_CATEGORY,
  buyerCategoryWhere,
  buyerSearchWhere,
  buyerWordsWhere,
} from "./buyer-catalog-where";
import { pageByFamily } from "./buyer-catalog-family";
import { displayCategory, productDisplayName } from "../products/product-display-name";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import {
  buyerVisibilityFor,
  buyerVisibleProductWhere,
  isBuyerVisibleProduct,
  PORTAL_PARENT_SELECT,
} from "./buyer-product-visibility";

/** The stock fields a favourite carries (no remaining count). */
const pickStock = (
  s: Pick<BuyerProduct, "stockStatus" | "canBackorder">,
): Partial<Pick<BuyerProduct, "stockStatus" | "canBackorder">> => ({
  stockStatus: s.stockStatus,
  canBackorder: s.canBackorder,
});

/** Max images presigned per product for the tile's dot-pager (P5-02). */
const MAX_TILE_IMAGES = 4;

// #2703: the catalog row shape is shared with web + mobile — one declaration in @routeflow/types.
export type { BuyerProduct } from "@routeflow/types";

@Injectable()
export class BuyerCatalogService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly productsService: ProductsService,
    private readonly storage: StorageService,
    private readonly visibility: RegulatedVisibilityService,
    private readonly ordersService: OrdersService,
    private readonly replenishment: ReplenishmentService,
    private readonly promotions: PromotionsService,
    private readonly backorderView: BuyerBackorderViewResolver,
    private readonly restrictions: SellingRestrictionsService,
  ) {}

  /** S19: the customer's tier maps and (flag.units_prices_v2 only) typed pack prices, as the order create reads them. */
  private pricing(
    customerId: string,
    productIds: string[],
    customer: Parameters<typeof customerPricing>[3],
    rows: Parameters<typeof customerPricing>[4],
  ) {
    const svc = { prisma: this.prisma, entitlements: this.ordersService.entitlements };
    return customerPricing(svc, customerId, productIds, customer, rows);
  }

  /**
   * Where-fragment matching every product that would surface as a deal: the
   * isDeal merch flag OR coverage by an active promotion's scope. An ALL-scope
   * promo makes the whole catalog a deal ({} matches everything). QTY_BREAK
   * promos count as deals even though their struck price only appears at the
   * qty threshold (the tile shows the rule as a chip).
   */
  private dealsWhere(
    promos: Array<{ scope: string; category: string | null; productIds: string[] }>,
  ): Record<string, unknown> {
    const or: Record<string, unknown>[] = [{ isDeal: true }];
    for (const p of promos) {
      if (p.scope === "ALL") return {};
      if (p.scope === "CATEGORY" && p.category) or.push({ category: p.category });
      if (p.scope === "PRODUCTS" && p.productIds.length > 0) or.push({ id: { in: p.productIds } });
    }
    return { OR: or };
  }

  /**
   * The customer's remembered sticky prices per product (their last agreed
   * operator price). Used to make a sticky UPSELL the effective buyer price so the
   * catalog never reveals the lower base — see {@link effectiveBuyerPrice}.
   */
  private getRememberedPrices(customerId: string) {
    return this.ordersService.getCustomerPriceHistory(customerId);
  }

  /**
   * The availability triple every buyer-facing product carries. Shared by the
   * catalog listing and the single-product detail so a tile and its detail page
   * can never disagree about stock (an OOS tile must stay OOS when opened).
   */
  private deriveStock(
    p: {
      currentStock?: unknown;
      lowStockThreshold?: unknown;
    },
    view: BuyerBackorderView,
  ): Pick<BuyerProduct, "inStock" | "stockStatus" | "stockLeft" | "canBackorder"> {
    const stock = Number(p.currentStock ?? 0);
    const lowThreshold = Number(p.lowStockThreshold ?? 5);
    const stockStatus: BuyerProduct["stockStatus"] =
      stock <= 0 ? "OUT_OF_STOCK" : stock <= lowThreshold ? "LOW" : "IN_STOCK";
    const truthful = {
      inStock: stock > 0,
      stockStatus,
      // Whole units only, floor >= 1 so a fractional Decimal never renders
      // "Only 0 left" while status is LOW (stock > 0 by definition here).
      stockLeft: stockStatus === "LOW" ? Math.max(1, Math.floor(stock)) : null,
    };
    // OOS PR2: where the seller hides backorders AND this buyer can backorder, the item looks in
    // stock; for every other buyer the triple above is returned untouched.
    return { ...maskStockForBuyer(truthful, view), canBackorder: view.canBackorder };
  }

  /**
   * The tenant-scoped buyer visibility context: the ids this buyer's selling restrictions hide (product
   * and category rules, variants, label opt-outs) so every surface drops them. One rule read per call; no
   * rules, no extra work. No tenant on the request throws, never unscoped (B1211).
   */
  private buyerVisibility(customerId: string) {
    return buyerVisibilityFor(this.restrictions, this.prisma.getTenantId(), customerId);
  }

  /** The scan lookup's product scope: the one catalog visibility builder with this buyer's hidden ids. */
  async scanVisibilityWhere(customerId: string, tenantId: string) {
    return buyerVisibleProductWhere(
      await buyerVisibilityFor(this.restrictions, tenantId, customerId),
    );
  }

  /** ONE resolution per request (never per product): this buyer's backorder ability and visibility. */
  private resolveBackorderView(customerId: string): Promise<BuyerBackorderView> {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) return Promise.resolve(NO_BACKORDER_VIEW);
    return this.backorderView.resolve({ tenantId, customerId });
  }

  /**
   * Get paginated product catalog with buyer-specific pricing.
   * Strips all seller-internal fields (stock, cost, raw tier prices).
   *
   * For price-based sorts, we must fetch ALL matching products, resolve buyer prices,
   * sort in memory, then paginate. For name sorts, the DB handles ordering natively.
   */
  async getCatalog(
    query: {
      search?: string;
      category?: string;
      page?: number;
      limit?: number;
      sort?: string;
      collection?: "usuals" | "favorites" | "new" | "deals";
      ids?: string[];
      /** One row per main product: `limit` and `total` count rows, a family is never split over pages. */
      group?: "family";
    },
    customerId: string,
    buyerAccountId?: string,
  ) {
    const backorder = await this.resolveBackorderView(customerId);
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const isPriceSort = query.sort === "price_asc" || query.sort === "price_desc";
    const isBestSort = query.sort === "best";
    // An explicit id filter must return EVERY requested product, not a page of
    // them — the cart prices its lines from this response, and a truncated page
    // silently prices the missing lines at 0.
    const byIds = (query.ids?.length ?? 0) > 0;
    const byFamily = query.group === "family" && !byIds;
    // Price + best sorts rank on data resolved in-memory (buyer pricing /
    // replenishment frequency), so fetch ALL matches and paginate after sorting.
    const fetchAll = isPriceSort || isBestSort || byIds || byFamily;

    // W7 gate: hide products in regulated categories the buyer isn't licensed for.
    const { hiddenIds, locked } = await this.visibility.computeGate(customerId);
    // ONE restriction resolution per request: the id filter, the usuals rail and the best-sort all share it.
    const buyerVis = await this.buyerVisibility(customerId);

    // Smart-collection filter → extra AND clauses (query-level so pagination
    // counts stay correct AND the regulated exclusion composes automatically).
    const andWhere: Record<string, unknown>[] = [];
    // Composes with the regulated-visibility gate below, so an id filter can
    // never surface a product the buyer isn't licensed to see.
    if (byIds) {
      andWhere.push({ id: { in: query.ids } });
    }
    if (query.collection === "new") {
      andWhere.push({ isNew: true });
    } else if (query.collection === "deals") {
      andWhere.push(this.dealsWhere(await this.promotions.activeForCatalog()));
    } else if (query.collection === "usuals") {
      const estimates = await this.replenishment.estimates(customerId, undefined, buyerVis);
      const ids = estimates.filter((e) => e.orderCount >= 2).map((e) => e.productId);
      andWhere.push({ id: { in: ids } });
    } else if (query.collection === "favorites" && buyerAccountId) {
      const favs = await this.prisma.forTenant().buyerFavorite.findMany({
        where: { buyerAccountId, customerId },
        select: { productId: true },
      });
      andWhere.push({ id: { in: favs.map((f) => f.productId) } });
    }

    // One shared buyer-visibility predicate (active + portal-visible + parent visible).
    andWhere.push(buyerVisibleProductWhere(buyerVis) as Record<string, unknown>);
    const opts = {
      ...(hiddenIds.size > 0 ? { excludeTrackedCategoryIds: [...hiddenIds] } : {}),
      andWhere,
    };

    // H6: search and category are judged HERE, not by the staff list's clauses: a family variant stores only its own
    // label ("Classic") and no category, so the buyer must find it by its family's name and under its family's
    // category. The family container itself is never a tile (buyerVisibleProductWhere).
    const search = query.search?.trim();
    const category = query.category?.trim();
    if (category) andWhere.push(buyerCategoryWhere(category));

    const read = (found: Record<string, unknown>[]) =>
      this.productsService.findAll(
        {
          page: fetchAll ? 1 : page,
          limit: fetchAll ? 0 : limit,
        },
        { ...opts, andWhere: [...andWhere, ...found], thumbnails: false },
      );
    let result = await read(search ? [buyerSearchWhere(search)] : []);
    // judged by the total, not the page: every page of one search makes the same choice
    if (search && /\s/.test(search) && !result.meta.total)
      result = await read([buyerWordsWhere(search)]);

    // Load customer's pricing tier
    const customer = await this.prisma
      .forTenant()
      .customer.findFirst({ where: { id: customerId }, select: { pricingTier: true } });

    // Load per-product tier overrides for all products in this page
    const productIds = result.data.map((p: any) => p.id);
    const customerPrices =
      productIds.length > 0
        ? await this.prisma.forTenant().customerPrice.findMany({
            where: { customerId, productId: { in: productIds } },
          })
        : [];
    // S19: tier maps + (flag.units_prices_v2 only) the customer's typed pack prices; flag off = master's values.
    const pc = await this.pricing(customerId, productIds, customer, customerPrices);
    const { defaultTier, cpMap } = pc;

    // Sticky upsell: a remembered above-list price becomes the effective catalog
    // price (hides the base; matches what self-serve checkout charges).
    const priceHist = await this.getRememberedPrices(customerId);

    // Map to buyer-safe objects with resolved pricing
    let products: BuyerProduct[] = result.data.map((p: any) => {
      const effectiveTier = cpMap.get(p.id) ?? defaultTier;
      const buyerPrice = buyerShownPrice(pc.layer(p), p, effectiveTier, priceHist);

      return {
        id: p.id,
        name: productDisplayName(p, p.parent?.name),
        description: p.description,
        sku: p.sku,
        barcode: p.barcode,
        unit: p.unit,
        category: displayCategory(p, p.parent),
        buyerPrice,
        unitsPerBox: p.unitsPerBox ?? null,
        isFeatured: p.isFeatured ?? false,
        isNew: p.isNew ?? false,
        isDeal: p.isDeal ?? false,
        // #2533: only keys under this product's own prefix are listed, and `signPictures` signs from this list.
        imageKeys: signableImageKeys(p.id, p.imageKeys),
        thumbnailUrl: null,
        imageUrls: [],
        ...this.deriveStock(p, backorder),
        ...(byFamily
          ? { family: { id: p.parentProductId ?? p.id, name: p.parent?.name ?? p.name } }
          : {}),
      };
    });

    // Apply sorting
    if (query.sort === "price_asc") {
      products.sort((a, b) => a.buyerPrice - b.buyerPrice);
    } else if (query.sort === "price_desc") {
      products.sort((a, b) => b.buyerPrice - a.buyerPrice);
    } else if (query.sort === "name_desc") {
      products.sort((a, b) => b.name.localeCompare(a.name));
    } else if (isBestSort) {
      // "Best for you" = the replenishment frequency slice (G10): most-often
      // reordered first, then the one running out soonest, then name.
      const estimates = await this.replenishment.estimates(customerId, undefined, buyerVis);
      const freq = new Map(estimates.map((e) => [e.productId, e]));
      products.sort((a, b) => {
        const ea = freq.get(a.id);
        const eb = freq.get(b.id);
        const oa = ea?.orderCount ?? 0;
        const ob = eb?.orderCount ?? 0;
        if (oa !== ob) return ob - oa;
        const da = ea?.estDaysLeft ?? Number.POSITIVE_INFINITY;
        const db = eb?.estDaysLeft ?? Number.POSITIVE_INFINITY;
        if (da !== db) return da - db;
        return a.name.localeCompare(b.name);
      });
    } else if (byFamily) {
      // The database sorts a variant by its own short name ("Mint"); a family row stands under the name it shows.
      products.sort((a, b) => a.name.localeCompare(b.name));
    }
    // name_asc is the default from ProductsService — no additional sort needed

    if (byFamily) {
      const { data, meta } = pageByFamily(products, page, limit);
      return { data: await this.signPictures(data), meta, hiddenCategories: locked };
    }

    // For price/best sorts, manually paginate the fully-sorted result
    if (fetchAll) {
      const total = products.length;
      const start = (page - 1) * limit;
      products = products.slice(start, start + limit);
      return {
        data: await this.signPictures(products),
        meta: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
        },
        hiddenCategories: locked,
      };
    }

    return {
      data: await this.signPictures(products),
      meta: result.meta,
      hiddenCategories: locked,
    };
  }

  /** Signs a page's pictures, after sorting and paging: signing every match took seconds on a large catalog. */
  private signPictures(rows: BuyerProduct[]): Promise<BuyerProduct[]> {
    return Promise.all(
      rows.map(async (p, i) => {
        // the dot pager shows up to 4; in a family's window only the main picture, the first member, has a pager
        const inFamily = !!p.family && rows[i - 1]?.family?.id === p.family.id;
        const keys = p.imageKeys.slice(0, inFamily ? 1 : MAX_TILE_IMAGES);
        const imageUrls = keys.length > 0 ? await this.storage.presignedUrls(keys) : [];
        return { ...p, thumbnailUrl: imageUrls[0] ?? null, imageUrls };
      }),
    );
  }

  /**
   * Category-rail data: total + per-category product counts + smart-collection
   * counts + the locked regulated categories. Every count applies the W7
   * visibility gate so a locked category's products are never countable.
   */
  async getCatalogCounts(customerId: string, buyerAccountId: string) {
    const { hiddenIds, locked } = await this.visibility.computeGate(customerId);
    const gateOr: Record<string, unknown>[] = [];
    // Same NULL trap as products.service.findAll: `notIn` never matches NULL,
    // so keying this on trackedCategoryId zeroed every rail count for
    // untracked products whenever a license-gated category existed.
    if (hiddenIds.size > 0) {
      gateOr.push({ trackedCategoryId: null }, { trackedCategoryId: { notIn: [...hiddenIds] } });
    }
    const countsVis = await this.buyerVisibility(customerId);
    const baseWhere = buyerVisibleProductWhere(
      countsVis,
      gateOr.length > 0 ? { OR: gateOr } : undefined,
    );

    const [total, byCategory, inherited, newCount, favRows, estimates, promos] = await Promise.all([
      this.prisma.forTenant().product.count({ where: baseWhere }),
      this.prisma.forTenant().product.groupBy({
        by: ["category"],
        where: { ...baseWhere, category: { not: null } },
        _count: { _all: true },
      }),
      // H6 / B1608: family variants with no category of their own (null or '') count under
      // the family's category, matching the buyer category filter.
      this.prisma.forTenant().product.findMany({
        where: { AND: [baseWhere, BUYER_INHERITS_FAMILY_CATEGORY] },
        select: { parent: { select: { category: true } } },
      }),
      this.prisma.forTenant().product.count({ where: { ...baseWhere, isNew: true } }),
      this.prisma.forTenant().buyerFavorite.findMany({
        where: { buyerAccountId, customerId },
        select: { productId: true },
      }),
      this.replenishment.estimates(customerId, undefined, countsVis),
      this.promotions.activeForCatalog(),
    ]);

    const usualIds = estimates.filter((e) => e.orderCount >= 2).map((e) => e.productId);
    const favIds = favRows.map((f) => f.productId);
    const [usuals, favorites, deals] = await Promise.all([
      usualIds.length > 0
        ? this.prisma.forTenant().product.count({ where: { ...baseWhere, id: { in: usualIds } } })
        : Promise.resolve(0),
      favIds.length > 0
        ? this.prisma.forTenant().product.count({ where: { ...baseWhere, id: { in: favIds } } })
        : Promise.resolve(0),
      this.prisma
        .forTenant()
        .product.count({ where: { AND: [baseWhere, this.dealsWhere(promos)] } }),
    ]);

    return {
      total,
      categories: mergeCategoryCounts(
        byCategory as Array<{ category: string | null; _count: { _all: number } }>,
        inherited.map((r) => r.parent?.category ?? null),
      ),
      collections: { usuals, favorites, new: newCount, deals },
      lockedCategories: locked,
    };
  }

  /**
   * Get single product detail with buyer-specific pricing and full image URLs.
   */
  async getProductDetail(productId: string, customerId: string) {
    const product = await this.productsService.findOne(productId);
    const backorder = await this.resolveBackorderView(customerId);

    // Buyers must not see inactive/discontinued products
    const visibility = await this.buyerVisibility(customerId);
    if (!isBuyerVisibleProduct(visibility, product as any)) {
      throw new NotFoundException("Product not found");
    }

    // W7 gate: a buyer must not deep-link a product in a locked regulated category.
    const catId = (product as any).trackedCategoryId as string | null;
    if (catId) {
      const { hiddenIds } = await this.visibility.computeGate(customerId);
      if (hiddenIds.has(catId)) throw new NotFoundException("Product not found");
    }

    // Resolve buyer pricing
    const customer = await this.prisma
      .forTenant()
      .customer.findFirst({ where: { id: customerId }, select: { pricingTier: true } });

    // Deactivated variants must never reach a buyer: findOne includes them (it
    // only sorts isActive desc), every other buyer surface lists active products
    // only, and such a row would quote a price whose link dead-ends on this
    // endpoint's own isActive 404.
    // The visibility twin (never an inline copy of the rule, L-167): a variant shows only when sellable, visible
    // and its parent (this product, already visible) is visible.
    const activeVariants: any[] = ((product as any).variants ?? []).filter((v: any) =>
      isBuyerVisibleProduct(visibility, {
        ...v,
        parent: { portalVisible: true, isActive: product.isActive, tenantId: product.tenantId },
      }),
    );
    // Tier overrides for the parent AND every variant row in one query: a variant
    // carrying its own CustomerPrice must price identically here and on its own
    // tile/detail page (getCatalog resolves the tier per product the same way).
    const variantIds: string[] = activeVariants.map((v: any) => v.id);
    const cpOverrides = await this.prisma.forTenant().customerPrice.findMany({
      where: { customerId, productId: { in: [product.id, ...variantIds] } },
    });
    const pc = await this.pricing(customerId, [product.id, ...variantIds], customer, cpOverrides);
    const { defaultTier, cpMap } = pc;
    const effectiveTier = cpMap.get(product.id) ?? defaultTier;
    const priceHist = await this.getRememberedPrices(customerId);
    const buyerPrice = buyerShownPrice(pc.layer(product), product, effectiveTier, priceHist);

    // First entry corresponds to thumbnailUrl (same key, first image) — findOne
    // presigns every image, the listing only the first MAX_TILE_IMAGES.
    const imageUrls: string[] = (product as any).imageUrls ?? [];

    const parentRow = (product as any).parent as { name?: string; category?: string | null } | null;
    return {
      id: product.id,
      name: productDisplayName(product as any, parentRow?.name),
      description: product.description,
      sku: product.sku,
      barcode: product.barcode,
      unit: product.unit,
      category: displayCategory(product as any, parentRow),
      buyerPrice,
      // The merch/box/stock fields the listing returns must be here too: the
      // detail page shares the tile's add-to-cart semantics (boxed => 1 box)
      // and its stock/badge rendering.
      unitsPerBox: product.unitsPerBox ?? null,
      isFeatured: product.isFeatured ?? false,
      isNew: product.isNew ?? false,
      isDeal: product.isDeal ?? false,
      thumbnailUrl: imageUrls[0] ?? null,
      imageUrls,
      imageKeys: product.imageKeys ?? [],
      ...this.deriveStock(product, backorder),
      variants: activeVariants.map((v: any) => ({
        id: v.id,
        // W-3743: a complete name in full, so two flavors with the same short text differ
        name: v.nameIsWhole ? productDisplayName(v, product.name) : v.variantName?.trim() || v.name,
        sku: v.sku,
        buyerPrice: buyerShownPrice(pc.layer(v), v, cpMap.get(v.id) ?? defaultTier, priceHist),
        unit: v.unit,
        // Promo inputs — a variant row's price must go through the same
        // deriveTilePrice the variant's own tile/detail page uses.
        category: v.category ?? null,
        unitsPerBox: v.unitsPerBox ?? null,
      })),
    };
  }

  /**
   * Get distinct active product categories for filter dropdowns.
   */
  async getCategories(customerId: string) {
    const visibility = await this.buyerVisibility(customerId);
    const [own, inherited] = await Promise.all([
      this.prisma.forTenant().product.findMany({
        where: buyerVisibleProductWhere(visibility, { category: { not: null } }),
        select: { category: true },
        distinct: ["category"],
        orderBy: { category: "asc" },
      }),
      // H6 / B1608: a family variant with no category of its own (null or '') sits under its family's.
      this.prisma.forTenant().product.findMany({
        where: buyerVisibleProductWhere(visibility, BUYER_INHERITS_FAMILY_CATEGORY),
        select: { parent: { select: { category: true } } },
      }),
    ]);
    const names = new Set<string>();
    for (const p of own) if (p.category) names.add(p.category);
    for (const p of inherited) if (p.parent?.category) names.add(p.parent.category);
    return [...names].sort((a, b) => a.localeCompare(b));
  }

  // ─── Favorites ──────────────────────────────────────────────────────────────

  /**
   * Get all favorite products for this buyer at this seller, with resolved pricing.
   */
  async getFavorites(buyerAccountId: string, customerId: string) {
    const backorder = await this.resolveBackorderView(customerId);
    const favorites = await this.prisma.forTenant().buyerFavorite.findMany({
      // SA-606 M3: hidden favourites are KEPT (as "no longer available online" stubs) — only the read below decides.
      where: { buyerAccountId, customerId },
      include: {
        // name/category: a family variant is shown as "<Family> - <Variant>" under the family's category (H6).
        product: {
          include: { parent: { select: { ...PORTAL_PARENT_SELECT, name: true, category: true } } },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    // Filter out inactive products + W7-gated regulated products (categories the
    // buyer isn't licensed for) so favorites never leak a hidden product.
    const { hiddenIds } = await this.visibility.computeGate(customerId);
    const liveFavorites = favorites.filter(
      (f) =>
        f.product.isActive &&
        !(f.product.trackedCategoryId && hiddenIds.has(f.product.trackedCategoryId)),
    );
    // The ONE visibility twin decides: a favourite the tenant hid (or whose parent is hidden) is a stub, not a price.
    // A product a selling restriction hides from THIS buyer (a state limit) is hidden completely (owner): the row is
    // dropped, no stub. `restrictedIds` already carries a limited product's variants, so a variant is dropped too.
    const visibility = await this.buyerVisibility(customerId);
    const unrestricted = liveFavorites.filter((f) => !visibility.restrictedIds.has(f.productId));
    const visible = (f: (typeof unrestricted)[number]) =>
      isBuyerVisibleProduct(visibility, f.product as any);
    const activeFavorites = unrestricted.filter(visible);
    const unavailableFavorites = unrestricted.filter((f) => !visible(f));

    // Load customer pricing tier + overrides
    const customer = await this.prisma
      .forTenant()
      .customer.findFirst({ where: { id: customerId }, select: { pricingTier: true } });

    const productIds = activeFavorites.map((f) => f.productId);
    const cpOverrides =
      productIds.length > 0
        ? await this.prisma.forTenant().customerPrice.findMany({
            where: { customerId, productId: { in: productIds } },
          })
        : [];
    const pc = await this.pricing(customerId, productIds, customer, cpOverrides);
    const { defaultTier, cpMap } = pc;
    const priceHist = await this.getRememberedPrices(customerId);

    const stubs = unavailableFavorites.map((f) => ({
      id: f.id,
      productId: f.productId,
      name: productDisplayName(f.product, f.product.parent?.name),
      unavailable: true as const,
      unavailableText: "No longer available online",
      createdAt: f.createdAt,
    }));
    const live = activeFavorites.map((f) => {
      const effectiveTier = cpMap.get(f.productId) ?? defaultTier;
      return {
        unavailable: false as const,
        id: f.id,
        productId: f.productId,
        name: productDisplayName(f.product, f.product.parent?.name),
        sku: f.product.sku,
        unit: f.product.unit,
        category: displayCategory(f.product, f.product.parent),
        buyerPrice: buyerShownPrice(pc.layer(f.product), f.product, effectiveTier, priceHist),
        thumbnailUrl: null as string | null, // thumbnails resolved in catalog listing
        imageKeys: signableImageKeys(f.productId, f.product.imageKeys),
        // Needed so add-to-cart from the mobile favorites screen orders a boxed
        // product as boxes (not loose pieces) — matches getCatalog.
        unitsPerBox: f.product.unitsPerBox ?? null,
        createdAt: f.createdAt,
        // OOS PR2: the SAME derivation as the catalog row, so a favourite and its tile cannot disagree.
        ...pickStock(this.deriveStock(f.product, backorder)),
      };
    });
    return [...live, ...stubs].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }

  /**
   * Add a product to the buyer's favorites.
   */
  async addFavorite(
    buyerAccountId: string,
    customerId: string,
    productId: string,
    tenantId: string,
  ) {
    // Verify the product exists and is active
    const visibility = await buyerVisibilityFor(this.restrictions, tenantId, customerId);
    const product = await this.prisma.forTenant().product.findFirst({
      where: buyerVisibleProductWhere(visibility, { id: productId }),
    });
    if (!product) throw new NotFoundException("Product not found");

    try {
      const fav = await this.prisma.forTenant().buyerFavorite.create({
        data: { buyerAccountId, customerId, productId, tenantId },
      });
      return { id: fav.id, productId, message: "Added to favorites" };
    } catch (err: any) {
      // Unique constraint violation — already favorited
      if (err.code === "P2002") {
        throw new ConflictException("Product is already in favorites");
      }
      throw err;
    }
  }

  /**
   * Remove a product from the buyer's favorites.
   */
  async removeFavorite(buyerAccountId: string, customerId: string, productId: string) {
    const deleted = await this.prisma.forTenant().buyerFavorite.deleteMany({
      where: { buyerAccountId, customerId, productId },
    });
    if (deleted.count === 0) throw new NotFoundException("Favorite not found");
    return { productId, message: "Removed from favorites" };
  }
}

/** Own-category group counts plus variants counted under their family's category. */
function mergeCategoryCounts(
  own: Array<{ category: string | null; _count: { _all: number } }>,
  inheritedCategories: Array<string | null>,
): Array<{ name: string; count: number }> {
  const counts = new Map<string, number>();
  for (const c of own) {
    if (c.category) counts.set(c.category, (counts.get(c.category) ?? 0) + c._count._all);
  }
  for (const cat of inheritedCategories) {
    if (cat) counts.set(cat, (counts.get(cat) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
