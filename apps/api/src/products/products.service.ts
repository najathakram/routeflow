import { API_ERROR_CODES } from "../common/api-error-codes";
import { productCodeInUse } from "./product-code-in-use";
import {
  bareVariantNames,
  stripParentPrefix,
  variantNameSave,
  variantNameWrite,
  type VariantName,
} from "./product-variant-name";
import { productDisplayName, sameName } from "./product-display-name";
import {
  assertSafeProductCategory,
  assertSafeProductNames,
  productCategoryViolation,
  productNameViolation,
} from "../common/text-cell-guards";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { CostingMethod, MovementType, Prisma, StockAlertStatus } from "@prisma/client";
import { applyStockMovements } from "../inventory/stock-movements";
import { pieceCostForWrite } from "../inventory/cost-unit";
import { operatorDeniedGroups } from "../auth/permissions/operator-denied-groups";
import type { PermissionPrincipal } from "../auth/permissions/operator-permissions.service";
import { maySeeCost } from "../common/cost-fields";
import { costVisibleFor } from "../common/cost-read-viewer";
import { PrismaService } from "../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";
import { compressImage } from "../storage/compress.util";
import { AddonService } from "../billing/addon.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { UnitsPricesV2FlagCache, mayInventSku, newProductTierFallback } from "./new-product-tiers";
import { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { FeatureOverrideService } from "../billing/feature-override.service";
import { buildPlanFlagDenial } from "../billing/plan-flag-denial";
import { isDarkFlag } from "../billing/plan-flag-policy";
import { PlanCatalogService } from "../billing/plan-catalog.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { FeatureConfigService } from "../billing/feature-config.service";
import { buildPlanGateBody } from "../billing/plan-gate";
import { denialText } from "../billing/denial-text";
import { CreateProductDto } from "./dto/create-product.dto";
import {
  assertImageKeysReorder,
  firstSignableImageKey,
  isOwnProductImageKey,
  signableImageKeys,
} from "./product-image-keys";
import { UpdateProductDto } from "./dto/update-product.dto";
import {
  assertCostingMethodAllowed,
  effectiveCostingMethod,
} from "../inventory/costing-method-policy";
import { BulkAssignParentDto } from "./dto/bulk-assign-parent.dto";
import { BulkSetMsrpDto } from "./dto/bulk-set-msrp.dto";
import { ListProductsDto } from "./dto/list-products.dto";
import { ImportProductsDto } from "./dto/import-products.dto";
import { isValidItemType, isValidUom, templateByKey } from "../regulated/template-registry";
import { normalizeScanCode } from "@routeflow/scanning";
import { findScanMatches } from "./scan-match";
import { buildProductListWhere, needsLowStockIds } from "./product-list-where";
import { markTopLevelRows, topLevelVariants, topLevelWhere } from "./top-level-list";
import { lowStockProductIds } from "./low-stock-ids";
import type {
  FamilyMovePreviewDto as FamilyMovePreviewResponse,
  FamilyRenameDto,
  ProductIdsForFilterResponse,
} from "@routeflow/types";
import { roundMoney } from "@routeflow/pricing";
import type { FamilyMovePreviewDto } from "./dto/family-move-preview.dto";
import { RULE_TARGETS_MAX_PER_REQUEST as PRODUCT_IDS_CAP } from "../selling-restrictions-admin/dto/rule-targets.dto";
import { assertPackKeepsLevelsValid } from "./unit-pack-rules";
import { lockProductPack } from "../units/tenant-units-lock";
import {
  EXPECTED_PACK_FIELDS,
  LOGGED_AGENT_MAX,
  PRODUCT_PACK_PRECONDITION_REQUIRED_MESSAGE,
  assertPackUnchanged,
  packTenantUnitIdOf,
  sendsExpectedPack,
  unguardedPackChanges,
  type PackPrecondition,
} from "./pack-precondition";
import { isPackIntroduction, type PackReading } from "./pack-intro";
import { applyPiecePrices, priceReadingOf, recordBoxSize } from "./price-reading";
import { applyPackIntroduction } from "./pack-intro-apply";
import { isMsrpBelowWholesale, wholesalePerPiece } from "../common/msrp";
import { TOBACCO_CATEGORY_NAME, isTobaccoCategoryName } from "../common/tobacco-category";
import {
  assertBarcodeAvailable,
  lockBarcodeCodes,
  lockProductRow,
  mapBarcodeUniqueViolation,
  syncProductBarcodesFromLegacy,
  syncProductImagesFromLegacy,
} from "./product-catalog-sync";
import { costChanged, writeCostChanged, type CostVia } from "./cost-audit";
import { onePriceLine, priceActor, writePriceLines, type PriceChange } from "./price-audit";
export { onePriceLine };
import {
  labelIdForText,
  labelNameKey,
  lockLabelCategories,
  syncCategoryLabel,
} from "../product-categories/label-writer";
import { auditTrackedCategoryWrite } from "../tracked-categories/tracked-category-audit";
import { txConflictState } from "../common/tx-retry";
import {
  effectiveCategoryIdsUnder,
  keepLabelsOnReparent,
  planReparentLabels,
} from "../product-labels/keep-labels-on-reparent";
import {
  claimCodes,
  codeClaims,
  peekProductCodes,
  releaseProductCodes,
  restoreProductCodes,
} from "./product-code-release";
import {
  assertNameFree,
  mapNameUniqueViolation,
  nameTakenMessage,
  nameHolder,
} from "./product-name-rules";
import {
  reactivationLockCodes,
  resolveReactivationConflicts,
} from "./product-reactivation-holders";
import {
  activeOrderItemWhere,
  applyProductDelete,
  mapProductDeleteError,
  planProductDelete,
  productHasActiveOrderItems,
  type BulkDeleteSkip,
  type ProductDeleteOutcome,
} from "./product-delete-classify";
import { boundedTenantTx, stockTxBounded } from "../common/stock-tx";
import { assertRefsInTenant } from "../common/assert-refs-in-tenant";
import { lockAndAssertRecipeGuards } from "./recipe-update-guard";
import { withFamilyMark, type FamilyMark } from "./family-regulated";
import { lockFlavorNames, renameFlavors, wholeNamed } from "./family-rename";
import {
  applyFamilyPriceBeforeUpdate,
  familyPricesForNewVariant,
  loadLockedFamilyLadder,
  loadVariantLadders,
  moveFamilyVariants,
  ownRetailTierMoves,
  plannedFamilyMoves,
  hasPriceColumns,
  lockFamilyRow,
  propagateFamilyPrice,
  readFamilyPriceMode,
  IMPORT_FAMILY_PRICING_ON_MESSAGE,
  PRICE_SELECT,
} from "./family-price";
import {
  assertAsLinked,
  assertValidParent,
  LINK_STATE_SELECT,
  linkState,
  parentInvalid,
  PRODUCT_PARENT_REASONS,
  tenantSafeParent,
  tenantSafeParentView,
  type FamilyAssignVia,
  type FamilyLinkStep,
  writeFamilyAssigned,
  type ReparentOptions,
} from "./product-parent";
import { scanReadInclude } from "./scan-product-view";
import {
  activeVariantIds,
  assertParentActiveForReactivation,
  cascadeDeactivate,
  familyHasActiveVariants,
  variantCodes,
} from "./product-family-cascade";
import {
  barcodeRowsToView,
  liveBarcodeRows,
  mirrorableImageKeys,
  parseFocalFromKey,
  synthesizeLegacyBarcodes,
} from "./product-barcode-rules";
import { sameAnyCase } from "../common/any-case";

/** `-fp50x40` → focal point 50% across, 40% down. Omitted if focal is centre. */
function encodeFocalSuffix(focal?: { x: number; y: number }): string {
  if (!focal) return "";
  const x = clampPct(focal.x);
  const y = clampPct(focal.y);
  if (x === 50 && y === 50) return ""; // skip the suffix for the default
  return `-fp${x}x${y}`;
}

function clampPct(n: number): number {
  if (!Number.isFinite(n)) return 50;
  if (n < 0) return 0;
  if (n > 100) return 100;
  return Math.round(n);
}

/**
 * MSRP writes are normalized before they reach Prisma: 0, negative, and
 * non-numeric decimal strings are never stored — a "$0.00" MSRP must render
 * blank per the resolver's contract (common/msrp.ts), so it can't be allowed
 * to reach the column at all. `undefined` (key not sent) passes through so
 * Prisma leaves the column untouched.
 */
function normalizeMsrpForWrite(v: string | null | undefined): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? v : null;
}

/**
 * The tenant costing method (SystemConfig `costing.method`, pos-cost-roles-spec §1)
 * mapped to the per-product `CostingMethod` enum. WEIGHTED_AVERAGE ≙ AVCO.
 */
const TENANT_COSTING_TO_PRODUCT: Record<string, CostingMethod> = {
  WEIGHTED_AVERAGE: CostingMethod.AVCO,
  // SA-804 (1): a tenant whose stored default is the retired FIFO gets AVCO on a NEW product; it never sets FIFO.
  FIFO: CostingMethod.AVCO,
  LAST_COST: CostingMethod.LAST_COST,
};

export type { BulkDeleteSkip };

@Injectable()
export class ProductsService {
  private readonly logger = new Logger(ProductsService.name);
  /** S4: flag.units_prices_v2, cached 30 s per tenant, read before a transaction opens. */
  private readonly unitsPricesV2 = new UnitsPricesV2FlagCache();

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly addonService: AddonService,
    private readonly systemConfig: SystemConfigService,
    // Kept alongside `authority`: buildPlanFlagDenial (the forecasting gate's denial body) reads it.
    private readonly entitlements: EntitlementsService,
    private readonly planCatalog: PlanCatalogService,
    private readonly gateway: RouteFlowGateway,
    // #2198/#2241: the ONE EntitlementAuthority (MSRP + forecasting gates).
    private readonly authority: EntitlementAuthority,
    private readonly featureOverrides: FeatureOverrideService,
    // #2717 M2 (SA-574 Q5): the `mixed_packs` mode read. Optional on purpose — FeatureConfigModule is
    // global, so production always has it; a missing provider reads as mode "off" (no authority).
    @Optional() private readonly featureConfig?: FeatureConfigService,
  ) {}

  /**
   * Tell every operator socket in this tenant that the catalog moved, so a
   * mounted scan/picker/list screen refetches instead of serving a stale price
   * or an archived product for its whole staleTime. Fire-and-forget: a socket
   * failure must never fail the catalog write that already committed.
   */
  private emitProductChanged(
    productId: string | null,
    action: "created" | "updated" | "archived" | "bulk",
  ): void {
    try {
      this.gateway.emitProductUpdated(this.prisma.getTenantId(), { productId, action });
    } catch (err) {
      this.logger.warn(
        `product.updated emit failed (${action}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Public wrapper so a bulk-write caller (e.g. CSV import) can fire ONE coalesced
   * catalog-changed event after its own loop, instead of one per row. */
  emitCatalogBulkChanged(): void {
    this.emitProductChanged(null, "bulk");
  }

  /** The tenant's units-and-prices flag, read as update() reads it (the products import previews the same tiers). */
  async unitsPricesFlagged(): Promise<boolean> {
    return this.unitsPricesV2.isOn(this.entitlements, this.prisma.getTenantId());
  }

  /**
   * MSRP writes are flag-gated INSIDE the service, not on the whole route —
   * gating the whole create/update PATCH would 403 an ordinary product edit for
   * a tenant that never touches MSRP. Callers only invoke this when the DTO
   * actually carries an `msrp` key.
   */
  async assertMsrpAllowed(): Promise<void> {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) return; // no tenant context (e.g. SUPER_ADMIN) — nothing to gate
    // #2198: the ONE evaluation point the flag.msrp route guard uses (overrides + live-mode resolver).
    if (await this.authority.can(tenantId, "flag.msrp")) return;
    const upgrade = await this.planCatalog.upgradeTargetForFlag("flag.msrp").catch(() => ({
      planKey: null,
      planMonthlyPrice: null,
      addonSku: null,
      addonMonthlyPrice: null,
    }));
    throw new ForbiddenException(buildPlanGateBody("flag.msrp", upgrade));
  }

  /**
   * Reorder Point / Reorder Qty are a flag.forecasting feature: their original writer,
   * PATCH /inventory/products/:id/reorder-settings, is @RequirePlanFlag("flag.forecasting").
   * Every other writer (create, update, the bulk import, the CSV importer's file gate) asks
   * THIS, which makes the same decision PlanFlagGuard makes for that route — the
   * EntitlementAuthority verdict, overrides and the DARK_PLAN_FLAGS courtesy allow included — so
   * no writer is an ungated side door. Called only when the payload carries either field.
   */
  async assertReorderAllowed(): Promise<void> {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) return; // no tenant context (e.g. SUPER_ADMIN) — nothing to gate
    if (await this.authority.can(tenantId, "flag.forecasting")) {
      // Ships DARK (DARK_PLAN_FLAGS, PLAN_FLAG_ENFORCEMENT off): the authority allowed by the
      // courtesy, so log the would-deny from ITS OWN resolver (preset + grants − denies — no second
      // plan-lookup path) to make the blast radius readable before the flag is enforced.
      if (isDarkFlag("flag.forecasting")) {
        try {
          const resolved = await this.authority.resolveAll(tenantId);
          if (resolved?.byKey.get("flag.forecasting")?.strict === false) {
            this.logger.warn(
              `reorder gate would deny (dark): flag=flag.forecasting tenant=${tenantId}`,
            );
          }
        } catch {
          // Observation only: a resolver failure never turns an allowed write into a refusal.
        }
      }
      return;
    }
    // The guard's own deny-body builder (override DENY → no upgrade CTA; unresolvable →
    // PLAN_GATE_UNAVAILABLE), so this 403 can never drift from the inventory route's.
    throw await buildPlanFlagDenial(
      {
        featureOverrides: this.featureOverrides,
        entitlements: this.entitlements,
        catalog: this.planCatalog,
        logger: this.logger,
      },
      tenantId,
      "flag.forecasting",
    );
  }

  /**
   * The costing method a NEW product should use (pos-cost-roles-spec §1): an
   * explicit choice on the DTO wins; otherwise fall back to the tenant's
   * configured `costing.method`. Returns `undefined` when the tenant has NOT set
   * one, so the Prisma schema default (AVCO) applies — existing products are
   * never re-costed.
   */
  private async resolveCostingMethod(explicit?: CostingMethod): Promise<CostingMethod | undefined> {
    if (explicit) return explicit; // already refused if retired: create() asserts before this runs
    const tenantMethod = await this.systemConfig.get("costing.method");
    return TENANT_COSTING_TO_PRODUCT[tenantMethod ?? ""] ?? undefined;
  }

  /**
   * Flagging a product as tobacco requires the tenant's "tobacco_dealer"
   * addon. Clearing the flag is always allowed so a tenant whose addon was
   * revoked can still un-flag products.
   */
  async assertCanFlagTobacco(isTobacco?: boolean) {
    if (isTobacco !== true) return;
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) return; // SUPER_ADMIN context
    if (!(await this.addonService.hasAddon(tenantId, "tobacco_dealer"))) {
      throw new ForbiddenException(denialText({ keys: ["tobacco_dealer"] }));
    }
  }

  /** The tenant's Tobacco regulated type, matched by name (case-insensitive). */
  private async findTobaccoCategory(): Promise<{ id: string; name: string } | null> {
    return this.prisma.forTenant().trackedCategory.findFirst({
      where: { name: sameAnyCase(TOBACCO_CATEGORY_NAME) },
      select: { id: true, name: true },
    });
  }

  /**
   * Resolve the tenant's Tobacco type, creating it when absent. The created row
   * mirrors the Phase-4 W1 seed exactly (warn-only: taxType NONE, no license,
   * CA_CDTFA / MONTHLY, SEPARATE_INVOICE) so flagging a first tobacco product
   * never enables tax or license enforcement as a side effect.
   *
   * Seeding that row is a WRITE, and it is NOT in the same transaction as the
   * product write it serves — so `pending` (the request's effective subcategory
   * and regulatory trio) is validated against the row we are ABOUT to seed
   * BEFORE creating it. Without that, a request the section validations reject
   * downstream — e.g. quick-toggling tobacco on a product carrying reg codes
   * from a non-CA_CDTFA section — would 400 and still leave an orphan "Tobacco"
   * type in the Regulated Items nav for a tenant that never had one.
   */
  private async resolveOrCreateTobaccoCategory(
    pending: {
      trackedSubcategoryId: string | null;
      regItemType: string | null;
      regUomCase: string | null;
      regUomUnit: string | null;
    },
    actor: { id?: string | null; impersonatedBy?: string | null } | null = null,
  ): Promise<{ id: string }> {
    const existing = await this.findTobaccoCategory();
    if (existing) return existing;
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) {
      throw new BadRequestException("A tenant context is required to flag tobacco products.");
    }
    const reportTemplate = "CA_CDTFA";
    // A brand-new type has no subcategories, so any subcategory carried by the
    // request belongs to another section — assertSubcategoryInSection would
    // reject it below, which must happen before the seed, not after.
    if (pending.trackedSubcategoryId != null) {
      throw new BadRequestException("Subcategory does not belong to the chosen section.");
    }
    this.assertRegConfigMatchesTemplate({ name: TOBACCO_CATEGORY_NAME, reportTemplate }, pending);
    // Row 430: the seed is a regulated-category write like any other: audited in its own transaction, naming the user
    // whose product write triggered it (and the support session behind them), and saying it was the auto-seed.
    return this.prisma.tenantTransaction(async (tx: Prisma.TransactionClient) => {
      const seeded = await tx.trackedCategory.create({
        data: {
          tenantId,
          name: TOBACCO_CATEGORY_NAME,
          taxType: "NONE",
          requiresLicense: false,
          reportTemplate,
          reportCadence: "MONTHLY",
          invoiceTreatment: "SEPARATE_INVOICE",
          active: true,
        },
      });
      await auditTrackedCategoryWrite(tx, {
        tenantId,
        actor: actor?.id ? { sub: actor.id, impersonatedBy: actor.impersonatedBy ?? null } : null,
        created: true,
        before: null,
        after: seeded,
        via: "tobacco-autoseed",
      });
      return { id: seeded.id };
    });
  }

  /** The tenant this request runs in; the catalog is only ever listed inside one. */
  private requireTenant(): string {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) throw new BadRequestException("A tenant context is required.");
    return tenantId;
  }

  /** W-2207: may this caller see product cost (`maySeeCost`, the one rule)? A deny list that cannot be read hides it. */
  costVisibleFor(viewer: PermissionPrincipal): Promise<boolean> {
    return costVisibleFor(this.prisma, viewer);
  }

  async findAll(
    query: ListProductsDto,
    opts?: { excludeTrackedCategoryIds?: string[]; andWhere?: Record<string, unknown>[] },
  ) {
    const callerTenantId = this.requireTenant();
    const page = Number(query.page ?? 1);
    // limit=0 is the "fetch-all" sentinel used by BuyerCatalogService for
    // price-based sorts (buyer pricing is resolved in-memory so can't use DB ORDER BY).
    // NOTE: the DTO allows it from external callers too (@Min(0) — web pickers
    // relied on it); bounding that is a separate hardening change.
    // Hard-cap at 10_000 to bound memory use either way.
    // P-21: an `ids` read returns every match in one page and ignores `page` / `limit` (the DTO caps it at 200).
    const byIds = !!query.ids?.length;
    const limitRaw = byIds ? query.ids!.length : Number(query.limit ?? 20);
    const fetchAll = limitRaw === 0;
    const limit = fetchAll ? 10_000 : limitRaw;
    const skip = byIds ? 0 : (page - 1) * limit;

    const lowStockIds = needsLowStockIds(query) ? await lowStockProductIds(this.prisma) : undefined;
    const match: any = buildProductListWhere(query, {
      ...opts,
      lowStockIds,
      tenantId: callerTenantId,
    });
    const where: any = query.topLevel ? topLevelWhere(match, callerTenantId) : match;

    // Always include `parent` so the web can compose "<Parent> - <Variant>"
    // display names for line items. The parent row is small (no nested
    // relations) so this is cheap. variants{} is still gated behind
    // includeVariants since it materially expands the payload.
    // B1211 (read side): `tenantId` is selected only to drop a parent / variant from another tenant, and
    // is removed again below, so the response keeps its shape.
    const readTenantId = this.prisma.getTenantId();
    const includeRelations = {
      parent: {
        // `category`: a family variant has none of its own; the buyer catalog shows the family's (H6).
        select: {
          id: true,
          name: true,
          kind: true,
          portalVisible: true,
          category: true,
          tenantId: true,
        },
      },
      // #2717 M1 (SA-572b Q5): additive barcodes[] on the list too (rows, else synthesized below).
      barcodes: { orderBy: { level: "asc" as const } },
      ...(query.includeVariants
        ? {
            variants: {
              where: { isActive: true, ...(readTenantId ? { tenantId: readTenantId } : {}) },
              orderBy: { variantName: "asc" as const },
            },
          }
        : {}),
      ...(query.topLevel ? { variants: topLevelVariants(match, callerTenantId) } : {}),
    };

    const [data, total] = await Promise.all([
      this.prisma.forTenant().product.findMany({
        where,
        skip,
        take: limit,
        // IF-9a: id breaks name ties so offset paging never repeats or skips a row.
        orderBy: [{ name: "asc" }, { id: "asc" }],
        include: includeRelations,
      }),
      this.prisma.forTenant().product.count({ where }),
    ]);

    // Attach thumbnailUrl (first image only) for list/grid display without loading all images
    const enriched = await Promise.all(
      data.map(async (p) => {
        // #2533: only a key under this product's own prefix is ever signed.
        const thumbKey = firstSignableImageKey(p.id, p.imageKeys);
        const thumbnailUrl = thumbKey ? await this.storage.presignedUrl(thumbKey) : null;
        // #2717 M1 (SA-572b Q5): rows first, else synthesized from the legacy columns.
        const pBarcodeRows = (p as { barcodes?: unknown[] }).barcodes ?? [];
        const barcodes =
          pBarcodeRows.length > 0
            ? barcodeRowsToView(pBarcodeRows as Parameters<typeof barcodeRowsToView>[0])
            : synthesizeLegacyBarcodes({ barcode: p.barcode, unitsPerBox: p.unitsPerBox });
        return {
          ...p,
          imageKeys: signableImageKeys(p.id, p.imageKeys),
          parent: tenantSafeParentView(p.parent, readTenantId),
          thumbnailUrl,
          barcodes,
        };
      }),
    );

    const db = this.prisma.forTenant();
    return {
      data: query.topLevel
        ? await markTopLevelRows(db, enriched, match, callerTenantId, (key) =>
            this.storage.presignedUrl(key),
          )
        : enriched,
      meta: {
        total,
        // the rows are main products; this is every product the filters match, as the list counts without topLevel
        ...(query.topLevel ? { products: await db.product.count({ where: match }) } : {}),
        page: fetchAll || byIds ? 1 : page,
        limit: fetchAll ? total : limit,
        totalPages: fetchAll ? 1 : Math.ceil(total / limit),
      },
    };
  }

  /**
   * Row 509: GET /products/ids — the ids of EVERY product the list filters (search, category, stock filter,
   * portalVisible, section, isActive, isTobacco) match, for the catalog's "Select all N matching" and the rule
   * pickers. The SAME where-clause as `findAll` (`buildProductListWhere`), in the list's order, ids only; `page` /
   * `limit` are ignored. At most RULE_TARGETS_MAX_PER_REQUEST ids come back; `total` is every match and `capped`
   * says some were left out. `includeVariants` only widens each list row's payload, never the matches, so it has
   * no effect here.
   */
  async findIds(query: ListProductsDto): Promise<ProductIdsForFilterResponse> {
    const callerTenantId = this.requireTenant();
    const lowStockIds = needsLowStockIds(query) ? await lowStockProductIds(this.prisma) : undefined;
    const where: any = buildProductListWhere(query, { lowStockIds, tenantId: callerTenantId });
    const db = this.prisma.forTenant();
    const [rows, total] = await Promise.all([
      db.product.findMany({
        where,
        select: { id: true },
        orderBy: [{ name: "asc" }, { id: "asc" }],
        take: PRODUCT_IDS_CAP,
      }),
      db.product.count({ where }),
    ]);
    return { ids: rows.map((r: { id: string }) => r.id), total, capped: total > PRODUCT_IDS_CAP };
  }

  /**
   * Distinct category strings for this tenant, for autocomplete. Trimmed,
   * de-duplicated case-insensitively (first casing wins), sorted. Rides the
   * `@@index([category])` — no product rows or thumbnails are materialized.
   */
  async listCategories(): Promise<string[]> {
    const rows = await this.prisma.forTenant().product.findMany({
      where: { category: { not: null } },
      select: { category: true },
      distinct: ["category"],
      orderBy: { category: "asc" },
    });
    const seen = new Set<string>();
    const out: string[] = [];
    for (const { category } of rows) {
      const trimmed = category?.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(trimmed);
    }
    return out.sort((a, b) => a.localeCompare(b));
  }

  async findOne(id: string) {
    // B1211 (read side): a variant / parent link is only followed inside THIS tenant, so a link that
    // predates the write-time parent check can never hand back another tenant's row.
    const readTenantId = this.prisma.getTenantId();
    const product = await this.prisma.forTenant().product.findUnique({
      where: { id },
      include: {
        variants: {
          ...(readTenantId ? { where: { tenantId: readTenantId } } : {}),
          orderBy: [{ isActive: "desc" as const }, { variantName: "asc" as const }],
        },
        parent: true,
        // Phase 4: the assigned regulated ("separately handled") section +
        // subcategory, shown on the product detail. Null for standard products.
        trackedCategory: { select: { id: true, name: true } },
        trackedSubcategory: { select: { id: true, name: true, trackedCategoryId: true } },
        // #2717 M1 (SA-572b Q5): rows first; synthesized from the legacy columns below when empty.
        barcodes: { orderBy: { level: "asc" as const } },
        images: { orderBy: { sortOrder: "asc" as const } },
      },
    });
    if (!product) throw new NotFoundException("Product not found");
    // Attach presigned image URLs so the frontend can render them directly. #2533: only keys under
    // this product's own prefix are returned or signed; imageUrls[i] still lines up with imageKeys[i].
    const imageKeys = signableImageKeys(product.id, product.imageKeys);
    const imageUrls = imageKeys.length > 0 ? await this.storage.presignedUrls(imageKeys) : [];
    // P5-03: operator waitlist count — additive, buyer-facing DTOs never see it.
    const stockAlertCount = await this.prisma.forTenant().stockAlert.count({
      where: { productId: id, status: StockAlertStatus.PENDING },
    });
    // #2717 M1 (SA-572b Q5): additive read-model fallback. Rows exist (post-backfill or a fresh
    // dual-write) -> map them; NO rows yet -> synthesize from the legacy columns (origin "LEGACY").
    // The presigned-url map below reuses the SAME imageKeys/imageUrls pairing above (never a second
    // presign of the same key).
    const urlByKey = new Map(imageKeys.map((k, i) => [k, imageUrls[i] ?? null]));
    const barcodeRows = liveBarcodeRows(product.barcodes);
    const imageRows = product.images ?? [];
    const barcodes =
      barcodeRows.length > 0
        ? barcodeRowsToView(barcodeRows)
        : synthesizeLegacyBarcodes({ barcode: product.barcode, unitsPerBox: product.unitsPerBox });
    // #2728 M1 follow-up (SA-572f, amendment 1 — FINAL): a PER-KEY merge over
    // mirrorableImageKeys(product), not an all-or-nothing switch on imageRows.length. A key the
    // dual-write's per-key belt skipped (held by another product) or that's simply never had a row
    // created for it yet still renders — via its LEGACY fallback — right alongside the keys that do
    // have rows, so an edit that (correctly) leaves some keys row-less never blanks the gallery.
    const mirrorKeys = mirrorableImageKeys(product.id, product.imageKeys);
    const imageRowByKey = new Map(imageRows.map((row) => [row.storageKey, row]));
    const images = mirrorKeys.map((key, index) => {
      const existingRow = imageRowByKey.get(key);
      if (existingRow) {
        return {
          storageKey: existingRow.storageKey,
          url: urlByKey.get(existingRow.storageKey) ?? null,
          focalX: existingRow.focalX,
          focalY: existingRow.focalY,
          sortOrder: existingRow.sortOrder,
          isPrimary: existingRow.isPrimary,
          altText: existingRow.altText,
          origin: "ROW" as const,
        };
      }
      const focal = parseFocalFromKey(key);
      return {
        storageKey: key,
        url: urlByKey.get(key) ?? null,
        focalX: focal ? focal.x : null,
        focalY: focal ? focal.y : null,
        sortOrder: index,
        isPrimary: index === 0,
        altText: null,
        origin: "LEGACY" as const,
      };
    });
    // SA-797: the tenant unit the pack word names when the form opens; a save carrying `unit` sends it back.
    const packTenantUnitId = readTenantId
      ? await packTenantUnitIdOf(this.prisma.forTenant(), readTenantId, product.unit)
      : null;
    return {
      ...product,
      parent: tenantSafeParent(product.parent, readTenantId),
      imageKeys,
      imageUrls,
      stockAlertCount,
      barcodes,
      images,
      packTenantUnitId,
      // W-1964: the server says whether the product holds stock (a deficit counts: it is re-valued too), so the
      // costing-method picker can warn before a switch. The web only prints it.
      hasStock: !new Prisma.Decimal(product.currentStock ?? 0).isZero(),
    };
  }

  async uploadImage(
    id: string,
    buffer: Buffer,
    originalName: string,
    mimetype: string,
    /**
     * Focal point as integer percentages (0..100). Encoded into the
     * storage key as `-fp<X>x<Y>` so the frontend can recover it from
     * the URL without a DB schema change. Defaults to centre.
     */
    focal?: { x: number; y: number },
  ): Promise<{ key: string; url: string }> {
    const product = await this.prisma.forTenant().product.findUnique({ where: { id } });
    if (!product) throw new NotFoundException("Product not found");

    const compressed = await compressImage(buffer, mimetype);
    const fpSuffix = encodeFocalSuffix(focal);
    const key = `products/${id}/${crypto.randomUUID()}${fpSuffix}.${compressed.ext}`;
    await this.storage.upload(key, compressed.buffer, compressed.mimeType);

    // Append key to the product's imageKeys array (#2717 M1: dual-write the row in the same tx).
    const tenantIdForUpload = this.prisma.getTenantId();
    if (!tenantIdForUpload) throw new BadRequestException("No tenant context");
    await this.prisma.tenantTransaction(async (tx: any) => {
      // Sync from the value the UPDATE actually wrote (it holds the row lock until commit), never
      // from the earlier read: a concurrent upload's push would otherwise be missing from the rows.
      const written = await tx.product.update({
        where: { id },
        data: { imageKeys: { push: key } },
        select: { imageKeys: true },
      });
      await syncProductImagesFromLegacy(tx, {
        tenantId: tenantIdForUpload,
        productId: id,
        imageKeys: written.imageKeys,
      });
    });

    const url = await this.storage.presignedUrl(key);
    return { key, url };
  }

  async deleteImage(id: string, key: string): Promise<void> {
    const product = await this.prisma.forTenant().product.findUnique({ where: { id } });
    if (!product) throw new NotFoundException("Product not found");
    if (!product.imageKeys.includes(key)) {
      throw new NotFoundException("Image not found on this product");
    }

    // Remove from R2. #2533: only a file under this product's own prefix is ever deleted; a key
    // planted before the write guard (another tenant's file) is unlinked below but never deleted.
    if (isOwnProductImageKey(id, key)) await this.storage.delete(key);

    // Remove key from array (#2717 M1: dual-write the row in the same tx).
    const tenantIdForDelete = this.prisma.getTenantId();
    if (!tenantIdForDelete) throw new BadRequestException("No tenant context");
    const nextImageKeysDel = product.imageKeys.filter((k) => k !== key);
    await this.prisma.tenantTransaction(async (tx: any) => {
      const written = await tx.product.update({
        where: { id },
        data: { imageKeys: nextImageKeysDel },
        select: { imageKeys: true },
      });
      await syncProductImagesFromLegacy(tx, {
        tenantId: tenantIdForDelete,
        productId: id,
        imageKeys: written.imageKeys,
      });
    });
    return;
  }

  /**
   * Resolves a scanned code to a product across all three scannable identities
   * — case `barcode`, case `sku`, or the retail-unit `unitSku`.
   *
   * Matching is done against the CANDIDATE SET from `normalizeScanCode`, not
   * the literal string: the same physical label decodes differently on
   * different hardware (iOS reports a UPC-A as a 13-digit EAN-13 with a leading
   * zero; the web decoders report 12 digits), so an exact-equality lookup 404s
   * on products that plainly exist. `pickBestScanMatch` keeps the winner
   * deterministic when several rows match.
   */
  async findByBarcode(code: string) {
    const candidates = normalizeScanCode(code);
    if (candidates.length === 0) throw new NotFoundException("Product not found");

    // B1211 (read side): only this tenant's variants and parent are followed (see findOne).
    const readTenantId = this.prisma.getTenantId();
    const hit = await findScanMatches(
      this.prisma.forTenant(),
      candidates,
      {},
      scanReadInclude(readTenantId),
    );
    if (!hit) throw new NotFoundException("Product not found");
    return {
      ...hit.product,
      parent: tenantSafeParent(hit.product.parent, readTenantId),
      scanMatch: hit.scanMatch,
    };
  }

  /**
   * Read-only identity checks shared by create() and update(), public so a preview (the CSV
   * import dry run) can ask the same questions without writing. Name uniqueness is scoped by
   * parent, matching the partial unique indexes (variant_name_per_parent): a standalone product
   * is unique among standalone products, a variant among its siblings. A case sku / barcode must
   * not collide with another product's sku|barcode (resp.) or unit code — a sku equal to another
   * product's barcode stays allowed (pre-existing; findByBarcode ranks barcode > sku). A unit code
   * must not collide with ANY product's sku/barcode/unitSku. `excludeId` is the product being
   * updated. Throws exactly what create()/update() always threw.
   */
  async assertIdentityAvailable(
    p: {
      /** The name as people see it (W-3743); `family` is the family's own name. */
      name?: string;
      family?: string | null;
      /** A preview of a plain rename of this product: `name` is as sent, and judged as update() would. */
      renames?: Parameters<ProductsService["nameAfterUpdate"]>[0];
      parentProductId?: string | null;
      sku?: string;
      barcode?: string;
      unitSku?: string | null;
    },
    excludeId?: string,
  ): Promise<void> {
    const db = this.prisma.forTenant().product;
    const notSelf = excludeId ? { id: { not: excludeId } } : {};
    const tenantId = this.prisma.getTenantId() as string;
    if (p.renames && p.name !== undefined) {
      const { parentProductId } = p.renames;
      const parent = parentProductId
        ? await db.findFirst({ where: { id: parentProductId }, select: { name: true } })
        : null;
      const family = parent?.name ?? null;
      const stored = { ...p.renames, parent };
      const next = await this.nameAfterUpdate(stored, parentProductId, family, { name: p.name });
      p = { ...p, family, name: next.nameMoves ? next.shownName : undefined };
    }
    if (p.name !== undefined) {
      const { name, family, parentProductId = null } = p;
      const excludeIds = excludeId ? [excludeId] : [];
      // SA-603a: an INACTIVE product never holds a name or a code (released in the write tx).
      const named = { tenantId, name, family, parentProductId, excludeIds, isNew: !excludeId };
      if (await nameHolder(this.prisma.forTenant(), named)) {
        throw new ConflictException(
          nameTakenMessage(stripParentPrefix(p.name, p.family), !!p.parentProductId),
        );
      }
    }
    if (p.sku) {
      const clash = await db.findFirst({
        where: { OR: [{ sku: p.sku }, { unitSku: p.sku }], isActive: true, ...notSelf },
      });
      if (clash) throw productCodeInUse("sku", "SKU already exists");
    }
    if (p.barcode) {
      const clash = await db.findFirst({
        where: {
          OR: [{ barcode: p.barcode }, { unitSku: p.barcode }],
          isActive: true,
          ...notSelf,
        },
      });
      if (clash) throw productCodeInUse("barcode", "Barcode already exists");
    }
    if (p.unitSku) {
      const clash = await db.findFirst({
        where: {
          OR: [{ unitSku: p.unitSku }, { sku: p.unitSku }, { barcode: p.unitSku }],
          isActive: true,
          ...notSelf,
        },
        select: { id: true },
      });
      if (clash) {
        throw productCodeInUse(
          "unitSku",
          "Unit code already used by another product's SKU, barcode, or unit code",
        );
      }
    }
  }

  async create(
    dto: CreateProductDto,
    options?: {
      suppressEmit?: boolean;
      actorId?: string | null;
      actorName?: string | null;
      /** The support session behind the actor, named on the audit row of a first-tobacco auto-seed (row 430). */
      impersonatedBy?: string | null;
      /** SA-823 R11: which door created this product under a parent; the row is written in the create transaction. */
      reparentVia?: FamilyAssignVia;
      /** The catalog copy: `name` is a complete name already, taken over with its flavor (or none) as it is. */
      nameIsWhole?: boolean;
      /** W-4027: the import this belongs to. Its Undo leaves the product on its own. */
      linkId?: string;
      /** W-4043: the mark an import's preview worked out; null = the file says No, and the variants give none. */
      mark?: FamilyMark | null;
    },
  ) {
    // SA-823 R11: a product born under a parent is audited with its door; refuse before any read or write.
    if (dto.parentProductId && !options?.reparentVia) {
      throw new Error(
        "ProductsService.create with parentProductId requires options.reparentVia (the audit row names its door)",
      );
    }
    // B1: a variant stores its BARE label; strip a composed "<parent> - <label>" first, so the guard and the name
    // uniqueness check below judge what will actually be stored.
    const sentNames = { name: dto.name, variantName: dto.variantName };
    const familyName = await bareVariantNames(this.prisma.forTenant(), dto, dto.parentProductId);
    assertSafeProductNames(dto); // B964-2: a formula-led name/variantName is refused before any read or write
    const skuText = dto.name;
    // W-3743: a new product of a family gets its complete name; the flavor sits beside it.
    const names = !dto.parentProductId
      ? undefined
      : options?.nameIsWhole
        ? { name: sentNames.name, variantName: sentNames.variantName ?? null, nameIsWhole: true }
        : variantNameWrite(null, familyName, sentNames);
    Object.assign(dto, names && { name: names.name, variantName: names.variantName });
    const shownName = names
      ? productDisplayName({ ...names, parentProductId: dto.parentProductId }, familyName)
      : dto.name;
    assertCostingMethodAllowed(dto.costingMethod); // SA-804 (1): FIFO/LIFO are retired: 400 COSTING_METHOD_RETIRED before any read or write
    // B990: the typed free-text category too, UNCONDITIONALLY: even with a structured subcategory chosen or a parent without one
    // the written value can still be the typed text, and checking at the top is before any read or write.
    if (dto.category !== undefined) assertSafeProductCategory(dto.category);
    // 681 site 16: a client-sent tracked category must be this tenant's own, proven before any tx.
    await assertRefsInTenant(this.prisma, { trackedCategoryIds: [dto.trackedCategoryId] });
    await this.assertCanFlagTobacco(dto.isTobacco);
    if (dto.msrp !== undefined) await this.assertMsrpAllowed();
    if (dto.reorderPoint !== undefined || dto.reorderQty !== undefined) {
      await this.assertReorderAllowed();
    }
    // Name (scoped by parent) and sku/barcode/unitSku collisions — see assertIdentityAvailable.
    await this.assertIdentityAvailable({
      name: shownName,
      family: familyName,
      parentProductId: dto.parentProductId ?? null,
      sku: dto.sku,
      barcode: dto.barcode,
      unitSku: dto.unitSku,
    });
    // S4: one cached read of flag.units_prices_v2, before the transaction opens.
    const unitsV2 = await this.unitsPricesV2.isOn(this.entitlements, this.prisma.getTenantId());
    // Auto-generate a SKU if none supplied: first 3 alpha chars of name + 4 hex digits
    // (a flagged tenant keeps a blank SKU empty — "" is stored as NULL, which never collides)
    if (!dto.sku && !mayInventSku(unitsV2)) dto.sku = undefined;
    else if (!dto.sku) {
      const prefix = skuText
        .replace(/[^a-zA-Z]/g, "")
        .slice(0, 3)
        .toUpperCase()
        .padEnd(3, "X");
      const suffix = Math.floor(Math.random() * 0xffff)
        .toString(16)
        .toUpperCase()
        .padStart(4, "0");
      dto.sku = `${prefix}-${suffix}`;
    }
    // Variant creation inherits the parent family's defaults for every field the
    // DTO left unset — price tiers, category, case size, costing method, standard
    // cost, tobacco flag (mirrors the import module's variant resolution, so ALL
    // clients get the same behavior). DTO-explicit values always win.
    let parent = dto.parentProductId
      ? await this.prisma.forTenant().product.findFirst({
          where: { id: dto.parentProductId },
          select: {
            id: true,
            priceTier2: true,
            priceTier3: true,
            priceTier4: true,
            priceTier5: true,
            category: true,
            unitsPerBox: true,
            costingMethod: true,
            standardCost: true,
            isTobacco: true,
            trackedCategoryId: true,
            trackedSubcategoryId: true,
            regItemType: true,
            regUomCase: true,
            regUomUnit: true,
          },
        })
      : null;
    if (dto.parentProductId && !parent) {
      throw parentInvalid(PRODUCT_PARENT_REASONS.NOT_FOUND, "Parent product not found");
    }
    const isInherited = dto.trackedCategoryId === undefined && options?.mark !== null;
    // an import can take the main out of its type, or into another, after this row: then only the type is planned
    const isOtherType =
      !!options?.mark && options.mark.trackedCategoryId !== parent?.trackedCategoryId;
    if (parent && isInherited && (options?.mark || dto.isTobacco !== true)) {
      const tenant = this.prisma.getTenantId();
      parent = await withFamilyMark(this.prisma.forTenant(), tenant, parent, options?.mark);
    }
    // Phase 4: regulated section + subcategory. Explicit DTO wins; when the DTO
    // omits the section entirely, a variant inherits the parent family's pair
    // (kept together so they stay same-section). Absent/"" section → null.
    // The regulatory reporting trio inherits alongside the section pair, but each
    // of its three fields still falls back to the parent independently — a
    // variant can override just its case UoM, say, without breaking away from
    // the parent's section.
    const regulated: {
      trackedCategoryId: string | null;
      trackedSubcategoryId: string | null;
      regItemType: string | null;
      regUomCase: string | null;
      regUomUnit: string | null;
    } =
      dto.trackedCategoryId === undefined && parent && !isOtherType
        ? {
            trackedCategoryId: parent.trackedCategoryId ?? null,
            trackedSubcategoryId: parent.trackedSubcategoryId ?? null,
            regItemType:
              dto.regItemType !== undefined ? dto.regItemType : (parent.regItemType ?? null),
            regUomCase: dto.regUomCase !== undefined ? dto.regUomCase : (parent.regUomCase ?? null),
            regUomUnit: dto.regUomUnit !== undefined ? dto.regUomUnit : (parent.regUomUnit ?? null),
          }
        : {
            trackedCategoryId: dto.trackedCategoryId ?? options?.mark?.trackedCategoryId ?? null,
            trackedSubcategoryId: dto.trackedSubcategoryId ?? null,
            regItemType: dto.regItemType ?? null,
            regUomCase: dto.regUomCase ?? null,
            regUomUnit: dto.regUomUnit ?? null,
          };
    // ── Compliance-pack sync: Category is the ONE axis; isTobacco is a derived
    // mirror of membership in the tenant's Tobacco type. An isTobacco-only create
    // (no category sent — legacy clients / quick flows) is sugar for "put it in
    // the Tobacco type"; when a category IS sent, the category wins.
    let isTobacco = dto.isTobacco ?? parent?.isTobacco ?? false;
    if (regulated.trackedCategoryId == null && dto.isTobacco === true) {
      // The end state is handed to the resolver so it can validate BEFORE
      // seeding a first Tobacco type — the assertions below run after it.
      const tobacco = await this.resolveOrCreateTobaccoCategory(
        {
          trackedSubcategoryId: regulated.trackedSubcategoryId,
          regItemType: regulated.regItemType,
          regUomCase: regulated.regUomCase,
          regUomUnit: regulated.regUomUnit,
        },
        { id: options?.actorId, impersonatedBy: options?.impersonatedBy },
      );
      regulated.trackedCategoryId = tobacco.id;
      isTobacco = true;
    } else if (regulated.trackedCategoryId != null) {
      const cat = await this.prisma.forTenant().trackedCategory.findFirst({
        where: { id: regulated.trackedCategoryId },
        select: { name: true },
      });
      // a family's flag goes on as it is, also when the type has another name now
      isTobacco = isTobaccoCategoryName(cat?.name) || (isInherited && !!parent?.isTobacco);
    }
    await this.assertSubcategoryInSection(
      regulated.trackedCategoryId,
      regulated.trackedSubcategoryId,
    );
    await this.assertRegConfigValid({
      trackedCategoryId: regulated.trackedCategoryId,
      regItemType: regulated.regItemType,
      regUomCase: regulated.regUomCase,
      regUomUnit: regulated.regUomUnit,
    });
    // One-category-axis rule: a regulated product's category IS its structured
    // (per-type) category name — synced server-side so every category surface
    // (filters, analytics, buyer facets) shows "Zyn", never the type name.
    let syncedCategory: string | undefined;
    if (regulated.trackedSubcategoryId) {
      const sub = await this.prisma.forTenant().trackedSubcategory.findFirst({
        where: { id: regulated.trackedSubcategoryId },
        select: { name: true },
      });
      syncedCategory = sub?.name;
    }
    // #2717 M1 (SA-572b Q4/Q6): the resolved costingMethod is computed OUTSIDE the transaction
    // below (it may call resolveCostingMethod, which itself reads/writes SystemConfig) so the tx
    // body stays a plain product-create + barcode-row sync.
    // SA-804 (1): a variant that inherits a parent still stored as FIFO/LIFO takes the AVCO that parent is
    // costed as, never the retired value (an explicit retired dto value was already refused at the top).
    const resolvedCostingMethod = parent
      ? (dto.costingMethod ?? effectiveCostingMethod(parent.costingMethod))
      : await this.resolveCostingMethod(dto.costingMethod);
    const resolvedUnitsPerBox = dto.unitsPerBox ?? parent?.unitsPerBox ?? undefined;
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) throw new BadRequestException("No tenant context");
    // #2717 M2 (SA-574 Q2): a variant of a family takes the family's ladder while the mode is on.
    const familyMode = dto.parentProductId
      ? await readFamilyPriceMode(this.featureConfig, tenantId)
      : "off";
    const tierFallback = newProductTierFallback(unitsV2, dto.pricePerUnit);
    // Row 232 (SA-855): every lock below waits at most 5 s (55P03 -> the coded 503), never the whole time another
    // writer holds a code; a single attempt, the client retries on Retry-After.
    const created = await boundedTenantTx(this.prisma, async (tx: any) => {
      // SA-572b Q4/SA-572c: lock the code BEFORE the create — otherwise a concurrent create of the
      // same code races on the legacy unique index and surfaces a raw P2002 instead of a 409.
      await claimCodes(tx, {
        tenantId,
        productId: null,
        actorId: options?.actorId ?? null,
        codes: codeClaims(dto, null),
      });
      // SA-603a (a): the active-only name check again, under the name lock (code locks first, house order).
      await assertNameFree(tx, {
        tenantId,
        parentProductId: dto.parentProductId ?? null,
        name: shownName,
        family: familyName,
        excludeId: null,
        isNew: true,
      });
      if (dto.barcode) {
        await lockBarcodeCodes(tx, tenantId, [dto.barcode]);
        await assertBarcodeAvailable(tx, { tenantId, productId: null, code: dto.barcode });
      }
      // The parent is judged under its row lock, the same check update() and bulkAssignParent() use: it must
      // exist in THIS tenant, be active and standalone. A FAMILY parent makes the new row a VARIANT.
      let parentKind: string | null = null;
      if (dto.parentProductId) {
        await lockFamilyRow(tx, tenantId, dto.parentProductId);
        ({ parentKind } = await assertValidParent(tx, {
          tenantId,
          id: null,
          parentId: dto.parentProductId,
        }));
      }
      // The family's five columns, read under its row lock (family-price.ts), or today's inheritance.
      const priceColumns =
        dto.parentProductId && familyMode === "on"
          ? await familyPricesForNewVariant(tx, {
              tenantId,
              familyId: dto.parentProductId,
              dto,
              unitsPerBox: resolvedUnitsPerBox,
              flagged: unitsV2,
            })
          : {
              pricePerUnit: dto.pricePerUnit,
              priceTier2: dto.priceTier2 ?? (parent ? parent.priceTier2.toString() : tierFallback),
              priceTier3: dto.priceTier3 ?? (parent ? parent.priceTier3.toString() : tierFallback),
              priceTier4: dto.priceTier4 ?? (parent ? parent.priceTier4.toString() : tierFallback),
              priceTier5: dto.priceTier5 ?? (parent ? parent.priceTier5.toString() : tierFallback),
            };
      // W-2207: a cost typed per a unit ("pack", "base") is read at the pack this create gives the product.
      const costTyped =
        dto.per !== undefined && dto.standardCost != null
          ? String(
              await pieceCostForWrite(tx, {
                productId: null,
                pack: {
                  unit: dto.unit,
                  unitsPerBox: resolvedUnitsPerBox,
                  pricePerUnit: dto.pricePerUnit ?? 0,
                },
                cost: dto.standardCost,
                fields: dto,
              }),
            )
          : dto.standardCost;
      let row;
      try {
        row = await tx.product.create({
          data: {
            name: dto.name,
            ...(names?.nameIsWhole ? { nameIsWhole: true } : {}),
            sku: dto.sku,
            barcode: dto.barcode,
            unitSku: dto.unitSku,
            unit: dto.unit,
            ...priceColumns,
            category: syncedCategory ?? dto.category ?? parent?.category ?? undefined,
            description: dto.description,
            isActive: dto.isActive,
            // Inherited-from-parent tobacco skips the addon re-check (top of create):
            // the parent already passed it when IT was flagged. `isTobacco` here is
            // the mirror-derived value computed above (category is the one axis).
            isTobacco,
            costingMethod: resolvedCostingMethod,
            standardCost: costTyped ?? parent?.standardCost?.toString(),
            // MSRP (suggested retail price) — per PIECE, display-only, never money math.
            // 0/negative are normalized to null (never rendered as $0.00).
            msrp: normalizeMsrpForWrite(dto.msrp),
            unitsPerBox: resolvedUnitsPerBox,
            // B858: part of the one create write — never a follow-up update (atomic).
            reorderPoint: dto.reorderPoint,
            reorderQty: dto.reorderQty,
            parentProductId: dto.parentProductId ?? null,
            ...(parentKind === "FAMILY" ? { kind: "VARIANT" as const } : {}),
            variantName: dto.variantName ?? null,
            trackedCategoryId: regulated.trackedCategoryId,
            trackedSubcategoryId: regulated.trackedSubcategoryId,
            regItemType: regulated.regItemType,
            regUomCase: regulated.regUomCase,
            regUomUnit: regulated.regUomUnit,
          },
          include: { variants: true, parent: true },
        });
      } catch (e) {
        try {
          mapBarcodeUniqueViolation(e, dto.barcode ?? "");
        } catch (mapped) {
          mapNameUniqueViolation(mapped, dto.name, dto.parentProductId != null);
        }
      }
      await syncProductBarcodesFromLegacy(tx, {
        tenantId,
        productId: row.id,
        barcode: row.barcode,
        unitsPerBox: row.unitsPerBox,
      });
      // Add-only label sync from the category text this INSERT wrote (same tx).
      await syncCategoryLabel(tx, {
        tenantId,
        productId: row.id,
        text: row.category,
        actor: { id: options?.actorId ?? null, name: options?.actorName ?? null },
      });
      if (dto.parentProductId && options?.reparentVia) {
        const { linkId } = options;
        const after = linkState(row);
        const own = { variantName: null, nameIsWhole: false, parentProductId: null };
        const before = { ...after, ...own, kind: "STANDARD" as const };
        // SA-823 R11: a product born under a parent is an assignment too (fromParentId null), in this same tx.
        await writeFamilyAssigned(tx, {
          tenantId,
          actorId: options.actorId,
          productId: row.id,
          fromParentId: null,
          toParentId: dto.parentProductId,
          variantName: row.variantName ?? null,
          via: options.reparentVia,
          link: linkId ? { linkId, labelIds: [], before, after } : undefined,
        });
      }
      return row;
    });
    if (!options?.suppressEmit) this.emitProductChanged(created.id, "created");
    return created;
  }

  /**
   * W-3743: the name, flavor and mark update() stores (undefined: nothing about them changes), the name it is judged by
   * and whether that moves. A name nobody typed never costs a save: a kept name that is taken in the new family is stored
   * short ("Family - flavor" is seen, as before), an ending that would run into another product's name stays, and a product
   * that leaves its family takes the name people saw, or the short one with `keptShortName` in the answer.
   */
  private async nameAfterUpdate(
    existing: VariantName & {
      id: string;
      parentProductId: string | null;
      parent?: { name: string } | null;
    },
    parentId: string | null,
    familyName: string | null,
    sent: { name?: string; variantName?: string | null },
    planned?: VariantName,
  ) {
    const stored = { ...existing, variantName: existing.variantName ?? null };
    const shownBefore = productDisplayName(existing, existing.parent?.name);
    const inFamily = {
      tenantId: this.prisma.getTenantId() as string,
      parentProductId: parentId,
      family: familyName,
      excludeIds: [existing.id],
    };
    const isTaken = async (name: string) =>
      !!(await nameHolder(this.prisma.forTenant(), { ...inFamily, name }));
    if (parentId) {
      // An old short row is judged by its stored label, as it always was, not by the flavor beside it.
      const judged = (n: VariantName, family?: string | null) =>
        productDisplayName(
          { ...n, variantName: n.nameIsWhole ? n.variantName : null, parentProductId: parentId },
          family,
        );
      const moves = parentId !== existing.parentProductId;
      const saved = variantNameSave(stored, familyName, sent, moves);
      let names = planned ?? saved.names;
      let keptShortName = !planned && saved.settled;
      const isStored = names.name === stored.name;
      const typed =
        sent.name !== undefined &&
        !isStored &&
        (sameName(sent.name, names.name) || (!moves && sameName(sent.name, names.variantName)));
      if (!planned && names.nameIsWhole && !typed && (moves ? names.variantName : !isStored)) {
        if (await isTaken(judged(names, familyName))) {
          keptShortName = moves;
          names = moves
            ? { ...names, name: names.variantName as string, nameIsWhole: false }
            : { ...names, name: stored.name };
        }
      }
      const shownName = judged(names, familyName);
      const nameMoves = moves || shownName !== judged(stored, existing.parent?.name);
      return { names, shownName, nameMoves, keptShortName };
    }
    if (planned) {
      return { names: planned, shownName: planned.name, nameMoves: true, keptShortName: false };
    }
    if (!existing.parentProductId) {
      const shownName = sent.name ?? existing.name;
      return { shownName, nameMoves: shownName !== existing.name, keptShortName: false };
    }
    // Unlinked. The page sends the stored name or the flavor back with the unlink: that is no rename.
    const variantName = sent.variantName === undefined ? stored.variantName : sent.variantName;
    const typed =
      !!sent.name?.trim() &&
      ![existing.name, stored.variantName, shownBefore].some((v) => sameName(sent.name, v));
    const name = typed ? (sent.name as string) : shownBefore;
    const short = existing.nameIsWhole ? (variantName ?? existing.name) : existing.name;
    const keptShortName = !typed && name !== short && (await isTaken(name));
    const names = keptShortName
      ? { name: short, variantName, nameIsWhole: false }
      : { name, variantName, nameIsWhole: true };
    return { names, shownName: names.name, nameMoves: true, keptShortName };
  }

  async update(
    id: string,
    dto: UpdateProductDto,
    options: {
      /** SA-797a: REQUIRED so every caller is found. Only the PATCH controller is "client". */
      packPrecondition: PackPrecondition;
      /** The client's User-Agent, logged with a PRODUCT_PACK_PRECONDITION_REQUIRED refusal. */
      clientAgent?: string | null;
      suppressEmit?: boolean;
      actorId?: string | null;
      actorName?: string | null;
      /** The support session behind the actor, named on the audit row of a first-tobacco auto-seed (row 430). */
      impersonatedBy?: string | null;
      /**
       * SA-823 R11: REQUIRED (a plain Error otherwise) when this write changes `parentProductId`, so the audit row
       * names its door. Reparent callers use assignToParent / unlinkFromParent, which require it; only the PATCH
       * controller passes it directly.
       */
      reparentVia?: FamilyAssignVia;
      /** The import's planned names (ReparentOptions.names). */
      names?: VariantName;
      /** W-3743: the bulk link, or its Undo, this move belongs to (ReparentOptions.link). */
      link?: FamilyLinkStep;
      /**
       * W-1504 R9: REQUIRED (a plain Error otherwise) when this write changes `standardCost` at 4 dp, so the
       * `product.cost-changed` row names its door: STAFF (the PATCH controller, the family doors) or IMPORT.
       */
      costVia?: CostVia;
      /** W-2159: the caller, so a `costAnswer` that pins a cost is judged by the one cost-access rule. Absent: refused. */
      viewer?: PermissionPrincipal;
    },
  ) {
    // 681 site 16: a client-sent tracked category must be this tenant's own, proven before any tx.
    await assertRefsInTenant(this.prisma, { trackedCategoryIds: [dto.trackedCategoryId] });
    await this.assertCanFlagTobacco(dto.isTobacco);
    if (dto.msrp !== undefined) await this.assertMsrpAllowed();
    if (dto.reorderPoint !== undefined || dto.reorderQty !== undefined) {
      await this.assertReorderAllowed();
    }
    const mayPinCost =
      (dto.costAnswer !== undefined || dto.priceAnswer === "piece") &&
      !!options.viewer &&
      maySeeCost({
        role: options.viewer.role,
        deniedGroups: await operatorDeniedGroups(this.prisma, options.viewer),
      });
    const existing = await this.findOne(id);
    // SA-804 (1): FIFO/LIFO are retired: refuse SETTING one (400 COSTING_METHOD_RETIRED) before any write.
    assertCostingMethodAllowed(dto.costingMethod, existing.costingMethod);
    if (
      dto.deactivateHolderIds?.length &&
      !(existing.isActive === false && dto.isActive === true)
    ) {
      throw new BadRequestException(
        "deactivateHolderIds only applies when reactivating an inactive product",
      );
    }
    // B1: a variant stores its BARE label; a composed "<parent> - <label>" from a client is stripped first (so the
    // change-only name guard and the uniqueness check below judge the label that will actually be stored).
    const nameParentId =
      dto.parentProductId !== undefined ? dto.parentProductId : existing.parentProductId;
    const parentMoves = (nameParentId ?? null) !== (existing.parentProductId ?? null);
    const sentNames = { name: dto.name, variantName: dto.variantName };
    const readFamily = await bareVariantNames(
      this.prisma.forTenant(),
      dto,
      nameParentId,
      parentMoves,
    );
    assertSafeProductNames(dto, existing); // B964-2: change-only against the one read already made
    // W-3743: what this write leaves in the name, the flavor and the mark, and the name it is judged by.
    const familyName = nameParentId
      ? (readFamily ?? (parentMoves ? null : (existing.parent?.name ?? null)))
      : null;
    const { names, shownName, nameMoves, keptShortName } = await this.nameAfterUpdate(
      existing,
      nameParentId ?? null,
      familyName,
      sentNames,
      options.names,
    );
    // W-3743: a renamed family takes its flavors' names along; an Undo puts back each name by itself.
    const flavors = nameMoves && !options.link?.back ? wholeNamed(existing.variants) : [];
    if (names) {
      if (names.name !== existing.name) dto.name = names.name;
      else delete dto.name; // a name another save wrote meanwhile stays
      if (dto.variantName !== undefined || names.variantName !== (existing.variantName ?? null)) {
        dto.variantName = names.variantName as string;
      }
    }
    // B990: change-only for the free-text category, BEFORE resolveOrCreateTobaccoCategory below, so a refusal never leaves an orphan Tobacco type
    if (dto.category !== undefined)
      assertSafeProductCategory(dto.category, existing.category ?? null);
    // #2533: a PATCH may only reorder/drop this product's own images (400 before any write).
    if (dto.imageKeys !== undefined) assertImageKeysReorder(id, existing.imageKeys, dto.imageKeys);
    // The product's effective parent is the dto value if provided (could be null to promote a
    // variant to standalone), otherwise the existing one — so reparenting + renaming in one
    // PATCH checks the RIGHT scope. The name is only re-checked when it or the parent moves.
    await this.assertIdentityAvailable(
      {
        name: nameMoves ? shownName : undefined,
        family: familyName,
        parentProductId:
          dto.parentProductId !== undefined ? dto.parentProductId : existing.parentProductId,
        sku: dto.sku,
        barcode: dto.barcode,
        unitSku: dto.unitSku,
      },
      id,
    );
    // ── Compliance-pack sync: an isTobacco-only PATCH (the mobile quick-toggle)
    // is sugar for a Tobacco-type assign/unassign. When the request also carries
    // an explicit trackedCategoryId, the category wins and the mirror derivation
    // below reconciles the flag. Deliberately placed AFTER the uniqueness checks
    // and given the request's end state: resolving the type can SEED it, and a
    // request rejected after that write would leave an orphan regulated section
    // behind (the seed and the product write are not one transaction).
    let unflagClear = false;
    if (dto.isTobacco !== undefined && dto.trackedCategoryId === undefined) {
      if (dto.isTobacco === true) {
        const tobacco = await this.resolveOrCreateTobaccoCategory(
          {
            // A move into the Tobacco type clears the old section's subcategory,
            // so only an EXPLICIT subcategory survives into the end state.
            trackedSubcategoryId: dto.trackedSubcategoryId ?? null,
            regItemType: dto.regItemType !== undefined ? dto.regItemType : existing.regItemType,
            regUomCase: dto.regUomCase !== undefined ? dto.regUomCase : existing.regUomCase,
            regUomUnit: dto.regUomUnit !== undefined ? dto.regUomUnit : existing.regUomUnit,
          },
          { id: options?.actorId, impersonatedBy: options?.impersonatedBy },
        );
        if (existing.trackedCategoryId !== tobacco.id) {
          dto.trackedCategoryId = tobacco.id;
          // A section move always clears the old section's subcategory (the
          // parent==section invariant) unless the request set one explicitly.
          if (dto.trackedSubcategoryId === undefined) dto.trackedSubcategoryId = null;
        }
      } else {
        const tobacco = await this.findTobaccoCategory();
        if (tobacco && existing.trackedCategoryId === tobacco.id) {
          dto.trackedCategoryId = null; // un-flagging = leaving the Tobacco type
          unflagClear = true;
        }
      }
    }
    // Phase 4: validate the regulated section/subcategory pair on the EFFECTIVE
    // (post-update) values; clearing the section also clears the subcategory so no
    // orphaned subcategory can survive.
    const effectiveCategoryId =
      dto.trackedCategoryId !== undefined ? dto.trackedCategoryId : existing.trackedCategoryId;
    const effectiveSubcategoryId =
      effectiveCategoryId == null
        ? null
        : dto.trackedSubcategoryId !== undefined
          ? dto.trackedSubcategoryId
          : existing.trackedSubcategoryId;
    // #2717 M2 (I6, SA-584 B2): the recipe guards run inside the update tx, after the row locks.
    await this.assertSubcategoryInSection(effectiveCategoryId, effectiveSubcategoryId);
    // Clearing the section clears the regulatory trio with it — gated on the
    // section actually TRANSITIONING to null, so editing a product that already
    // has no section (e.g. one detached from its section but still carrying the
    // config its historic ledger rows are reported under) never erases it.
    const clearingSection = existing.trackedCategoryId != null && effectiveCategoryId == null;
    // The gate below fires on a real TRANSITION only — when this request CHANGES
    // the trio, or MOVES the product to a different section — and never on an echo.
    // Both product forms resend the section and all three codes on every save, even
    // when the section's template makes them render none of them, so a presence test
    // would 400 unrelated edits (a rename, a price change) on any product whose
    // codes were stranded by a later template switch, with no UI able to clear them.
    // A change to the trio re-validates the whole effective trio, so an item-type
    // switch can't leave an orphan UoM. A move re-validates for the same reason
    // create() rejects the end state: the ledger is append-only and keeps the OLD
    // section, while the report resolves item type / UoM from the product row LIVE,
    // so codes carried into a template that can't express them would silently
    // restate already-filed periods. A move is REJECTED, never auto-cleared — both
    // forms clear the trio client-side on a section change, so the 400 only reaches
    // API-direct callers, which must send the nulls explicitly.
    const regConfigChanged = (["regItemType", "regUomCase", "regUomUnit"] as const).some(
      (field) => dto[field] !== undefined && (dto[field] ?? null) !== (existing[field] ?? null),
    );
    const sectionChanged = (effectiveCategoryId ?? null) !== (existing.trackedCategoryId ?? null);
    // `!clearingSection` is load-bearing: a legitimate section clear is a move too,
    // and validating it would 400 on "requires a regulated type" before the
    // auto-clear below ever runs.
    if ((regConfigChanged || sectionChanged) && !clearingSection) {
      await this.assertRegConfigValid({
        trackedCategoryId: effectiveCategoryId,
        regItemType: dto.regItemType !== undefined ? dto.regItemType : existing.regItemType,
        regUomCase: dto.regUomCase !== undefined ? dto.regUomCase : existing.regUomCase,
        regUomUnit: dto.regUomUnit !== undefined ? dto.regUomUnit : existing.regUomUnit,
      });
    }
    // `data.category` needs to accept `null` below (a `string | undefined` DTO
    // field), which the spread's inferred type won't allow — loosen it like the
    // `where: any` Prisma clauses elsewhere in this file.
    const data: any = { ...dto };
    // The mark is the server's own (W-3743): never the request's, and written only when it changes.
    delete data.nameIsWhole;
    if (names && names.nameIsWhole !== !!existing.nameIsWhole) data.nameIsWhole = names.nameIsWhole;
    // SA-804 (1): echoing the product's own stored FIFO/LIFO back is a no-op, so it is dropped from the write
    // instead of failing a whole-object save (a different retired value was already refused above).
    if (dto.costingMethod !== undefined && dto.costingMethod === existing.costingMethod) {
      delete data.costingMethod;
    }
    // Not a column: the one-tx reactivation door reads it from `dto` (see deactivateReactivationHolders).
    delete data.deactivateHolderIds;
    // Not columns: the unit a `standardCost` is typed in (W-2207), read where the cost is written.
    delete data.per;
    delete data.expectedFactor;
    delete data.unitConfirmed;
    // Nor is the family save's answer: read from `dto` inside the tx (SA-1082 A-1).
    delete data.moveVariantIds;
    // Not a column either: B1213's family-deactivation confirmation, read from `dto` inside the tx.
    delete data.confirmCascade;
    // Nor the SA-797 pack precondition: compared inside the tx, never written.
    for (const k of EXPECTED_PACK_FIELDS) delete data[k];
    delete data.packReading; // SA-946: the answer to the pack-reading question, never a column.
    delete data.costAnswer; // W-2159: the cost half of that answer, never a column either.
    delete data.priceAnswer; // W-3898: nor the price half.
    // Force the (possibly auto-cleared) subcategory into the write when the section
    // was cleared but the client didn't also clear the subcategory.
    if (effectiveCategoryId == null && existing.trackedSubcategoryId != null) {
      data.trackedSubcategoryId = null;
    }
    // Same auto-clear for the regulatory reporting trio — it's only meaningful
    // within a regulated section. Unconditional over the DTO: a request that
    // clears the section while ALSO sending reg codes must not persist config with
    // no section to validate it against, and only the raw `{ ...dto }` spread
    // could leak them through.
    // A clear that came from the isTobacco quick-toggle (`unflagClear`) leaves the
    // trio ALONE instead: "Unmark tobacco product" is a single unconfirmed menu
    // action that used to write ONLY the boolean, re-flagging does not restore the
    // codes, and the filing resolves item type / UoM from the product row LIVE — so
    // discarding them there would silently restate already-filed periods. A detached
    // product keeping the config its historic ledger rows are reported under is
    // exactly the tolerated state the comment above describes. The DTO is still
    // stripped, so an API-direct caller can't slip unvalidated codes in either.
    if (clearingSection) {
      if (unflagClear) {
        delete data.regItemType;
        delete data.regUomCase;
        delete data.regUomUnit;
      } else {
        data.regItemType = null;
        data.regUomCase = null;
        data.regUomUnit = null;
      }
    }
    // One-category-axis rule: keep Product.category in sync with the structured
    // category so filters/analytics/buyer facets never see the type name instead
    // of "Zyn". See products.service.spec "category sync" scenarios.
    if (typeof dto.trackedSubcategoryId === "string") {
      // Structured category being SET/CHANGED — its name wins over any
      // dto.category sent in the same request (the form never sends both;
      // imports/legacy clients shouldn't be able to desync the axis).
      const sub = await this.prisma.forTenant().trackedSubcategory.findFirst({
        where: { id: dto.trackedSubcategoryId },
        select: { name: true },
      });
      if (sub?.name) data.category = sub.name;
    } else if (data.trackedSubcategoryId === null) {
      // Structured category being CLEARED — either explicitly, or because its
      // parent section was just cleared above. Only clear the mirrored
      // category if it was actually synced; a diverged free-text category
      // (legacy) survives.
      if (existing.category != null && existing.category === existing.trackedSubcategory?.name) {
        data.category = null;
      }
    } else if (existing.trackedSubcategoryId != null && dto.category !== undefined) {
      // Category-only edit on a product that still has a structured category:
      // the free-text field is hidden by the form for regulated items, so
      // force it back to the synced name rather than letting it desync.
      data.category = existing.trackedSubcategory?.name ?? null;
    }
    // MSRP: normalize 0/negative to null even though the spread already carries
    // dto.msrp through — a bare "0" decimal string must never persist.
    if (dto.msrp !== undefined) {
      data.msrp = normalizeMsrpForWrite(dto.msrp);
    }
    // ── Mirror derivation: after this write, isTobacco always reflects membership
    // in the Tobacco type. Recomputed only when the section actually changes or
    // the caller sent isTobacco — unrelated PATCHes never touch the flag.
    if (sectionChanged || dto.isTobacco !== undefined) {
      if (effectiveCategoryId == null) {
        data.isTobacco = false;
      } else {
        const cat = await this.prisma.forTenant().trackedCategory.findFirst({
          where: { id: effectiveCategoryId },
          select: { name: true },
        });
        data.isTobacco = isTobaccoCategoryName(cat?.name);
      }
    }
    // The primary path for a price change, an isActive toggle, or a category/MSRP
    // edit — but not the only writer of those fields (remove() also flips
    // isActive, bulkSetMsrp() also writes msrp) or of Product rows in general
    // (import/variant-resolution paths write directly and emit nothing; see
    // products.gateway-emit.spec.ts for the paths that DO emit).
    // #2717 M1 (SA-572b Q4/Q6, SA-572c): the effective post-write barcode (the PATCH's value, else the
    // current one) decides which codes to lock and check BEFORE the write; the rows are then synced from
    // the row the UPDATE returns. Always synced on every update: the diff inside the sync helpers
    // writes nothing when nothing moved.
    const effectiveBarcode: string | null | undefined =
      data.barcode !== undefined ? data.barcode : existing.barcode;
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) throw new BadRequestException("No tenant context");
    // #2717 M2 (SA-574 Q2): only a price write consults the mode.
    const familyMode =
      hasPriceColumns(dto) || dto.priceAnswer === "piece"
        ? await readFamilyPriceMode(this.featureConfig, tenantId)
        : "off";
    // Set when an old client's pack echo was stripped from the write; a PATCH left with nothing else to write
    // then writes no row at all (no UPDATE, no event) and answers with the stored row.
    let packEchoStripped = false;
    let packBefore: number | null | undefined;
    let priceReading: PackReading | undefined;
    let wroteRow = true;
    let propagatedRows = 0;
    let movedVariants: number | null = null;
    // SA-1082 A-1: the two writes that store a blank tier read this BEFORE the transaction.
    const moveVariantIds = dto.moveVariantIds ?? [];
    const ownRetailWrite = dto.pricePerUnit !== undefined && !!existing.parentProductId;
    const blankTiersFlagged =
      moveVariantIds.length > 0 || ownRetailWrite
        ? await this.unitsPricesV2.isOn(this.entitlements, tenantId)
        : false;
    let doorDeactivated: string[] = [];
    let cascaded: string[] = [];
    let keptLabels: string[] | null = null;
    // A parent CHANGE (an unlink included); an echo of the current parent is not one.
    const reparenting =
      dto.parentProductId !== undefined &&
      dto.parentProductId !== (existing.parentProductId ?? null);
    // SA-823 R11: refuse before the transaction (an echo of the current parent is not a change and passes).
    if (reparenting && !options?.reparentVia) {
      throw new Error(
        "ProductsService.update changed parentProductId without options.reparentVia (use assignToParent / unlinkFromParent)",
      );
    }
    // W-1504 R9: refuse before the transaction (an echo of the stored cost at 4 dp is not a change and passes).
    if (
      dto.standardCost !== undefined &&
      costChanged(existing.standardCost, dto.standardCost) &&
      !options?.costVia
    ) {
      throw new Error("ProductsService.update changed standardCost without options.costVia");
    }
    let countPrices: (() => void) | undefined;
    let familyRename: FamilyRenameDto | undefined;
    const txOptions = flavors.length > 0 ? { timeout: 60_000 } : undefined; // each flavor is a write of its own
    const txDone = this.prisma.tenantTransaction(async (tx: any) => {
      // units_v1: a pack edit (unit word, size or regulated section) must not invalidate the levels on
      // this product. FIRST in the tx, before any other lock: the tenant units lock (a rename holds it
      // exclusive) and THIS product's lock (the one every level write takes). Whether the pack really
      // moves is judged on the row read UNDER those locks, never on the pre-tx `existing`, so the levels
      // are checked against the pack as it is NOW. SA-797 (row 218): a form that sends the pack it READ
      // (expectedUnit / expectedUnitsPerBox / expectedTenantUnitId) is refused with a 409 when that pack moved
      // meanwhile (a rename committed while the form was open), compared on this same locked read. A VALUE
      // compare, never updatedAt: every stock and cost write moves updatedAt.
      if (
        dto.unit !== undefined ||
        dto.unitsPerBox !== undefined ||
        dto.trackedCategoryId !== undefined ||
        sendsExpectedPack(dto)
      ) {
        await lockProductPack(tx, tenantId, id);
        const locked = await tx.product.findUnique({
          where: { id },
          select: { unit: true, unitsPerBox: true, trackedCategoryId: true },
        });
        if (!locked) throw new NotFoundException("Product not found");
        packBefore = locked.unitsPerBox;
        await assertPackUnchanged(tx, tenantId, locked, dto);
        if (options.packPrecondition === "client") {
          const fields = unguardedPackChanges(locked, dto);
          if (fields.length > 0) {
            // TODO(2026-10-23): SA-797a measure — remove this log line 7 days after it ships. No client sends
            // an app-version header today, so appVersion is "unknown" and the User-Agent (an iOS build
            // carries its CFBundleVersion there) is logged beside it.
            this.logger.warn(
              `PRODUCT_PACK_PRECONDITION_REQUIRED product=${id} tenant=${tenantId} fields=${fields.join(",")} appVersion=unknown userAgent=${JSON.stringify(options.clientAgent?.slice(0, LOGGED_AGENT_MAX) ?? null)}`,
            );
            throw new ConflictException({
              code: API_ERROR_CODES.PRODUCT_PACK_PRECONDITION_REQUIRED,
              message: PRODUCT_PACK_PRECONDITION_REQUIRED_MESSAGE,
            });
          }
          // An echo of the pack word (same unitNameKey, no expectedUnit) changes nothing: keep the stored spelling,
          // and drop it (and an equal size, which unguardedPackChanges already let through) from the write.
          if (dto.unit !== undefined && dto.expectedUnit === undefined) {
            dto.unit = locked.unit;
            delete data.unit;
            packEchoStripped = true;
          }
          if (dto.unitsPerBox !== undefined && dto.expectedUnitsPerBox === undefined) {
            delete data.unitsPerBox;
            packEchoStripped = true;
          }
        }
        const nextUnit = dto.unit !== undefined ? dto.unit : locked.unit;
        const nextUnitsPerBox =
          dto.unitsPerBox !== undefined ? dto.unitsPerBox : locked.unitsPerBox;
        const nextCategoryId =
          dto.trackedCategoryId !== undefined ? dto.trackedCategoryId : locked.trackedCategoryId;
        const packTouched =
          nextUnit !== locked.unit ||
          (nextUnitsPerBox ?? null) !== (locked.unitsPerBox ?? null) ||
          (nextCategoryId != null && nextCategoryId !== (locked.trackedCategoryId ?? null));
        if (packTouched) {
          assertPackKeepsLevelsValid(
            await tx.productUnit.findMany({
              where: { productId: id },
              select: { label: true, factorToBase: true },
            }),
            { unit: nextUnit, unitsPerBox: nextUnitsPerBox, regulated: nextCategoryId != null },
          );
        }
      }
      // SA-603a: reactivate restores the retired codes still free; a code this PATCH sets is claimed (an inactive
      // holder is released + audited, an active one is a 409); deactivate releases BEFORE the isActive write.
      const claims = codeClaims(dto, existing);
      const reactivating = existing.isActive === false && data.isActive === true;
      const deactivating = existing.isActive !== false && data.isActive === false;
      const effectiveParent =
        dto.parentProductId !== undefined ? dto.parentProductId : existing.parentProductId;
      /** The label locks a reparent took before its row locks (see below); the keep may write only these. */
      let reparentLocks: Set<string> | undefined;
      // B1213: deactivating a family that still has ACTIVE variants is a coded 409 unless confirmed; a confirmed one
      // deactivates them in this tx, so their codes join the ONE sorted lock call below.
      const cascadeIds = deactivating ? await activeVariantIds(tx, tenantId, id) : [];
      if (cascadeIds.length > 0 && !dto.confirmCascade) {
        throw familyHasActiveVariants(cascadeIds.length);
      }
      // ONE sorted lockBarcodeCodes call for EVERY code this write can touch, taken before the first write or row lock
      // (SA-572c / Opus #2860 B2): the new and old barcode, this product's own live and retired codes (level rows
      // too), the claims and, for the one-tx door, the blocking holders' live codes (their codes are released below).
      // Every later lock in this tx is a subset of it, so it acquires nothing new and cannot invert the order.
      const lockList = [
        effectiveBarcode,
        existing.barcode,
        ...claims.map((c) => c.value),
        ...(await peekProductCodes(tx, tenantId, id)),
        ...(await variantCodes(tx, tenantId, cascadeIds)),
        ...(reactivating
          ? await reactivationLockCodes(tx, {
              tenantId,
              productId: id,
              name: shownName,
              family: familyName,
              parentProductId: effectiveParent,
              skip: claims.map((c) => c.field),
              withHolders: !!dto.deactivateHolderIds?.length,
            })
          : []),
      ].filter((c): c is string => typeof c === "string" && c.trim().length > 0);
      await lockBarcodeCodes(tx, tenantId, lockList);
      // H2: a parent CHANGE first reads, read-only, which labels the move would lose (an OLD family chain that can't be
      // read in full is refused here, a coded 409, before any write or row lock), then takes THOSE label locks and the
      // category text's label lock, sorted, BEFORE the family/product rows FOR UPDATE below. setLabel takes the label
      // lock and then the product row (FK KEY SHARE); the reverse order here cycled (40P01). The keep re-checks under
      // the row locks and refuses (retryable 409) a label outside this set instead of locking it late.
      if (reparenting) {
        const planned = await planReparentLabels(tx, {
          tenantId,
          productId: id,
          fromParentId: existing.parentProductId ?? null,
          toParentId: dto.parentProductId ?? null,
        });
        // The category text's label, only when this PATCH changes the text's name key: only then does the sync below run.
        const nextText = data.category !== undefined ? data.category : existing.category;
        const textLabel =
          labelNameKey(nextText) !== labelNameKey(existing.category)
            ? await labelIdForText(tx, tenantId, nextText)
            : null;
        reparentLocks = new Set([...planned, ...(textLabel ? [textLabel] : [])]);
        await lockLabelCategories(tx, tenantId, reparentLocks);
      }
      // B1213: a variant is only as live as its family. The family row is locked before anything of this variant is
      // written (house order F -> V); a CHANGED parent is judged by assertValidParent below, which refuses an
      // inactive one.
      if (
        reactivating &&
        existing.parentProductId &&
        (dto.parentProductId === undefined || dto.parentProductId === existing.parentProductId)
      ) {
        await assertParentActiveForReactivation(tx, {
          tenantId,
          parentId: existing.parentProductId,
        });
      }
      if (reactivating) {
        // SA-603i: any ACTIVE holder of a retired code / the name is a 409 listing ALL of them; with
        // `deactivateHolderIds` exactly that set is deactivated in this tx (codes -> name -> rows sorted).
        const res = await resolveReactivationConflicts(tx, {
          tenantId,
          productId: id,
          name: shownName,
          family: familyName,
          parentProductId: effectiveParent,
          skip: claims.map((c) => c.field),
          holderIds: dto.deactivateHolderIds,
          actorId: options?.actorId ?? null,
          lockedCodes: new Set(lockList),
        });
        doorDeactivated = res.deactivatedIds;
      }
      if (reactivating) {
        await restoreProductCodes(tx, {
          tenantId,
          productId: id,
          actorId: options?.actorId ?? null,
          skip: claims.map((c) => c.field),
        });
      }
      await claimCodes(tx, {
        tenantId,
        productId: id,
        actorId: options?.actorId ?? null,
        codes: claims,
      });
      // SA-603a (a): a name or parent change, or a reactivation, re-checks the active-only name under its lock;
      // reactivating against an ACTIVE same-name holder is a 409 naming it.
      if (nameMoves || reactivating) {
        await assertNameFree(tx, {
          tenantId,
          parentProductId:
            dto.parentProductId !== undefined ? dto.parentProductId : existing.parentProductId,
          name: shownName,
          family: familyName,
          excludeId: id,
          reactivating,
        });
      }
      const renaming = { tenantId, familyId: id, from: existing.name, to: shownName };
      if (flavors.length > 0) await lockFlavorNames(tx, renaming, flavors);
      if (effectiveBarcode) {
        await assertBarcodeAvailable(tx, { tenantId, productId: id, code: effectiveBarcode });
      }
      // SA-584 B2: family rows, then this row, then the open-recipe checks (I6/I2/Q1/Q10).
      await lockAndAssertRecipeGuards(tx, {
        tenantId,
        id,
        existing,
        dto,
        effective: {
          trackedCategoryId: effectiveCategoryId ?? null,
          trackedSubcategoryId: effectiveSubcategoryId ?? null,
        },
      });
      // A CHANGED parent is judged here, after the recipe guards took the family rows and this row (house lock
      // order): it must exist in this tenant, be active and standalone, not be this product, and this product
      // must have no variants of its own. A FAMILY parent makes this row a VARIANT. An echo of the current
      // parent is not re-judged (an archived family must not block editing its existing variants).
      if (dto.parentProductId && dto.parentProductId !== existing.parentProductId) {
        const { parentKind } = await assertValidParent(tx, {
          tenantId,
          id,
          parentId: dto.parentProductId,
        });
        if (parentKind === "FAMILY" && existing.kind !== "VARIANT") data.kind = "VARIANT";
        // A VARIANT moved under a STANDARD parent is no variant of a family any more: reset it, as un-parenting does.
        else if (parentKind !== "FAMILY" && existing.kind === "VARIANT") data.kind = "STANDARD";
      }
      // Promoting a variant to standalone (parentProductId: null) must not leave a VARIANT with no parent.
      if (dto.parentProductId === null && existing.kind === "VARIANT") data.kind = "STANDARD";
      if (reparenting && options.link?.back) data.kind = options.link.back.before.kind;
      // SA-1082 A-1: the family's values before this write, under its lock: what a named variant is re-checked against.
      const familyBefore =
        moveVariantIds.length > 0 ? await loadLockedFamilyLadder(tx, tenantId, id) : null;
      // Family price authority: may refuse (409), rewrite `data`'s price columns, or ask for a
      // propagation to this row's recipes after the write. Off = nothing runs.
      const family =
        familyMode === "on"
          ? await applyFamilyPriceBeforeUpdate(tx, { tenantId, id, existing, dto, data })
          : { propagate: false };
      // SA-1082 ruling 7: a variant's own Retail takes the tiers still at the family's value with it.
      if (
        ownRetailWrite &&
        (dto.parentProductId ?? existing.parentProductId) === existing.parentProductId
      ) {
        Object.assign(
          data,
          await ownRetailTierMoves(tx, {
            tenantId,
            id,
            familyId: existing.parentProductId as string,
            dto,
            flagged: blankTiersFlagged,
          }),
        );
      }
      // Codes + row lock BEFORE the isActive write (Opus #2860 B1): the release takes this product's code locks, then
      // its row lock; the UPDATE below must never be the first thing to lock the row.
      if (deactivating) {
        await releaseProductCodes(tx, {
          tenantId,
          productId: id,
          lockedCodes: new Set(lockList),
        });
        // The family row is held now: its variants follow in id order (re-read under the lock).
        cascaded = await cascadeDeactivate(tx, {
          tenantId,
          familyId: id,
          lockedCodes: new Set(lockList),
          confirmed: !!dto.confirmCascade,
        });
      }
      if (packEchoStripped && Object.values(data).every((v) => v === undefined)) {
        wroteRow = false;
        return tx.product.findUnique({ where: { id } });
      }
      const size = { from: packBefore, to: data.unitsPerBox };
      const answer = mayPinCost ? dto.priceAnswer : undefined;
      priceReading = await priceReadingOf(tx, existing, size, answer, familyMode === "on");
      // SA-946: judged on the pack read under its lock, and only when the pack is still in this write.
      const firstPack = isPackIntroduction(packBefore, data.unitsPerBox);
      let readAt: Date | undefined;
      if (firstPack) {
        readAt = await applyPackIntroduction(tx, {
          tenantId: tenantId as string,
          productId: id,
          from: packBefore,
          to: data.unitsPerBox,
          reading: dto.packReading,
          costAnswer: dto.costAnswer,
          mayPinCost,
          data,
          actorId: options?.actorId,
          impersonatedBy: options?.impersonatedBy,
        });
      }
      const product = { tenantId: tenantId as string, productId: id, readAt };
      const sizeActor = priceActor(options?.actorId, options?.impersonatedBy);
      if (priceReading === "piece") await applyPiecePrices(tx, product, size, data, sizeActor);
      // W-1504 R9: a cost write takes this row's lock first (the UPDATE right after would take it anyway), so the cost it
      // replaces is read under the lock.
      const costWrite = data.standardCost !== undefined;
      // W-2963: a price write reads the prices it replaces under the same lock; so do a family's rename and an Undo (W-3743).
      if (costWrite || hasPriceColumns(data) || flavors.length > 0 || options.link?.back) {
        await lockProductRow(tx, tenantId, id);
      }
      // W-2207: a cost typed per a unit is read at the pack this save leaves, under the row lock (so a pack
      // change in the same save counts), or at `expectedFactor`, the pieces the person saw, when it is sent.
      // Only a cost this request typed is read per unit: a pack introduction can fill data.standardCost itself, and a
      // save that clears the cost (null) has no figure to read.
      if (costWrite && dto.per !== undefined && dto.standardCost != null) {
        const cur = await tx.product.findUnique({ where: { id } });
        if (!cur) throw new NotFoundException("Product not found");
        data.standardCost = String(
          await pieceCostForWrite(tx, {
            productId: id,
            pack: {
              ...cur,
              // `!== undefined`: a save that unboxes the product (unitsPerBox null) leaves a pack of one.
              unit: data.unit !== undefined ? data.unit : cur.unit,
              unitsPerBox: data.unitsPerBox !== undefined ? data.unitsPerBox : cur.unitsPerBox,
              pricePerUnit: data.pricePerUnit !== undefined ? data.pricePerUnit : cur.pricePerUnit,
            },
            cost: dto.standardCost,
            fields: dto,
          }),
        );
      }
      // The category text this write REPLACES, read inside the tx (the label sync below compares name keys against it,
      // never the pre-transaction read). A plain read: the UPDATE right after takes the row lock (house lock order).
      const before = await tx.product.findFirst({
        where: { id },
        select: {
          category: true,
          ...LINK_STATE_SELECT,
          standardCost: true,
          ...PRICE_SELECT,
        },
      });
      assertAsLinked(before, options.link);
      // W-3965: the size is written last. This UPDATE takes the lock its own columns need, with none held before it (a changed
      // code needs a stronger one than a size), and returns the size really replaced: `packBefore` can be older than that.
      const first =
        size.to === undefined ? data : { updatedAt: new Date(), ...data, unitsPerBox: undefined };
      let row;
      try {
        row = await tx.product.update({ where: { id }, data: first });
      } catch (e) {
        try {
          mapBarcodeUniqueViolation(e, effectiveBarcode ?? "");
        } catch (mapped) {
          const label = stripParentPrefix(shownName, familyName);
          mapNameUniqueViolation(mapped, label, !!nameParentId);
        }
      }
      if (size.to !== undefined && row.unitsPerBox !== size.to) {
        const { priceAnswer: prices } = dto;
        const replaced = { ...product, from: row.unitsPerBox, to: size.to, prices };
        if (priceReading !== "piece") await recordBoxSize(tx, replaced, sizeActor);
        row = await tx.product.update({
          where: { id },
          data: { unitsPerBox: size.to, updatedAt: row.updatedAt },
        });
      }
      // W-1504 R9: one product.cost-changed row when the cost really moved (4 dp), in this transaction.
      if (costWrite && costChanged(before?.standardCost, row.standardCost)) {
        // In-tx twin of the pre-tx guard: a cost that moved after findOne(), or a pack introduction's scaled cost.
        if (!options?.costVia) {
          throw new Error("ProductsService.update changed standardCost without options.costVia");
        }
        await writeCostChanged(tx, {
          tenantId,
          productId: id,
          before: before?.standardCost,
          after: row.standardCost,
          actor: {
            userId: options.actorId ?? null,
            impersonatedBy: options.impersonatedBy ?? null,
            via: options.costVia,
          },
          packSave: firstPack && dto.packReading === "box",
        });
      }
      // Sync from the row the UPDATE returned (the post-write values, under its row lock), not from
      // `existing`: a concurrent image upload between the read and this write would otherwise be
      // dropped from the rows. The lock/assert above used the effective values (same codes).
      await syncProductBarcodesFromLegacy(tx, {
        tenantId,
        productId: id,
        barcode: row.barcode,
        unitsPerBox: row.unitsPerBox,
        previousBarcode: existing.barcode,
      });
      await syncProductImagesFromLegacy(tx, {
        tenantId,
        productId: id,
        imageKeys: row.imageKeys,
      });
      // Add-only label sync, only when the category NAME KEY changed: re-saving the same text (or a case/space
      // variant of it) must not resurrect a membership an operator removed.
      if (labelNameKey(row.category) !== labelNameKey(before?.category ?? existing.category)) {
        await syncCategoryLabel(tx, {
          tenantId,
          productId: id,
          text: row.category,
          actor: { id: options?.actorId ?? null, name: options?.actorName ?? null },
          lockedCategoryIds: reparentLocks,
        });
      }
      // H2: a CHANGED parent (incl. an unlink) never drops a label the variant carried through the old one: what was
      // effective before and is not after becomes its own INCLUDE, in this tx (rolls the parent write back on failure).
      const fromParentId = before?.parentProductId ?? null;
      if (dto.parentProductId !== undefined && dto.parentProductId !== fromParentId) {
        const { back, labelIds, category } = options.link ?? {};
        // W-4027: the category was changed by the import or since, so the label it names is no longer the family's alone
        const named =
          back && category !== undefined && labelNameKey(category) !== labelNameKey(row.category)
            ? await labelIdForText(tx, tenantId, row.category)
            : null;
        keptLabels = (
          await keepLabelsOnReparent(tx, {
            tenantId,
            productId: id,
            fromParentId,
            toParentId: dto.parentProductId ?? null,
            actor: { id: options?.actorId ?? null, name: options?.actorName ?? null },
            // An echo of a parent that moved concurrently took no locks up front: an empty set, so anything to keep is the
            // retryable 409 rather than a label lock after the row lock.
            lockedCategoryIds: reparentLocks ?? new Set<string>(),
            dropCategoryIds: back && labelIds?.filter((label) => label !== named),
          })
        ).keptLabels;
        // SA-823 R11: the assignment is audited in THIS transaction (rolls back with the reparent); an echo never gets here.
        const via = options?.reparentVia;
        if (!via) {
          // In-tx twin of the pre-tx guard: a parent that moved after findOne() must still name its door (rolls back).
          throw new Error(
            "ProductsService.update changed parentProductId without options.reparentVia",
          );
        }
        // SA-823: the product import never re-prices. Family pricing turned ON since the import was planned (a queued
        // apply can run minutes later) refuses the move here, after the locks; the throw rolls the whole move back.
        if (
          via === "import" &&
          (await readFamilyPriceMode(this.featureConfig, tenantId)) === "on"
        ) {
          throw new ConflictException({
            code: API_ERROR_CODES.IMPORT_FAMILY_PRICING_ON,
            message: IMPORT_FAMILY_PRICING_ON_MESSAGE,
          });
        }
        await writeFamilyAssigned(tx, {
          tenantId,
          actorId: options?.actorId,
          productId: id,
          fromParentId,
          toParentId: dto.parentProductId ?? null,
          variantName: row.variantName ?? null,
          via,
          link:
            options.link &&
            (options.link.back
              ? { undoOf: options.link.linkId }
              : {
                  linkId: options.link.linkId,
                  labelIds: labelIds ?? [
                    ...((await effectiveCategoryIdsUnder(
                      tx,
                      tenantId,
                      row.parentProductId,
                      null,
                    )) ?? []),
                  ],
                  category,
                  before: linkState(before),
                  after: linkState(row),
                }),
        });
      }
      if (before && flavors.length > 0) {
        familyRename = await renameFlavors(tx, {
          ...renaming,
          from: before.name,
          userId: options.actorId ?? null,
          family: { before: linkState(before), after: linkState(row) },
        });
        propagatedRows += familyRename.changed;
      }
      // Only a price write compares: an unlocked `before` must not give a rename a price line.
      const priceChanges: PriceChange[] =
        before && hasPriceColumns(data) ? [{ productId: id, before, after: row }] : [];
      if (family.propagate) {
        const moved = await propagateFamilyPrice(tx, { tenantId, familyId: id, priceChanges });
        propagatedRows = moved.recipes;
      }
      if (familyBefore) {
        const { moved } = await moveFamilyVariants(tx, {
          tenantId,
          familyId: id,
          before: familyBefore,
          after: row,
          variantIds: moveVariantIds,
          flagged: blankTiersFlagged,
          actorId: options?.actorId,
          priceChanges,
        });
        movedVariants = moved;
        propagatedRows += moved;
      }
      countPrices = await writePriceLines(tx, tenantId, priceChanges, {
        actor: priceActor(
          options?.actorId,
          options?.impersonatedBy,
          options?.costVia === "IMPORT" ? "IMPORT" : undefined,
        ),
      });
      return row;
    }, txOptions);
    // H2: a reparent's deadlock / write conflict (40P01, 40001, P2034 in any shape: the shared L-221 predicate) is the
    // retryable coded 409, never a raw 500. Nothing was saved (the transaction rolled back). A label-lock conflict has
    // already surfaced as LabelLockTimeoutError (an HttpException, so not matched here); what reaches this branch lost a
    // product row race, and says so (Row 519), not "label change in progress".
    const updated = await txDone.catch((e: unknown): never => {
      if (reparenting && txConflictState(e)) {
        throw new ConflictException({
          code: API_ERROR_CODES.PRODUCT_CHANGED_CONCURRENTLY,
          message: "This product changed while you were saving it. Reload it and try again.",
        });
      }
      throw e;
    });
    countPrices?.();
    // suppressEmit lets a caller that loops this method (bulkAssignParent) emit
    // ONE coalesced event after the loop instead of one per row.
    if (!options?.suppressEmit && wroteRow) this.emitProductChanged(id, "updated");
    // The one-tx door deactivated blocking products too: buyer/driver caches must not keep them visible (SA-603j LOW, N4).
    if (doorDeactivated.length > 0 || cascaded.length > 0) this.emitProductChanged(null, "bulk");
    // The family edit moved its children's prices or names: ONE coalesced event, after the commit (L-237).
    if (propagatedRows > 0) this.emitProductChanged(null, "bulk");
    // A reparent reports the labels it kept (names; [] = nothing was lost); any other write returns the row as before.
    return {
      ...updated,
      ...(keptLabels ? { keptLabels } : {}),
      ...(keptShortName ? { keptShortName } : {}),
      ...(movedVariants == null ? {} : { movedVariants }),
      ...(familyRename ? { familyRename } : {}),
      ...(priceReading ? { priceReading } : {}),
    };
  }

  /**
   * SA-1082 A-1: POST /products/:id/family-moves/preview. The variants at the family's price that this save would move.
   * Writes nothing and promises nothing: the save re-checks each one under the family's lock.
   */
  async previewFamilyMove(
    id: string,
    dto: FamilyMovePreviewDto,
  ): Promise<FamilyMovePreviewResponse> {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) throw new BadRequestException("No tenant context");
    const before = await this.findOne(id);
    const after = {
      pricePerUnit: dto.pricePerUnit ?? before.pricePerUnit,
      priceTier2: dto.priceTier2 ?? before.priceTier2,
      priceTier3: dto.priceTier3 ?? before.priceTier3,
      priceTier4: dto.priceTier4 ?? before.priceTier4,
      priceTier5: dto.priceTier5 ?? before.priceTier5,
      unitsPerBox: dto.unitsPerBox ?? before.unitsPerBox,
    };
    const variants = await loadVariantLadders(this.prisma.forTenant() as any, {
      tenantId,
      familyId: id,
    });
    const planned = plannedFamilyMoves(before, after, variants);
    return {
      count: planned.length,
      variants: planned.map(({ variant, move }) => ({
        id: variant.id,
        name: productDisplayName({ ...variant, parentProductId: id }),
        from: move.from,
        to: move.to,
      })),
      retailFrom: roundMoney(Number(before.pricePerUnit)),
      retailTo: roundMoney(Number(after.pricePerUnit)),
    };
  }

  /**
   * POST /products/msrp/bulk — the primary MSRP bulk-edit path (mirrors
   * bulkSetCostBasis: validate every id belongs to the tenant, then one
   * tenantTransaction). The route itself is gated by @RequirePlanFlag —
   * unlike create/update this endpoint has no OTHER purpose a flag-less
   * tenant needs, so gating the whole route (rather than per-field) is correct
   * here. Returns warnings (never blocks) for rows whose new MSRP undercuts the
   * product's wholesale per-piece price.
   */
  async bulkSetMsrp(dto: BulkSetMsrpDto) {
    const productIds = Array.from(new Set(dto.items.map((i) => i.productId)));
    const products = await this.prisma.forTenant().product.findMany({
      where: { id: { in: productIds } },
      select: { id: true, pricePerUnit: true, unitsPerBox: true },
    });
    const productMap = new Map(products.map((p) => [p.id, p]));
    const missing = productIds.filter((id) => !productMap.has(id));
    if (missing.length > 0) {
      throw new NotFoundException({
        message: "One or more products could not be found",
        missingProductIds: missing,
      });
    }

    const result = await this.prisma.tenantTransaction(async (tx) => {
      let updated = 0;
      const warnings: Array<{ productId: string; msrp: number; wholesalePerPiece: number }> = [];
      for (const item of dto.items) {
        const normalized = normalizeMsrpForWrite(item.msrp == null ? null : String(item.msrp));
        await tx.product.update({ where: { id: item.productId }, data: { msrp: normalized } });
        updated++;
        if (normalized != null) {
          const product = productMap.get(item.productId)!;
          if (isMsrpBelowWholesale(normalized, product.pricePerUnit, product.unitsPerBox)) {
            warnings.push({
              productId: item.productId,
              msrp: Number(normalized),
              wholesalePerPiece: wholesalePerPiece(product.pricePerUnit, product.unitsPerBox) ?? 0,
            });
          }
        }
      }
      return { updated, warnings };
    });
    // ONE coalesced event for the whole batch, never one per row — the payload
    // carries no data, so clients just mark the catalog families stale.
    if (result.updated > 0) this.emitProductChanged(null, "bulk");
    return result;
  }

  /**
   * A product's regulated subcategory (when set) must belong to the chosen
   * section — Prisma can't express the composite FK, so validate app-side. A
   * subcategory without a section is rejected. Tenant-scoped lookup.
   */
  private async assertSubcategoryInSection(
    categoryId: string | null | undefined,
    subcategoryId: string | null | undefined,
  ): Promise<void> {
    if (subcategoryId == null) return;
    if (categoryId == null) {
      throw new BadRequestException("A regulated subcategory requires a section.");
    }
    const sub = await this.prisma.forTenant().trackedSubcategory.findFirst({
      where: { id: subcategoryId },
      select: { trackedCategoryId: true },
    });
    if (!sub) throw new BadRequestException("Regulated subcategory not found.");
    if (sub.trackedCategoryId !== categoryId) {
      throw new BadRequestException("Subcategory does not belong to the chosen section.");
    }
  }

  /**
   * Regulatory reporting codes must belong to the section's report template. A
   * product with no regulatory config is always valid (the common case).
   */
  private async assertRegConfigValid(params: {
    trackedCategoryId: string | null;
    regItemType: string | null;
    regUomCase: string | null;
    regUomUnit: string | null;
  }): Promise<void> {
    const { trackedCategoryId, regItemType, regUomCase, regUomUnit } = params;
    if (!regItemType && !regUomCase && !regUomUnit) return;
    if (!trackedCategoryId) {
      throw new BadRequestException("Regulatory reporting configuration requires a regulated type");
    }
    const cat = await this.prisma.forTenant().trackedCategory.findFirst({
      where: { id: trackedCategoryId },
      select: { name: true, reportTemplate: true },
    });
    if (!cat) throw new BadRequestException("Regulated type not found");
    this.assertRegConfigMatchesTemplate(cat, { regItemType, regUomCase, regUomUnit });
  }

  /**
   * The template half of `assertRegConfigValid`, split out so a section that does
   * not exist YET — the Tobacco type `resolveOrCreateTobaccoCategory` is about to
   * seed — can be validated from its known template before anything is written.
   */
  private assertRegConfigMatchesTemplate(
    cat: { name: string; reportTemplate: string },
    trio: { regItemType: string | null; regUomCase: string | null; regUomUnit: string | null },
  ): void {
    const { regItemType, regUomCase, regUomUnit } = trio;
    if (!regItemType && !regUomCase && !regUomUnit) return;
    if (!templateByKey(cat.reportTemplate)?.productConfig) {
      throw new BadRequestException(
        `"${cat.name}" uses a report template with no per-product configuration`,
      );
    }
    if (regItemType && !isValidItemType(cat.reportTemplate, regItemType)) {
      throw new BadRequestException(
        `"${regItemType}" is not a valid item type for ${cat.reportTemplate}`,
      );
    }
    for (const uom of [regUomCase, regUomUnit]) {
      if (uom && !isValidUom(cat.reportTemplate, regItemType ?? null, uom)) {
        throw new BadRequestException(
          `"${uom}" is not a valid unit of measure for ${cat.reportTemplate}`,
        );
      }
    }
  }

  /**
   * SA-823 R11: THE entry that moves an existing product under a parent. A thin wrapper over update() (the only
   * reparent writer): full validation, label keeping and the `product.family_assigned` audit row all happen there,
   * in one transaction. Returns update()'s result (with `keptLabels` when the move kept any).
   */
  async assignToParent(
    id: string,
    parentProductId: string,
    variantName: string,
    opts: ReparentOptions,
  ) {
    return this.update(
      id,
      {
        // The flavor in both fields, as ever: an old short row takes it, a complete name stays (W-3743). Blank = no flavor.
        ...(variantName.trim() ? { name: variantName } : {}),
        ...(opts.extraChanges ?? {}),
        parentProductId,
        variantName,
      } as UpdateProductDto,
      {
        packPrecondition: "internal", // the move itself writes no pack field; extraChanges (the import) may carry unitsPerBox, a trusted internal write
        reparentVia: opts.via,
        names: opts.names,
        link: opts.link,
        // W-1504 R9: extraChanges (the import's cost cell) is audited under the door's via.
        costVia: opts.via === "import" ? "IMPORT" : "STAFF",
        suppressEmit: opts.suppressEmit,
        actorId: opts.actorId ?? null,
        impersonatedBy: opts.impersonatedBy ?? null,
        actorName: opts.actorName ?? null,
      },
    );
  }

  /** SA-823 R11: the entry that makes a variant standalone again (parentProductId null); audited like any parent change. */
  async unlinkFromParent(id: string, opts: ReparentOptions) {
    return this.update(id, { parentProductId: null } as UpdateProductDto, {
      packPrecondition: "internal",
      reparentVia: opts.via,
      suppressEmit: opts.suppressEmit,
      actorId: opts.actorId ?? null,
      actorName: opts.actorName ?? null,
    });
  }

  /**
   * B964-2: validate EVERY assignment before the first write: one formula-led variant name rejects the WHOLE request with a
   * coded 400 that names the row (index + product id), never a half-applied batch.
   */
  assertFlavorNames(assignments: BulkAssignParentDto["assignments"]): void {
    assignments.forEach((assignment, index) => {
      const violation = productNameViolation({ variantName: assignment.variantName });
      if (violation) {
        throw new BadRequestException({
          statusCode: 400,
          code: API_ERROR_CODES.TEXT_CELL_FORMULA_LEAD,
          field: "variantName",
          index,
          productId: assignment.id,
          message: violation,
          error: "Bad Request",
        });
      }
    });
  }

  /**
   * W-3743, a bulk link: true when the product is in the family already (the same press sent twice), or is its parent.
   * One that somebody else moved since the page read it (`seenParentId`) is refused with its family's name, and so is
   * one archived since.
   */
  private async isInFamily(
    { id, seenParentId }: BulkAssignParentDto["assignments"][number],
    parentId: string,
  ): Promise<boolean> {
    const now = await this.prisma.forTenant().product.findFirst({
      where: { id },
      select: { parentProductId: true, isActive: true, parent: { select: { name: true } } },
    });
    if (id === parentId || now?.parentProductId === parentId) return true;
    const isMoved =
      now?.parentProductId && seenParentId !== undefined && now.parentProductId !== seenParentId;
    if (isMoved || now?.isActive === false) {
      throw new ConflictException({
        code: API_ERROR_CODES.PRODUCT_CHANGED_CONCURRENTLY,
        message: isMoved ? `It is already in the family "${now.parent?.name}".` : "It is archived.",
      });
    }
    return false;
  }

  /**
   * F8-003: the app's OWN validation messages (HttpException: intentional and user-facing, e.g. "A variant named X already
   * exists") as they are, any raw / unknown error (e.g. a Prisma constraint) generic, so internal schema text isn't
   * disclosed. The real error is always logged server-side.
   */
  failureReason(what: string, id: string, err: unknown): string {
    if (err instanceof HttpException) return err.message;
    this.logger.warn(
      `${what} failed for ${id}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return "Update failed";
  }

  /**
   * Promote existing standalone products to variants of one parent in a single
   * request (the web's "Group as variants of…" bulk action). Runs SEQUENTIALLY
   * through update() so each row gets the full validation (per-parent name
   * uniqueness, tobacco addon, …) and one failure doesn't abort the rest —
   * per-item success/failure is reported back to the caller.
   */
  @onePriceLine
  async bulkAssignParent(
    dto: Pick<BulkAssignParentDto, "assignments"> & { parentProductId: string },
    actor?: { actorId?: string | null; actorName?: string | null },
    link?: FamilyLinkStep,
  ): Promise<{
    succeeded: string[];
    failed: { id: string; reason: string }[];
    /** Per child that kept labels it carried through its old parent (children that lost nothing are absent). */
    keptLabels: { id: string; labels: string[] }[];
    /** Children stored with their short name, because another product has the whole one (W-3743). */
    keptShortNames: string[];
  }> {
    const bulkTenantId = this.prisma.getTenantId();
    if (!bulkTenantId) throw new BadRequestException("No tenant context");
    await assertValidParent(this.prisma.forTenant(), {
      tenantId: bulkTenantId,
      id: null,
      parentId: dto.parentProductId,
    });
    this.assertFlavorNames(dto.assignments);
    const succeeded: string[] = [];
    const failed: { id: string; reason: string }[] = [];
    const keptLabels: { id: string; labels: string[] }[] = [];
    const keptShortNames: string[] = [];
    for (const assignment of dto.assignments) {
      try {
        // suppressEmit: this loop can reassign N products in one request — emit
        // ONE coalesced event after the loop below, never one per row (the same
        // rule bulkSetMsrp/bulkDelete/importFromZoho already follow).
        const move = async () =>
          link && (await this.isInFamily(assignment, dto.parentProductId))
            ? null
            : this.assignToParent(assignment.id, dto.parentProductId, assignment.variantName, {
                via: "bulk_assign",
                suppressEmit: true,
                actorId: actor?.actorId ?? null,
                actorName: actor?.actorName ?? null,
                link: link && { ...link, seenParentId: assignment.seenParentId },
              });
        // W-3743: moved by somebody else at this very moment: look again, once.
        const moved = await move().catch((err: unknown) => {
          const code =
            err instanceof HttpException && (err.getResponse() as { code?: string }).code;
          if (link && code === API_ERROR_CODES.PRODUCT_CHANGED_CONCURRENTLY) return move();
          throw err;
        });
        succeeded.push(assignment.id);
        const labels = (moved as { keptLabels?: string[] } | null)?.keptLabels ?? [];
        if (labels.length > 0) keptLabels.push({ id: assignment.id, labels });
        if ((moved as { keptShortName?: boolean } | null)?.keptShortName) {
          keptShortNames.push(assignment.id);
        }
      } catch (err) {
        const reason = this.failureReason("bulkAssignParent", assignment.id, err);
        failed.push({ id: assignment.id, reason });
      }
    }
    // ONE coalesced event for the whole request, never one per reassigned row —
    // each call above ran with suppressEmit so this is the only emit it produces.
    if (succeeded.length > 0) this.emitProductChanged(null, "bulk");
    return { succeeded, failed, keptLabels, keptShortNames };
  }

  async remove(id: string, options?: { confirmCascade?: boolean }) {
    await this.findOne(id);
    // M1: "active" is the ORDER's state (an OrderItem.status never advances past PENDING).
    const activeItems = await this.prisma
      .forTenant()
      .orderItem.count({ where: activeOrderItemWhere(id) });
    if (activeItems > 0) throw productHasActiveOrderItems();
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) throw new BadRequestException("No tenant context");
    let cascaded: string[] = [];
    const archived = await this.prisma.tenantTransaction(async (tx: any) => {
      // B1213: archiving a family with ACTIVE variants is a coded 409 unless confirmed; a confirmed one archives them
      // in this tx, so their codes join the ONE sorted lock call.
      const cascadeIds = await activeVariantIds(tx, tenantId, id);
      if (cascadeIds.length > 0 && !options?.confirmCascade) {
        throw familyHasActiveVariants(cascadeIds.length);
      }
      // SA-603a: archiving releases the codes, so a new product can reuse them. Codes + row lock FIRST, the isActive
      // write after (house order, Opus #2860 B1).
      // ONE sorted lock call for every code of the product (Opus #2860 R1), then the release, then the write.
      const codes = [
        ...(await peekProductCodes(tx, tenantId, id)),
        ...(await variantCodes(tx, tenantId, cascadeIds)),
      ].filter((c) => c.trim().length > 0);
      await lockBarcodeCodes(tx, tenantId, codes);
      await releaseProductCodes(tx, { tenantId, productId: id, lockedCodes: new Set(codes) });
      cascaded = await cascadeDeactivate(tx, {
        tenantId,
        familyId: id,
        lockedCodes: new Set(codes),
        confirmed: !!options?.confirmCascade,
      });
      return tx.product.update({ where: { id }, data: { isActive: false } });
    });
    this.emitProductChanged(id, "archived");
    if (cascaded.length > 0) this.emitProductChanged(null, "bulk");
    return archived;
  }

  async clearAll(): Promise<{
    deleted: number;
    softDeleted: number;
    skipped: BulkDeleteSkip[];
  }> {
    // Tenant-scoped by construction.
    //
    // This previously ran `TRUNCATE TABLE "Product" CASCADE`. TRUNCATE takes no
    // WHERE clause and is NOT subject to row-level security, so any single tenant's
    // OPERATOR calling DELETE /products/clear-all destroyed the catalog, orders,
    // invoices and inventory of EVERY tenant on the platform — while the returned
    // count, read through forTenant(), reported only the caller's own products and
    // so hid the true blast radius.
    //
    // bulkDelete() reaches every dependent table through forTenant(), so it can only
    // ever touch the caller's own rows, and it clears the five RESTRICT dependents
    // (OrderTemplateItem, PurchaseOrderItem, ReturnItem, StockLot, StockMovement)
    // before the products themselves. The remaining FKs are CASCADE or SET NULL.
    //
    // R1's per-id classification applies here too, so "clear all" is not a wipe:
    // a product with order/invoice/stock history is deactivated rather than
    // destroyed, and one with active order items is skipped. The full
    // {deleted, softDeleted, skipped} breakdown is passed through unchanged —
    // reporting only `deleted` would read as 0 on a catalog that was in fact
    // fully cleared by deactivation.
    const ids = (await this.prisma.forTenant().product.findMany({ select: { id: true } })).map(
      (p) => p.id,
    );
    return this.bulkDelete(ids);
  }

  async bulkDelete(ids: string[]): Promise<{
    deleted: number;
    softDeleted: number;
    softDeletedIds: string[];
    skipped: BulkDeleteSkip[];
  }> {
    if (ids.length === 0) return { deleted: 0, softDeleted: 0, softDeletedIds: [], skipped: [] };
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) throw new BadRequestException("No tenant context");

    // R1: per-id classification (product-delete-classify.ts): a line on a still-open order -> skipped (coded); any
    // other reference -> soft-delete (isActive:false, exactly what remove() does), no row touched; nothing names
    // it -> hard delete. HISTORY IS NEVER DELETED. The read here is only a pre-lock peek that chooses which codes
    // to lock; the decision is re-made inside ONE transaction after the product rows are locked.
    const db = this.prisma.forTenant();
    const products = await db.product.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true },
    });
    const nameById = new Map(products.map((p) => [p.id, p.name]));
    const peek = await planProductDelete(db, tenantId, ids, nameById);
    if (peek.softIds.length === 0 && peek.hardIds.length === 0) {
      return { deleted: 0, softDeleted: 0, softDeletedIds: [], skipped: peek.skipped };
    }

    let outcome: ProductDeleteOutcome;
    try {
      // The row locks are bounded (5 s): a lock wait that times out is retried, then the coded 503 (SA-767 R6).
      outcome = await stockTxBounded(
        this.prisma,
        "products.bulkDelete",
        (tx: any) => applyProductDelete(tx, { tenantId, ids, nameById, preSoftIds: peek.softIds }),
        { timeout: 60_000 },
      );
    } catch (e) {
      // A unique or foreign-key violation is a coded 409 (nothing was written), never an uncoded 500.
      throw mapProductDeleteError(e);
    }

    // ONE coalesced event for the whole batch (clearAll delegates HERE, so it
    // must NOT emit as well - that would double-fire for a single request).
    if (outcome.softDeleted > 0 || outcome.deleted > 0) this.emitProductChanged(null, "bulk");
    return outcome;
  }

  async importFromZoho(dto: ImportProductsDto): Promise<{
    created: number;
    skipped: number;
    errors: Array<{ row: number; name: string; reason: string }>;
  }> {
    // Same flag.forecasting gate as every other reorder writer — the whole batch is refused
    // before any write when one item carries a reorder point.
    if (dto.items.some((item) => item.reorderPoint != null)) await this.assertReorderAllowed();

    let created = 0;
    let skipped = 0;
    const errors: Array<{ row: number; name: string; reason: string }> = [];
    // S4: one cached flag read before the loop (and before any transaction).
    const unitsV2 = await this.unitsPricesV2.isOn(this.entitlements, this.prisma.getTenantId());

    for (let i = 0; i < dto.items.length; i++) {
      const item = dto.items[i];
      const rowNum = i + 1;

      try {
        // Check for duplicate name
        const nameTaken = await this.prisma.forTenant().product.findFirst({
          where: { name: sameAnyCase(item.name), isActive: true },
          select: { id: true },
        });
        if (nameTaken) {
          skipped++;
          continue;
        }

        // Check for duplicate SKU
        if (item.sku) {
          const existing = await this.prisma
            .forTenant()
            .product.findFirst({ where: { sku: item.sku, isActive: true } });
          if (existing) {
            skipped++;
            continue;
          }
        }

        // Check for duplicate barcode
        if (item.barcode) {
          const existing = await this.prisma.forTenant().product.findFirst({
            where: { barcode: item.barcode, isActive: true },
          });
          if (existing) {
            // If no SKU collision but barcode exists, skip
            skipped++;
            continue;
          }
        }

        // B964-2: a formula-led NEW name rejects THIS row (readable reason); the rest of the batch still imports. Checked only
        // once the row would actually be created (change-only): a name that matches a stored product is a plain skip above.
        const nameViolation =
          productNameViolation({ name: item.name }) ?? productCategoryViolation(item.category);
        if (nameViolation) {
          errors.push({ row: rowNum, name: item.name, reason: nameViolation });
          continue;
        }

        // B562 follow-up: an opening balance written straight onto
        // currentStock with no StockMovement permanently "gaps" this
        // product's ledger — replayProduct (inventory.service.ts) would
        // never see where that quantity came from, so it refuses EVERY
        // future backdated purchase/adjustment on it forever. Model the
        // opening stock as a PURCHASE movement instead, exactly like a real
        // recordPurchase would, so the replay treats it as a legitimate
        // ledger baseline rather than a gap. Wrapped in a transaction so the
        // product and its opening movement land atomically.
        const openingStock = new Prisma.Decimal(item.currentStock ?? "0");
        const openingCost = item.averageCost != null ? new Prisma.Decimal(item.averageCost) : null;
        const tenantIdForBulk = this.prisma.getTenantId();
        if (!tenantIdForBulk) throw new BadRequestException("No tenant context");
        await this.prisma.tenantTransaction(async (tx: any) => {
          // #2717 M1 (SA-572b Q4/Q6): lock+check BEFORE the create, same as the single-row create().
          await claimCodes(tx, {
            tenantId: tenantIdForBulk,
            productId: null,
            actorId: null,
            codes: codeClaims(item, null),
          });
          if (item.barcode) {
            await lockBarcodeCodes(tx, tenantIdForBulk, [item.barcode]);
            await assertBarcodeAvailable(tx, {
              tenantId: tenantIdForBulk,
              productId: null,
              code: item.barcode,
            });
          }
          let created: { id: string };
          try {
            created = await tx.product.create({
              data: {
                name: item.name,
                sku: item.sku ?? null,
                barcode: item.barcode ?? null,
                unit: item.unit,
                pricePerUnit: item.pricePerUnit,
                priceTier2: newProductTierFallback(unitsV2, item.pricePerUnit),
                priceTier3: newProductTierFallback(unitsV2, item.pricePerUnit),
                priceTier4: newProductTierFallback(unitsV2, item.pricePerUnit),
                priceTier5: newProductTierFallback(unitsV2, item.pricePerUnit),
                category: item.category ?? null,
                description: item.description ?? null,
                isActive: item.isActive ?? true,
                // currentStock keeps its default 0; the helper books the opening row (SA-927).
                averageCost: openingCost,
                reorderPoint: item.reorderPoint ?? null,
              },
            });
          } catch (e) {
            mapBarcodeUniqueViolation(e, item.barcode ?? "");
          }
          if (!openingStock.isZero()) {
            // SA-927: the opening PURCHASE row goes through the one writer (stockAfter = openingStock);
            // the average is SET to the opening cost so avgCostAfter and Product.averageCost match it.
            await applyStockMovements(
              tx,
              tenantIdForBulk,
              [
                {
                  productId: created.id,
                  type: MovementType.PURCHASE,
                  quantity: openingStock,
                  unitCost: openingCost,
                  average: openingCost ? { set: openingCost } : "keep",
                  notes: "Opening stock (bulk import)",
                },
              ],
              { productIds: [created.id] },
            );
          }
          await syncProductBarcodesFromLegacy(tx, {
            tenantId: tenantIdForBulk,
            productId: created.id,
            barcode: item.barcode ?? null,
            unitsPerBox: null,
          });
          await syncCategoryLabel(tx, {
            tenantId: tenantIdForBulk,
            productId: created.id,
            text: item.category,
          });
          return created;
        });

        created++;
      } catch (err: any) {
        // F8-003: never echo the raw Prisma/exception text (it discloses table
        // and column names). Log the real error server-side; return a generic
        // per-row reason to the client.
        this.logger.warn(
          `Bulk product import row ${rowNum} ("${item.name}") failed: ${err?.message}`,
        );
        errors.push({ row: rowNum, name: item.name, reason: "Import failed" });
      }
    }

    // ONE coalesced event for the whole import, never one per created row.
    if (created > 0) this.emitProductChanged(null, "bulk");
    return { created, skipped, errors };
  }
}
