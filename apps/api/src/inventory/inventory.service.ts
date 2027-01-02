import { API_ERROR_CODES } from "../common/api-error-codes";
import { effectiveUnitCost } from "./effective-unit-cost";
import { numberYear } from "../common/number-year";
import {
  STOCK_TX_OPTIONS,
  lockProductsForStock,
  setStockLockTimeout,
} from "../common/product-locks";
import { productNameViolation } from "../common/text-cell-guards";
import { IdempotencyService } from "../common/idempotency.service";
import { createPurchaseOrderGuarded, poCreateFingerprint } from "./po-create-guard";
import {
  ADJUSTMENT_KEY_SCOPE,
  adjustmentBodyHash,
  normalizeAdjustmentKey,
  replayOf,
  warnNoAdjustmentKey,
  type StoredAdjustment,
} from "./adjustment-idempotency";
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from "@nestjs/common";
import { assertSellableLines } from "../products/sellable-lines";
import { lockLabelCategoriesForText, syncCategoryLabel } from "../product-categories/label-writer";
import {
  assertParentUsable,
  parentInvalid,
  PRODUCT_PARENT_REASONS,
} from "../products/product-parent";
import type { ProductCountResult, PurchaseOrderReceipt, StockRepeat } from "@routeflow/types";
import * as crypto from "crypto";
import {
  AdjustmentReason,
  CostingMethod,
  MovementType,
  Prisma,
  PurchaseOrderStatus,
  VendorBillStatus,
  type StockMovement,
} from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { costNeededForItems, maySeeCost } from "../common/cost-fields";
import { costVisibleFor } from "../common/cost-read-viewer";
import { operatorDeniedGroups } from "../auth/permissions/operator-denied-groups";
import { permissionDeniedException } from "../auth/permissions/permission-errors";
import type { PermissionPrincipal } from "../auth/permissions/operator-permissions.service";
import { FeatureConfigService } from "../billing/feature-config.service";
import {
  familyPricesForNewVariant,
  lockFamilyRow,
  readFamilyPriceMode,
} from "../products/family-price";
import { billLineUnit, linePack, normalizeBoxesPieces, roundMoney } from "@routeflow/pricing";
import { pieceCostsForBulk, readTypedCost } from "./cost-unit";
import { loadUnitLadders } from "../orders/unit-line-build";
import { editedLinePack, assertWholeLotReceive } from "../vendor-bills/bill-line-identity";
import { classifyBillLinePack } from "../vendor-bills/bill-line-pack";
import { lockBillRows } from "../vendor-bills/bill-locks";
import { fetchInvoicedSaleLines, roundQty } from "../common/invoiced-sales";
import { poLineFromInput } from "./po-line-input";
import {
  createActualCharge,
  createEstimateCharge,
  toChargeRow,
  voidEstimateCharge,
  type ChargeRow,
  type CreateChargeInput,
} from "./po-charge-writer";
import {
  poChargeBodyHash,
  poChargeKeyScope,
  warnNoChargeKey,
  type StoredCharge,
} from "./po-charge-replay";
import { resolveReceiveLines, type ReceiveResolveFault } from "./po-receive-resolve";
import {
  acceptedQty,
  damagedByItem,
  mintServerKey,
  receiveRequestHash,
  resolveReceiptKey,
  writeReceipt,
} from "./po-receipt-writer";
import { withFamilyMark } from "../products/family-regulated";
import { bareVariantLabel, variantNameWrite } from "../products/product-variant-name";
import { nameHolder } from "../products/product-name-rules";
import { effectiveCostingMethod } from "./costing-method-policy";
import { costFieldOf, writeCostChanged } from "../products/cost-audit";
import { putBackCost } from "../products/cost-put-back";
import { writeStockAdjusted, writeStockCounted } from "./stock-audit";
import { NOT_MARKED } from "./stock-mark";
import { auditIdentity } from "../audit/request-actor";
import { currentRequestRole } from "../tenant/impersonation-context";
import { assertUniqueCostBasisProducts } from "./cost-basis-duplicates";
import { costDecimal, planLotConsumption } from "./costing";
import { REPLAY_CORRECTION_PREFIX, foldLedger, isReplayCorrection } from "./fold-ledger";
import { resolveSaleCost, saleMovementRow } from "./sale-movement";
import { readStockPositions } from "./stock-position";
import { assertPoHasNoPostedCharges, settleLandedCharge } from "./landed-cost-posting";
import { applyStockMovements, type LockedStock, type StockMovementRow } from "./stock-movements";
import { poReversalNote, poReversalOf } from "./bill-revert";
import { poGoodsUsedConflict, productsUsedSinceReceipt } from "./po-use-since-receipt";
import {
  boxIntrosOf,
  introsAfter,
  packFactor,
  receivedBeforePackError,
} from "../products/pack-intro-undo";
import { documentStockDate, stockWriteDate, type DocumentStockDate } from "./stock-write-date";
import { RecordPurchaseDto } from "./dto/record-purchase.dto";
import { RecordAdjustmentDto } from "./dto/record-adjustment.dto";
import { ProductCountDto } from "./dto/product-count.dto";
import { MAX_PIECES, describeParts, lockedLadderOf, piecesOf } from "./product-count";
import { CommitStockCountDto } from "./dto/commit-stock-count.dto";
import {
  CommitStockCountSessionDto,
  ListStockCountSessionsDto,
  StartStockCountDto,
  UpsertStockCountLineDto,
} from "./dto/stock-count-session.dto";
import { buildMovementsWhere } from "./movements-where";
import { ListMovementsDto } from "./dto/list-movements.dto";
import { ListPurchaseOrdersDto } from "./dto/list-purchase-orders.dto";
import { UpdatePurchaseOrderDto } from "./dto/update-purchase-order.dto";
import type { PurchaseOrderLineNoteInput } from "@routeflow/types";
import { CreateSupplierDto } from "./dto/create-supplier.dto";
import { UpdateSupplierDto } from "./dto/update-supplier.dto";
import { SetCostBasisDto } from "./dto/set-cost-basis.dto";
import { BulkSetCostBasisDto } from "./dto/bulk-set-cost-basis.dto";
import { RecomputeCostsDto } from "./dto/recompute-costs.dto";
import { VariantAssignDto } from "./dto/variant-assign.dto";
import { retryStockTx, stockTxRetryState } from "../common/tx-retry";
import { PO_BUSY_MESSAGE, withPoSendLock } from "./po-send-lock";
import { tenantTimeZone } from "../common/tenant-time-zone";
import {
  advisoryXactLock,
  LockUnavailableError,
  tryAdvisoryXactLockShared,
  withAdvisoryLock,
  type LockResult,
} from "../common/db-locks";
import {
  absoluteCountChanged,
  COUNT_COMMIT_BATCH,
  COUNT_LOCK_ATTEMPTS,
  COUNT_LOCK_RETRY_MS,
  computeCommitProgress,
  productInOpenCount,
  refuseIfSeeding,
  refuseWhileSeeding,
  roundCountQty,
  STOCK_COUNT_LOCK_FAMILY,
  STOCK_COUNT_PRODUCT_LOCK_FAMILY,
  stockCountCommitting,
  stockCountReference,
  stockCountSkipNote,
  type StockCountCommitOutcome,
  type StockCountCommitProgress,
  type StockCountSkippedProduct,
  type StockCountSkipReason,
} from "./stock-count-commit";
import {
  discardUnfinishedSeed,
  findOpenCountConflicts,
  planSeedLines,
  type SeedLine,
  seedCompletionStamp,
  seedStockCountLines,
} from "./stock-count-seed";
import {
  readResetMarker,
  refuseIfResetSession,
  resetInProgress,
  resetRequestIdTaken,
  writeResetCommitted,
  writeResetStarted,
} from "./stock-reset-marker";
import { readStockCountProgress } from "./stock-count-progress";
import { assertNotDurableCountId, assertStockReferenceFree } from "./reserved-reference";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { AuditService } from "../audit/audit.service";
import { tenantSafeParentView, writeFamilyAssigned } from "../products/product-parent";
import { sameAnyCase } from "../common/any-case";

/**
 * Interactive-tx options of a count add / amend (SA-767 r-note 5 SA-3). The product-lock helper bounds its
 * wait with `lock_timeout` 5 s (STOCK_LOCK_TIMEOUT); Prisma's default tx timeout is also 5 s, so a stuck
 * holder would surface as an unmapped P2028 500. 15 s lets the 5 s lock timeout fire first (55P03 -> 503).
 */
const COUNT_ADD_TX_OPTIONS = STOCK_TX_OPTIONS;

// B562 PR-3: the fold and its correction marks live in fold-ledger.ts (row 635, SA-902 MUST 3); re-exported for callers.
export { REPLAY_CORRECTION_PREFIX, isReplayCorrection } from "./fold-ledger";
// Row 563: the date gate lives in stock-write-date.ts; re-exported for this module's existing spec.
export { effectiveDateOf } from "./stock-write-date";
/** Averages closer than this are the same cost (costDecimal keeps 4dp). */
const AVG_CORRECTION_EPSILON = new Prisma.Decimal("0.0001");
/** `qtyReceived` is Decimal(10,3). */
const MAX_RECEIVED_QTY = 9_999_999;

type SavedPurchase = StockMovement & { sizeChanged: boolean };

/** The slice of a StockCountLine a batch commit reads. */
interface StockCountBatchLine {
  id: string;
  productId: string;
  mode: string;
  countedQty: Prisma.Decimal;
  expectedQty: Prisma.Decimal;
  unitCostOverride: Prisma.Decimal | null;
}

/** A receipt a PO re-apply reversed, as the re-post needs it (SA-808 §5: one re-post per receipt). */
interface ReversedReceipt {
  qty: Prisma.Decimal;
  /** The receipt's own instant — where its re-post books unless that period is filed. */
  effectiveAt: Date;
  /** True when that period is filed: the re-post books now (its own stamp), like its reversal. */
  moved: boolean;
}

/**
 * W-1484: the line-note writes of a PO save, id -> trimmed note (blank = null). Every id must be unique and one of
 * `lineIds` (the PO's lines, or only its KEPT lines when `items` is also sent), else 400 before anything is written.
 */
function lineNoteWrites(
  lineNotes: PurchaseOrderLineNoteInput[] | undefined,
  lineIds: ReadonlySet<string>,
): Map<string, string | null> {
  const writes = new Map<string, string | null>();
  for (const { id, note } of lineNotes ?? []) {
    if (!lineIds.has(id)) throw new BadRequestException("That line is not on this order.");
    if (writes.has(id))
      throw new BadRequestException("A line appears more than once in the notes.");
    writes.set(id, note?.trim() || null);
  }
  return writes;
}

/** The PO status its received quantities say: every line in full, some of it, or null for nothing. */
function statusFromReceived(items: { qtyReceived: Prisma.Decimal; qtyOrdered: Prisma.Decimal }[]) {
  if (items.every((i) => Number(i.qtyReceived) >= Number(i.qtyOrdered)))
    return PurchaseOrderStatus.RECEIVED;
  return items.some((i) => Number(i.qtyReceived) > 0) ? PurchaseOrderStatus.PARTIAL : null;
}

@Injectable()
export class InventoryService {
  private readonly logger = new Logger(InventoryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly stockAlerts: StockAlertService,
    // B562 PR-3: the recompute-costs apply path writes its own audit row (global AuditModule).
    @Optional() private readonly audit?: AuditService,
    // #2717 M2 (SA-574 Q2): the `mixed_packs` mode read; absent = "off" (today's behavior).
    @Optional() private readonly featureConfig?: FeatureConfigService,
    // SA-1222: the PO create replays an Idempotency-Key (global CommonModule); absent in a unit test = no key guard.
    @Optional() private readonly idempotency?: IdempotencyService,
  ) {}

  /**
   * P5-03: fire Notify-me stock alerts for products whose stock just
   * increased. Always called AFTER the inventory transaction has committed
   * (never inside it) and NEVER throws — a slow or failed push must not roll
   * back or break the stock write. Idempotent across paths: the service only
   * transitions PENDING → NOTIFIED, so a second call fires nothing.
   *
   * Fire-and-forget: the fan-out (one push per pending subscriber) can be slow
   * for a heavily-subscribed product, so it must NOT block the operator's HTTP
   * response. We start it and return immediately; the tenant AsyncLocalStorage
   * context is retained by the detached continuations, and any error is logged
   * (fireForProducts already swallows per-alert push failures internally).
   */
  // Public: vendor-bill receive is the main restock path and must fire the
  // same alerts as a manual purchase (it never did — a G7 gap).
  fireStockAlerts(productIds: string[]): void {
    if (productIds.length === 0) return;
    void this.stockAlerts.fireForProducts(productIds).catch((err) => {
      this.logger.warn(`Stock-alert fire failed (non-fatal): ${(err as Error).message}`);
    });
  }

  // ─── Stock overview ──────────────────────────────────────────────────────────

  /**
   * The single effective-cost + carrying-value rule shared by getStockOverview
   * and getValuation so the two money surfaces never disagree:
   *   • STANDARD → standardCost ?? averageCost.
   *   • everything else → averageCost.
   *
   * Valuation is weighted-average for every method, because every WRITE path is:
   * `nextAverageCost` maintains `Product.averageCost` on each receipt regardless
   * of `costingMethod`. This used to value FIFO/LIFO products from open stock
   * lots instead, which was only sound while lots were drawn down on sale — and
   * `recordSale`, the sole draw-down, has had no caller since c5f579c2. Lots
   * therefore only ever grew while `currentStock` fell, so the lot branch
   * reported the cost of every unit ever received, including everything already
   * sold (measured at $12,463 over 54 products before this changed). Reading the
   * average keeps the read consistent with the write and cannot drift that way.
   */
  private effectiveValue(p: {
    costingMethod: CostingMethod;
    currentStock: Prisma.Decimal | number;
    averageCost: Prisma.Decimal | null;
    standardCost: Prisma.Decimal | null;
  }): { unitCost: number | null; value: number | null } {
    const stock = Number(p.currentStock);
    const eff = effectiveUnitCost(p);
    return eff != null
      ? { unitCost: eff, value: +(stock * eff).toFixed(4) }
      : { unitCost: null, value: null };
  }

  /**
   * W-1479: with a `viewer`, the cost figures ride on each item only when `maySeeCost` admits them (the one
   * cost-access rule, common/cost-fields.ts). No viewer: none. Stays non-async up to the tenant check so a
   * missing tenant throws at once.
   */
  getStockPositions(ids: string[], opts: { excludePoId?: string }, viewer?: PermissionPrincipal) {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) throw new BadRequestException("A tenant context is required.");
    const db = this.prisma.forTenant();
    if (!viewer) return readStockPositions(db, tenantId, ids, opts);
    return operatorDeniedGroups(this.prisma, viewer).then((deniedGroups) =>
      readStockPositions(db, tenantId, ids, opts, maySeeCost({ role: viewer.role, deniedGroups })),
    );
  }

  /**
   * `viewer` is required: the cost figures (averageCost, standardCost, totalValue) are filled only when
   * `maySeeCost` admits the caller (common/cost-fields.ts, the one cost-access rule); every other caller
   * the route admits gets the same rows with those three null.
   */
  async getStockOverview(viewer: PermissionPrincipal) {
    const costVisible = maySeeCost({
      role: viewer.role,
      deniedGroups: await operatorDeniedGroups(this.prisma, viewer),
    });
    // W-1299: the Inventory page needs five family facts per row (kind, variant name, parent id, family
    // name, "has variants"). It used to read the WHOLE catalog a second time for them (every column,
    // barcodes, each variant twice, one signed image link per product); they ride on this read instead.
    // The rules are the list's own: a variant counts only when active and in this tenant, and a parent
    // from another tenant is never followed (B1211). `kind` lets Create purchase order drop a FAMILY
    // (a container, never a line) without its own catalog read.
    const tenantId = this.prisma.getTenantId();
    const products = await this.prisma.forTenant().product.findMany({
      orderBy: { name: "asc" },
      select: {
        id: true,
        name: true,
        kind: true,
        variantName: true,
        nameIsWhole: true,
        parentProductId: true,
        parent: { select: { name: true, tenantId: true } },
        _count: {
          select: { variants: { where: { isActive: true, ...(tenantId ? { tenantId } : {}) } } },
        },
        sku: true,
        category: true,
        unit: true,
        currentStock: true,
        averageCost: true,
        costingMethod: true,
        standardCost: true,
        isActive: true,
        unitsPerBox: true,
        packLabel: true,
        baseUnitLabel: true,
        reorderPoint: true,
        reorderQty: true,
        trackedCategoryId: true,
      },
    });

    return products.map(({ _count, parent, ...p }) => {
      const stock = Number(p.currentStock);
      const { unitCost, value } = this.effectiveValue(p);
      return {
        ...p,
        variantName: p.variantName ?? null,
        parentProductId: p.parentProductId ?? null,
        parent: tenantSafeParentView(parent, tenantId),
        hasVariants: (_count?.variants ?? 0) > 0,
        currentStock: stock,
        averageCost: costVisible ? unitCost : null,
        standardCost: costVisible ? p.standardCost : null,
        costingMethod: p.costingMethod,
        totalValue: costVisible ? value : null,
        ...(costVisible ? {} : { hasCost: unitCost !== null }), // W-3902: is one saved, never the figure
      };
    });
  }

  // ─── Movements ───────────────────────────────────────────────────────────────

  async listMovements(query: ListMovementsDto) {
    const page = Number(query.page ?? 1);
    const limit = Number(query.limit ?? 50);
    const skip = (page - 1) * limit;

    const where = buildMovementsWhere(query, await tenantTimeZone(this.prisma));

    const [data, total] = await Promise.all([
      this.prisma.forTenant().stockMovement.findMany({
        where,
        skip,
        take: limit,
        orderBy: [{ effectiveAt: "desc" }, { createdAt: "desc" }, { id: "desc" }],
        include: {
          product: {
            select: {
              id: true,
              name: true,
              sku: true,
              unit: true,
              variantName: true,
              nameIsWhole: true,
              parentProductId: true,
              parent: { select: { name: true, tenantId: true } },
            },
          },
          supplier: { select: { id: true, name: true } },
          performedBy: { select: { id: true, username: true } },
        },
      }),
      this.prisma.forTenant().stockMovement.count({ where }),
    ]);

    return {
      data: data.map((row) => this.withTenantSafeParent(row)),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  /**
   * A row's product keeps its family name only when that parent belongs to the caller's tenant (B1211, the
   * read-side rule `tenantSafeParentView` carries); a parent from another tenant is ignored, so the row
   * shows the bare variant name.
   */
  private withTenantSafeParent<
    R extends { product: { parent?: { name: string; tenantId?: string | null } | null } | null },
  >(row: R): R {
    if (!row.product) return row;
    const tenantId = this.prisma.getTenantId();
    return {
      ...row,
      product: { ...row.product, parent: tenantSafeParentView(row.product.parent, tenantId) },
    };
  }

  /** W-3351: what a repeat is told, read after the key lock (a first press that was still running is in it). */
  private async repeat(tx: Prisma.TransactionClient, productId: string, firstId: string | null) {
    const { currentStock } = await tx.product.findUniqueOrThrow({ where: { id: productId } });
    const first = firstId && (await tx.stockMovement.findUnique({ where: { id: firstId } }));
    const told = { replayed: true as const, stockNow: Number(currentStock) };
    if (!first) return told;
    const since = { createdAt: { gte: first.createdAt }, id: { not: first.id } };
    const { _sum, _max } = await tx.stockMovement.aggregate({
      where: { productId, type: MovementType.ADJUSTMENT, ...since, ...NOT_MARKED },
      _sum: { quantity: true },
      _max: { createdAt: true },
    });
    const correctedAt = _max.createdAt?.toISOString();
    const corrected = correctedAt && { correctedAt, correctedSince: Number(_sum.quantity) };
    return { ...told, savedAt: first.createdAt.toISOString(), ...corrected };
  }

  async recordPurchase(dto: RecordPurchaseDto, performedById: string, idempotencyKey?: string) {
    assertStockReferenceFree(dto.reference); // B640
    const product = await this.prisma
      .forTenant()
      .product.findUnique({ where: { id: dto.productId } });
    if (!product) throw new NotFoundException("Product not found");
    assertSellableLines([product]); // WS8: a FAMILY is never stocked (no StockLot / StockMovement)

    if (dto.supplierId) {
      const supplier = await this.prisma
        .forTenant()
        .supplier.findUnique({ where: { id: dto.supplierId } });
      if (!supplier) throw new NotFoundException("Supplier not found");
    }

    // Boxed payloads convert to pieces up front; a bare `quantity` KEEPS
    // meaning pieces (existing callers must be untouched). Mirrors
    // vendor-bills' lineInventoryDelta contract: everything below this line
    // is PIECES.
    const explicitBoxed = dto.boxes != null || dto.pieces != null;
    const qtyPieces = explicitBoxed
      ? normalizeBoxesPieces({
          boxes: dto.boxes,
          pieces: dto.pieces,
          // W-3298: a cost for a box of `expectedFactor` pieces came with boxes of that size.
          unitsPerBox: (dto.per === "pack" && dto.expectedFactor) || product.unitsPerBox,
        }).qty
      : (dto.quantity ?? 0);
    if (!(qtyPieces > 0)) {
      throw new BadRequestException("Purchase quantity must be greater than zero");
    }

    // dto.unitCost is quoted per SELLING UNIT — a box when the payload is
    // explicitly boxed (mirrors the box-priced selling convention in
    // @routeflow/pricing), a piece otherwise. Convert to per-piece before AVCO
    // math, since Product.averageCost is contractually per piece.
    const rawUnitCost = costDecimal(dto.unitCost);
    const unitsPerBox = Number(product.unitsPerBox ?? 0);
    const baseUnitCost =
      explicitBoxed && unitsPerBox > 1 ? costDecimal(rawUnitCost.div(unitsPerBox)) : rawUnitCost;

    const qty = new Prisma.Decimal(qtyPieces);
    const tenantId = this.prisma.getTenantId();
    // W-3289: the body is part of the key, so a corrected entry saves and no reuse of a header is ever refused.
    const header = idempotencyKey?.trim();
    const key = header ? `${header}:${poCreateFingerprint({ ...dto })}` : undefined;

    // SA-767 L-2 (B286 / #2840): lock the product, THEN read the stock and average the blend comes
    // from, inside the tx. The read above only validates (existence, sellable, pack size): a purchase
    // committing in between would have its blend overwritten by an absolute value computed from it.
    // The whole tx re-runs on a 40P01 / 40001 / P2034 (nothing is captured across attempts); the
    // alert fires after the commit.
    const result = await retryStockTx("inventory.recordPurchase", () =>
      this.stockTx(async (tx): Promise<SavedPurchase & StockRepeat> => {
        if (key && this.idempotency) {
          // SA-767 R6: the key lock is this tx's first lock, so its wait is bounded first
          await setStockLockTimeout(tx);
          await this.idempotency.acquireLock(
            this.idempotency.hashFor(key, tenantId, "stock.purchase"),
            tx,
          );
          const hit = await this.idempotency.check<SavedPurchase>(
            key,
            tenantId,
            "stock.purchase",
            tx,
          );
          if (hit) return { ...hit, ...(await this.repeat(tx, dto.productId, hit.id)) };
        }
        // Row 563: a person-chosen date before a filed period's close is refused (409), never clamped. After the key
        // read, so a repeat whose month was filed since still gets its first answer.
        const effectiveDate = await stockWriteDate(tx, {
          tenantId,
          productIds: [dto.productId],
          raw: dto.effectiveDate,
        });
        // W-2207: a cost that names its unit (`per`) is read as the pack stands under the lock; it replaces the
        // boxes/pieces reading above. Without `per`, the figure is read exactly as before.
        let unitCost = baseUnitCost;
        let sizeChanged = false;
        if (dto.per !== undefined) {
          await this.lockProducts(tx, [dto.productId]);
          const pack = await tx.product.findUnique({ where: { id: dto.productId } });
          if (!pack) throw new NotFoundException("Product not found");
          const read = await readTypedCost(tx, {
            productId: dto.productId,
            pack,
            cost: dto.unitCost,
            fields: dto,
          });
          unitCost = costDecimal(read.cost);
          sizeChanged = read.sizeChanged;
        }
        // SA-927 §1: the helper locks, reads the counter/average under the lock, stamps stockAfter and
        // avgCostAfter (AVCO blends; STANDARD keeps) and writes the counter - the one writer.
        const [applied] = await applyStockMovements(tx, this.stockTenantId(), [
          {
            productId: dto.productId,
            type: MovementType.PURCHASE,
            quantity: qty,
            unitCost,
            average: { receive: unitCost },
            supplierId: dto.supplierId,
            reference: dto.reference,
            notes: dto.notes,
            performedById,
            // B562: the effective date is the accounting date; createdAt stays write-once.
            effectiveAt: effectiveDate,
          },
        ]);

        // Always create a StockLot for lot-tracking (used by FIFO/LIFO)
        await tx.stockLot.create({
          data: {
            productId: dto.productId,
            purchaseDate: effectiveDate,
            qty,
            remainingQty: qty,
            unitCost,
            reference: dto.reference,
            notes: dto.notes,
          },
        });

        const movement = await tx.stockMovement.findUniqueOrThrow({ where: { id: applied.id } });

        // A backdated purchase can change the average every later row implies. Later snapshots stay
        // as written (SA-136 §4); the replay appends one dated COST_BASIS correction if needed.
        await this.replayAfterBackdated(tx, dto.productId, effectiveDate, {
          trigger: `PURCHASE:${movement.id}`,
          performedById,
        });

        const saved = { ...movement, sizeChanged };
        if (key && this.idempotency) {
          await this.idempotency.save(key, tenantId, "stock.purchase", saved, tx);
        }
        return saved;
      }),
    );

    if (!result.replayed) this.fireStockAlerts([dto.productId]);
    return result;
  }

  /**
   * An entry with a past date: the average is worked out again when a later row exists. A gap in the ledger refuses the
   * entry, but not when only marked rows are later (W-3429): the person made none of them.
   */
  private async replayAfterBackdated(
    tx: Prisma.TransactionClient,
    productId: string,
    effectiveDate: Date,
    opts: { trigger: string; performedById: string },
  ): Promise<void> {
    const later = { productId, effectiveAt: { gt: effectiveDate } };
    if ((await tx.stockMovement.count({ where: later })) === 0) return;
    const ordinary = await tx.stockMovement.count({ where: { ...later, ...NOT_MARKED } });
    await this.recomputeProductInTx(tx, productId, {
      ...opts,
      ...(ordinary === 0 ? { throwOnGap: false } : {}),
    });
  }

  /**
   * B1415 M1b: `idempotencyKey` (the route's `Idempotency-Key` header) makes a retried adjustment apply once. The key is
   * locked, read and saved INSIDE the stock tx (see adjustment-idempotency.ts); no header applies as before, with a warn.
   */
  async recordAdjustment(dto: RecordAdjustmentDto, performedById: string, idempotencyKey?: string) {
    const key = normalizeAdjustmentKey(idempotencyKey); // R2: over 200 characters is a 400, before anything runs
    assertStockReferenceFree(dto.reference); // B640
    const product = await this.prisma
      .forTenant()
      .product.findUnique({ where: { id: dto.productId } });
    if (!product) throw new NotFoundException("Product not found");
    assertSellableLines([product]); // WS8: a FAMILY is never stocked (no StockLot / StockMovement)
    if (!key) warnNoAdjustmentKey(dto.productId); // R5

    const qty = new Prisma.Decimal(dto.quantity);
    // SA-804(3), legacy door: installed mobile builds post no reason. Accepted (stored null) until a
    // later diff enforces it; this line is the would-refuse signal that diff will be sized from.
    if (!dto.reason) {
      this.logger.warn(
        `recordAdjustment would refuse: no reason (product ${dto.productId}, reference ${dto.reference ?? "none"})`,
      );
    }
    const tenantId = this.prisma.getTenantId();
    const bodyHash = adjustmentBodyHash(dto);

    // SA-767 L-2: lock the product, then read the average the movement and the new lot are stamped
    // with INSIDE the tx (a purchase committing since the read above has moved it). The whole tx
    // re-runs on a 40P01 / 40001 / P2034; nothing is captured across attempts.
    const { movement: result, replayed } = await retryStockTx("inventory.recordAdjustment", () =>
      this.stockTx(async (tx): Promise<{ movement: StockMovement; replayed: boolean }> => {
        // B1415 M1b R1: the key lock (fails closed), then the read, BEFORE any stock write; a replay returns the
        // stored response and writes nothing (R3), a different body under the key is refused (R4).
        if (key && this.idempotency) {
          // SA-767 R6: the advisory lock is this tx's first lock, so its wait is bounded first (a default, set once)
          await setStockLockTimeout(tx);
          await this.idempotency.acquireLock(
            this.idempotency.hashFor(key, tenantId, ADJUSTMENT_KEY_SCOPE),
            tx,
          );
          const hit = await this.idempotency.check<StoredAdjustment>(
            key,
            tenantId,
            ADJUSTMENT_KEY_SCOPE,
            tx,
          );
          if (hit) return { movement: replayOf<StockMovement>(hit, bodyHash), replayed: true };
        }
        // Row 563: a person-chosen date before a filed period's close is refused (409), never clamped. The gate runs
        // AFTER the key read, so a replay whose month was filed since still returns (R3).
        const effectiveDate = await stockWriteDate(tx, {
          tenantId,
          productIds: [dto.productId],
          raw: dto.effectiveDate,
        });
        // SA-927 §1: the helper locks and reads under the lock; the average the lot is stamped with is
        // the one it read. Quantity-only adjustments never move the average ("keep").
        let lockedAverage: Prisma.Decimal | null = null;
        const [applied] = await applyStockMovements(
          tx,
          this.stockTenantId(),
          (locked) => {
            lockedAverage = locked.get(dto.productId)?.averageCost ?? null;
            return [
              {
                productId: dto.productId,
                type: MovementType.ADJUSTMENT,
                quantity: qty,
                average: "keep",
                reference: dto.reference,
                notes: dto.notes,
                // SA-804(3): why the stock moved (an enum + a note, required for OTHER); null from a legacy body.
                reason: dto.reason ?? null,
                reasonNote: dto.reasonNote?.trim() || null,
                performedById,
                // B562: the effective date is the accounting date; createdAt stays write-once.
                effectiveAt: effectiveDate,
              },
            ];
          },
          { productIds: [dto.productId] },
        );
        const locked = { averageCost: lockedAverage as Prisma.Decimal | null };
        const movement = await tx.stockMovement.findUniqueOrThrow({ where: { id: applied.id } });
        // W-1504 PR2: the audit row commits with the movement; a replay returned above and writes none.
        await writeStockAdjusted(tx, {
          tenantId: this.stockTenantId(),
          planned: [movement],
          applied: [movement],
          performedById,
        });

        // If positive adjustment, add to lots
        if (qty.gt(0)) {
          await tx.stockLot.create({
            data: {
              productId: dto.productId,
              purchaseDate: effectiveDate,
              qty,
              remainingQty: qty,
              unitCost: locked.averageCost ?? new Prisma.Decimal(0),
              reference: dto.reference ?? "ADJUSTMENT",
              notes: dto.notes,
            },
          });
        }

        // Backdated adjustment: the replay appends a dated correction if the average moved (§4)
        await this.replayAfterBackdated(tx, dto.productId, effectiveDate, {
          trigger: `ADJUSTMENT:${movement.id}`,
          performedById,
        });

        if (key && this.idempotency) {
          // the same tx as the movement: the row and its key commit or roll back together (R1)
          await this.idempotency.save(
            key,
            tenantId,
            ADJUSTMENT_KEY_SCOPE,
            { bodyHash, response: movement } satisfies StoredAdjustment,
            tx,
          );
        }
        return { movement, replayed: false };
      }),
    );

    if (qty.gt(0) && !replayed) this.fireStockAlerts([dto.productId]);
    return result;
  }

  /**
   * SA-828 (row 657) + SA-828a: set one product's stock to a count, or adjust it by a delta, entered
   * as parts in the product's units ("3 cases + 4 boxes"). Every factor is the SERVER's (the product's
   * ladder, `piecesOf`), resolved INSIDE the tx after the tenant-units SHARED lock (the SA-826 order),
   * never the client's and never before the tx; a packed unit is counted whole. The write is the count
   * commit's own body (`applyStockCountItemsInTx`: one ADJUSTMENT movement, a lot for a gain) carrying
   * the person's reason; the movement's note records the parts and the resolved factors. No
   * negative-stock refusal: a count can leave stock below zero exactly as a sale can.
   */
  async countProduct(
    productId: string,
    dto: ProductCountDto,
    performedById: string,
    idempotencyKey?: string,
  ): Promise<ProductCountResult> {
    const db = this.prisma.forTenant();
    const product = await db.product.findUnique({ where: { id: productId } });
    if (!product) throw new NotFoundException("Product not found");
    assertSellableLines([product]); // a FAMILY is never stocked

    if (!Array.isArray(dto.parts) || dto.parts.length === 0) {
      throw new BadRequestException("parts is required: what was counted, in which units");
    }
    if (dto.mode === "SET" && dto.sign !== undefined) {
      throw new BadRequestException("A SET is the counted total; only an ADJUST has a sign");
    }
    if (dto.mode === "ADJUST" && dto.parts.every((p) => Number(p.quantity) === 0)) {
      throw new BadRequestException("An adjustment must move at least some stock");
    }
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) throw new BadRequestException("Tenant context is required");
    // W-3332: ADJUST only (a key can't tell a repeated SET from a real recount). The contents are part of the key.
    const header = dto.mode === "ADJUST" ? idempotencyKey?.trim() : undefined;
    const key = header ? `${header}:${poCreateFingerprint({ productId, ...dto })}` : undefined;
    // Row 563: a person-chosen date before a filed period's close is refused (409), never clamped.
    const dated = (reader: Parameters<typeof stockWriteDate>[0]) =>
      stockWriteDate(reader, { tenantId, productIds: [productId], raw: dto.effectiveDate });
    // With a key it runs after the lookup, so a repeat whose month was filed since still gets its first answer.
    const earlyDate = key ? undefined : await dated(this.prisma.forTenant());
    const verb = dto.mode === "SET" ? "set to" : dto.sign === "-" ? "removed" : "added";
    const restockedProductIds: string[] = [];

    // SA-767 L-2: lock the product, then read the stock INSIDE the tx (a SET is `counted - the
    // locked stock`). The whole tx re-runs on a 40P01 / 40001 / P2034; alerts fire once, after commit.
    const result = await retryStockTx("inventory.countProduct", () =>
      this.stockTx(async (tx): Promise<ProductCountResult> => {
        restockedProductIds.length = 0;
        if (key && this.idempotency) {
          await setStockLockTimeout(tx);
          await this.idempotency.acquireLock(
            this.idempotency.hashFor(key, tenantId, "stock.count"),
            tx,
          );
          const hit = await this.idempotency.check<ProductCountResult>(
            key,
            tenantId,
            "stock.count",
            tx,
          );
          if (hit) return { ...hit, ...(await this.repeat(tx, productId, hit.movementId)) };
        }
        const effectiveDate = earlyDate ?? (await dated(tx));
        // SA-828a (the SA-826 order): the tenant-units SHARED lock FIRST, then the ladder on the tx,
        // then the stock lock. The factors are resolved here, never before the tx.
        const ladder = await lockedLadderOf(tx, tenantId, productId);
        await this.lockProducts(tx, [productId]);
        const locked = (await this.readLockedStockRows(tx, [productId])).get(productId);
        if (!locked) throw new NotFoundException("Product not found");
        // The pre-check read the product before the lock; a variant assign can have made it a FAMILY since.
        assertSellableLines([locked]); // SA-767 n2, as the count batch re-checks
        const stockBefore = locked.currentStock;
        // The pack fields, read under the row lock (a pack edit's UPDATE waits on it): the pack's size
        // is a factor too.
        const pack = await tx.product.findUnique({ where: { id: productId } });
        if (!pack) throw new NotFoundException("Product not found");
        const { pieces, parts } = piecesOf(pack, ladder, dto.parts);
        const signed = dto.mode === "ADJUST" && dto.sign === "-" ? pieces.neg() : pieces;
        if (dto.mode === "ADJUST" && signed.eq(0)) {
          throw new BadRequestException("An adjustment must move at least some stock");
        }
        // SA-957 L4: the stock this leaves must fit the column too (Decimal(10,3)): a 400, not a database error.
        const stockAfter = dto.mode === "SET" ? pieces : stockBefore.plus(signed);
        if (stockAfter.abs().gt(MAX_PIECES)) {
          throw new BadRequestException("That is more pieces than one count can hold. Count less.");
        }
        const note = `Product count: ${verb} ${describeParts(parts, pieces)}`;

        const applied = await this.applyStockCountItemsInTx(tx, {
          items: [
            { productId, quantity: Number(signed), mode: dto.mode === "SET" ? "REPLACE" : "ADD" },
          ],
          lockedMap: new Map([[productId, locked]]),
          reference: "PRODUCT_COUNT",
          effectiveDate,
          notes: note,
          performedById,
          restockedProductIds,
          reason: {
            reason: dto.reason as AdjustmentReason,
            reasonNote: dto.reasonNote?.trim() || null,
          },
        });
        const line = applied.lines[0];

        // Backdated count: replay the product's average from that date (same rule as recordAdjustment)
        if (line) {
          await this.replayAfterBackdated(tx, productId, effectiveDate, {
            trigger: `PRODUCT_COUNT:${line.movementId}`,
            performedById,
          });
        }

        const saved = {
          productId,
          mode: dto.mode,
          deltaPieces: line ? Number(line.delta) : 0,
          stockBefore: Number(stockBefore),
          stockAfter: Number(line ? line.stockAfter : stockBefore),
          movementId: line?.movementId ?? null,
        };
        if (key && this.idempotency) {
          await this.idempotency.save(key, tenantId, "stock.count", saved, tx);
        }
        return saved;
      }),
    );

    this.fireStockAlerts(restockedProductIds);
    return result;
  }

  // ─── Variant assignment (PR-D) ───────────────────────────────────────────────
  //
  // Moves stock atomically from a generic parent product to its variants.
  // "Unassigned stock" is not new state — it is simply the parent's own
  // currentStock. This is a TRANSFER (paired ADJUSTMENT movements sharing one
  // reference), not a receipt: it must never invent stock, and lots drawn from
  // the parent must exactly match the lots opened on the variants.

  /**
   * A 3-letter-prefix + 4-hex-digit SKU, identical to the auto-generation
   * `ProductsService.create()` uses when the caller omits one
   * (products.service.ts ~393-403) — kept in sync so a hand-rolled variant row
   * (see {@link createVariantRowInTx}) looks the same as one created through
   * the normal product form.
   */
  private generateVariantSku(name: string): string {
    const prefix = name
      .replace(/[^a-zA-Z]/g, "")
      .slice(0, 3)
      .toUpperCase()
      .padEnd(3, "X");
    const suffix = Math.floor(Math.random() * 0xffff)
      .toString(16)
      .toUpperCase()
      .padStart(4, "0");
    return `${prefix}-${suffix}`;
  }

  /**
   * Create a new variant row directly inside the transaction, WITHOUT calling
   * `ProductsService.create()`. That would be the preferred path (it is the
   * one documented inheritance implementation), but wiring `ProductsModule`
   * into `InventoryModule` is outside this package's file list — see the
   * deviation noted for this package. Every field `ProductsService.create()`
   * would have inherited from the parent when the DTO leaves it unset is
   * copied here explicitly instead (products.service.ts ~439-545): price
   * tiers, category, isTobacco, costingMethod, standardCost, unitsPerBox, and
   * the regulated set. `currentStock`/`averageCost` are deliberately NOT set
   * here — same as `create()`, a new variant starts at 0 stock / null cost,
   * and the caller applies this transfer's qty/cost the same way it would for
   * an existing variant.
   */
  private async createVariantRowInTx(
    tx: Prisma.TransactionClient,
    parent: {
      id: string;
      name: string;
      unit: string;
      pricePerUnit: Prisma.Decimal;
      priceTier2: Prisma.Decimal;
      priceTier3: Prisma.Decimal;
      priceTier4: Prisma.Decimal;
      priceTier5: Prisma.Decimal;
      category: string | null;
      isTobacco: boolean;
      costingMethod: CostingMethod;
      standardCost: Prisma.Decimal | null;
      unitsPerBox: number | null;
      trackedCategoryId: string | null;
      trackedSubcategoryId: string | null;
      regItemType: string | null;
      regUomCase: string | null;
      regUomUnit: string | null;
    },
    variantName: string,
    familyMode: "on" | "off" = "off",
    actorId: string | null = null,
  ) {
    // #2717 M2: mode on -> the family's five columns, re-read under its row lock (the `parent` this
    // tx read earlier may predate a family edit); off -> the parent row exactly as before.
    const tenantId = this.prisma.getTenantId();
    const priceColumns =
      familyMode === "on" && tenantId
        ? await familyPricesForNewVariant(tx, {
            tenantId,
            familyId: parent.id,
            dto: {},
            unitsPerBox: parent.unitsPerBox,
          })
        : {
            pricePerUnit: parent.pricePerUnit,
            priceTier2: parent.priceTier2,
            priceTier3: parent.priceTier3,
            priceTier4: parent.priceTier4,
            priceTier5: parent.priceTier5,
          };
    // B1: the label is stripped of the parent's name first.
    // W-3743: it gets its complete name, with the flavor beside it.
    const bareName = bareVariantLabel(variantName, parent.name);
    const { isTobacco, trackedCategoryId } = await withFamilyMark(tx, tenantId, parent);
    const created = await tx.product.create({
      data: {
        ...variantNameWrite(null, parent.name, { variantName: bareName }),
        parentProductId: parent.id,
        sku: this.generateVariantSku(bareName),
        unit: parent.unit,
        ...priceColumns,
        category: parent.category ?? undefined,
        isTobacco: isTobacco ?? false,
        // SA-804 (1): a variant never inherits a retired method; it takes the AVCO a stored FIFO/LIFO is costed as.
        costingMethod: effectiveCostingMethod(parent.costingMethod),
        standardCost: parent.standardCost ?? undefined,
        unitsPerBox: parent.unitsPerBox ?? undefined,
        trackedCategoryId: trackedCategoryId ?? null,
        trackedSubcategoryId: parent.trackedSubcategoryId ?? null,
        regItemType: parent.regItemType ?? null,
        regUomCase: parent.regUomCase ?? null,
        regUomUnit: parent.regUomUnit ?? null,
      },
    });
    // The variant copied its parent's category text: add-only label sync, same tx.
    await syncCategoryLabel(tx, { tenantId, productId: created.id, text: created.category });
    // SA-823 R11: a variant born under the parent is an assignment (fromParentId null), written in this same tx.
    await writeFamilyAssigned(tx, {
      tenantId,
      actorId,
      productId: created.id,
      fromParentId: null,
      toParentId: parent.id,
      variantName: created.variantName ?? null,
      via: "inventory",
    });
    return created;
  }

  async assignToVariants(dto: VariantAssignDto, performedById: string) {
    // B964-2: a NEW variant's name becomes Product.name / variantName: refuse a formula-led one with a coded 400 that names the
    // row, before any lock, transaction or write.
    dto.assignments.forEach((a, index) => {
      const violation = a.newVariant
        ? productNameViolation({ variantName: a.newVariant.name })
        : null;
      if (violation) {
        throw new BadRequestException({
          statusCode: 400,
          code: API_ERROR_CODES.TEXT_CELL_FORMULA_LEAD,
          field: "variantName",
          index,
          message: violation,
          error: "Bad Request",
        });
      }
    });
    const restockedProductIds: string[] = [];
    const familyMode = await readFamilyPriceMode(this.featureConfig, this.prisma.getTenantId());

    // SA-587e: the family-first lock order removes the deadlock, not a plain 40001/P2034 on the
    // Serializable tx, so the WHOLE attempt is retried (SA-767 L-2: through retryStockTx, so the
    // exhausted attempts are a coded 503 LOCK_UNAVAILABLE). The array is cleared at the start of each
    // attempt (a rolled-back attempt must not leak ids); alerts fire once, after the commit.
    // The parent's category text, read UNLOCKED and only to choose WHICH label to pre-lock below (nothing is decided on
    // it: the parent is re-read under its row lock). Needed only when a new variant will copy it.
    const preCategoryText = dto.assignments.some((a) => a.newVariant)
      ? ((
          await this.prisma
            .forTenant()
            .product.findUnique({ where: { id: dto.parentProductId }, select: { category: true } })
        )?.category ?? null)
      : null;
    const result = await retryStockTx("inventory.assignToVariants", () =>
      this.prisma.tenantTransaction(
        async (tx) => {
          restockedProductIds.length = 0;
          // #2717 M2 (SA-584 B1, house lock order: family -> recipe product -> variant rows): with the
          // family price authority on, take the FAMILY row before anything else. The target loop writes
          // existing variants (row lock V) and a NEW variant reads the family under FOR UPDATE
          // (`familyPricesForNewVariant`); a family price edit holds F and then writes V, so V -> F here
          // against F -> V there is a 40P01. Taken before the parent read too (lock first, read after).
          const lockTenantId = this.prisma.getTenantId();
          // SA-767: bound EVERY lock wait of this tx (the family row too) before the first lock; the stock helper
          // below only sets it while still unset, so this one stands.
          await setStockLockTimeout(tx);
          // House order label -> Product (SA-767 fold 5 / H2): a NEW variant copies the parent's category text and its
          // label sync (inside createVariantRowInTx) takes the label's advisory lock AFTER the Product rows, the
          // inverse of an admin label write. Pre-lock that label here, from the unlocked pre-tx read of the text.
          if (preCategoryText != null && lockTenantId) {
            await lockLabelCategoriesForText(tx, lockTenantId, [preCategoryText]);
          }
          if (familyMode === "on" && lockTenantId) {
            await lockFamilyRow(tx, lockTenantId, dto.parentProductId);
          }
          // SA-767 L-2: then the parent and every EXISTING target variant through the one stock lock
          // (house order: family role -> rest), before any Product value is read. New variants are
          // created below and need no lock.
          await this.lockProducts(tx, [
            dto.parentProductId,
            ...dto.assignments.flatMap((a) => (a.productId ? [a.productId] : [])),
          ]);
          const parent = await tx.product.findUnique({ where: { id: dto.parentProductId } });
          if (!parent) {
            throw parentInvalid(PRODUCT_PARENT_REASONS.NOT_FOUND, "Parent product not found");
          }
          // B1211: the same parent rule create() / update() / bulkAssignParent() apply, on the row just read under the
          // lock above (tenant-scoped by the transaction): an inactive product or a variant (one level only: a variant
          // of a variant is impossible in this model, so a variant cannot itself be split) is not a usable parent.
          assertParentUsable(parent);

          // Resolve each assignment's qty. Boxes/pieces win over a raw qty —
          // recomputed via normalizeBoxesPieces against the PARENT's
          // unitsPerBox — so a boxed generic can never be assigned as loose
          // pieces. Assignments resolving to 0 (or left blank) are dropped.
          const resolved = dto.assignments
            .map((a) => {
              if (a.boxes != null || a.pieces != null) {
                // A parent with no box packaging has no cases to convert:
                // normalizeBoxesPieces takes its non-boxed branch and reads the
                // (absent) `qty`, so the row would resolve to 0 and be dropped
                // silently. Reject instead of losing the operator's units.
                if (Number(parent.unitsPerBox ?? 0) <= 1) {
                  throw new BadRequestException(
                    `"${parent.name}" is not sold in boxes — send qty in base units, not boxes/pieces`,
                  );
                }
                return {
                  input: a,
                  qty: normalizeBoxesPieces({
                    boxes: a.boxes,
                    pieces: a.pieces,
                    unitsPerBox: parent.unitsPerBox,
                  }).qty,
                };
              }
              return { input: a, qty: a.qty ?? 0 };
            })
            .filter((r) => r.qty > 0);

          const totalQty = resolved.reduce((s, r) => s + r.qty, 0);

          // Validate the pool INSIDE the transaction, against a freshly-read
          // currentStock — re-validating here is what makes two concurrent
          // assignments of the same generic safe. Never hoist this check out.
          if (totalQty > Number(parent.currentStock)) {
            throw new BadRequestException({
              code: API_ERROR_CODES.INSUFFICIENT_UNASSIGNED,
              message: `Only ${parent.currentStock} unassigned in stock; tried to assign ${totalQty}`,
            });
          }
          if (resolved.length === 0) {
            throw new BadRequestException("No assignment resolved to a positive quantity");
          }

          // Resolve every target BEFORE any write: an existing productId must
          // be a child of THIS parent, and a new-variant name must not collide
          // with a sibling — so a later assignment failing can never leave an
          // earlier one's variant half-created (this only matters for the
          // mocked unit tests; a real transaction rolls back regardless).
          const targets: {
            qty: number;
            unitCostOverride?: number;
            existing: {
              id: string;
              variantName: string | null;
              currentStock: Prisma.Decimal;
              averageCost: Prisma.Decimal | null;
              costingMethod: CostingMethod;
            } | null;
            newVariantName: string | null;
          }[] = [];

          // Every target is written from the snapshot read here, so the same
          // target twice would compute both its average cost and its stockAfter
          // from the same pre-write stock — a corrupted average and a movement
          // ledger that no longer reconciles with the product row. Reject the
          // duplicate instead (no UI can produce one: both key rows by id).
          const seenProductIds = new Set<string>();
          const seenNewVariantNames = new Set<string>();

          for (const r of resolved) {
            const { input } = r;
            if (input.productId) {
              if (seenProductIds.has(input.productId)) {
                throw new BadRequestException(
                  `Variant ${input.productId} appears more than once — combine those rows into one assignment`,
                );
              }
              seenProductIds.add(input.productId);
              // Stock can only ever move into an ACTIVE child of THIS parent —
              // never into an unrelated product, and never onto a deactivated
              // variant (which is filtered out of every sellable surface, so the
              // units would read as gone).
              const existing = await tx.product.findFirst({
                where: { id: input.productId, parentProductId: parent.id, isActive: true },
              });
              if (!existing) {
                throw new BadRequestException(
                  `Product ${input.productId} is not an active variant of this parent`,
                );
              }
              targets.push({
                qty: r.qty,
                unitCostOverride: input.unitCostOverride,
                existing,
                newVariantName: null,
              });
            } else if (input.newVariant) {
              // Two rows asking for the same new name would both clear the
              // collision check (nothing is created yet at check time) and land
              // two identically-named siblings.
              // B1: judged on the BARE label; against the ACTIVE variants, by the name people see (W-3743).
              const bare = bareVariantLabel(input.newVariant.name, parent.name);
              const nameKey = bare.trim().toLowerCase();
              if (seenNewVariantNames.has(nameKey)) {
                throw new BadRequestException(
                  `A new variant named "${input.newVariant.name}" appears more than once`,
                );
              }
              seenNewVariantNames.add(nameKey);
              // a product with this flavor holds it here, as it always did, whatever its name says
              const inFamily = { tenantId: parent.tenantId, parentProductId: parent.id };
              const variantName = sameAnyCase(bare);
              const shows = { ...inFamily, isActive: true, variantName };
              const named = { ...inFamily, name: `${parent.name} - ${bare}`, family: parent.name };
              const nameTaken =
                (await tx.product.findFirst({ where: shows, select: { id: true } })) ??
                (await nameHolder(tx, named));
              if (nameTaken) {
                throw new BadRequestException(
                  `A variant named "${input.newVariant.name}" already exists for this product`,
                );
              }
              targets.push({
                qty: r.qty,
                unitCostOverride: input.unitCostOverride,
                existing: null,
                newVariantName: bare,
              });
            } else {
              throw new BadRequestException(
                "Each assignment must specify either productId or newVariant",
              );
            }
          }

          // The parent's effective unit cost, resolved by the SAME rule as
          // effectiveValue() (getStockOverview / getValuation): STANDARD reads
          // standardCost first, because recordPurchase deliberately never writes
          // averageCost for a STANDARD product — its averageCost column is
          // normally null forever. Reading the raw column alone would move a
          // STANDARD generic's stock at $0 and silently destroy that value.
          // Null when no cost is known anywhere (see the per-variant guard).
          const parentEffectiveCost =
            parent.costingMethod === CostingMethod.STANDARD
              ? (parent.standardCost ?? parent.averageCost)
              : parent.averageCost;

          // Lots are conserved, not invented: this is a transfer, not a
          // receipt. Draw the parent's lots down for the TOTAL qty being moved,
          // mirroring recordSale's planLotConsumption usage exactly (same
          // helper, same query shape, same post-consumption update). Unlike
          // recordSale this always runs, never gated on costingMethod — a
          // transfer must conserve lots for every costing label, not only the
          // FIFO/LIFO methods recordSale itself draws down for.
          const totalQtyDecimal = new Prisma.Decimal(totalQty);
          const parentLots = await tx.stockLot.findMany({
            where: { productId: parent.id, remainingQty: { gt: 0 } },
            orderBy: { purchaseDate: "asc" },
          });
          const parentFallbackCost = costDecimal(parentEffectiveCost ?? 0);
          const lotPlan = planLotConsumption(parentLots, totalQtyDecimal, parentFallbackCost);
          for (const consumption of lotPlan.consumptions) {
            await tx.stockLot.update({
              where: { id: consumption.id },
              data: { remainingQty: { decrement: consumption.take } },
            });
          }
          // Only the quantity the parent's lots actually covered may be re-lotted
          // on the variant side. `uncovered` is real: a catalog imported with
          // opening stock writes currentStock with no StockLot at all, and
          // opening variant lots for that share would invent lot quantity the
          // parent never gave up. The uncovered remainder simply stays un-lotted,
          // exactly as it was on the parent.
          let lotCredit = totalQtyDecimal.sub(lotPlan.uncovered);

          // One negative ADJUSTMENT on the parent for the TOTAL. The parent's
          // average is NEVER changed by this transfer — removing units at the
          // average cost does not move the average — so the snapshot simply
          // carries the existing average forward.
          const parentStockAfter = parent.currentStock.sub(totalQtyDecimal);
          const reference = `VARIANT_ASSIGN-${crypto.randomUUID()}`;
          const parentNotes = dto.notes
            ? `${dto.notes} — Split into variants`
            : "Split into variants";

          // SA-927 §1: every row (parent out, variants in) goes through applyStockMovements once, after
          // the variants exist; the parent leg is first, and the helper returns ids in input order (master order).
          const stockRows: StockMovementRow[] = [
            {
              productId: parent.id,
              type: MovementType.ADJUSTMENT,
              quantity: totalQtyDecimal.neg(),
              average: "keep",
              reference,
              notes: parentNotes,
              performedById,
            },
          ];

          const assignmentResults: {
            productId: string;
            variantName: string | null;
            qty: number;
            unitCost: number;
            created: boolean;
          }[] = [];

          for (const target of targets) {
            const qtyDecimal = new Prisma.Decimal(target.qty);
            const variant = target.existing
              ? target.existing
              : await this.createVariantRowInTx(
                  tx,
                  parent,
                  target.newVariantName!,
                  familyMode,
                  performedById,
                );

            // Cost: unitCostOverride ?? the parent's EFFECTIVE cost. STANDARD-
            // costed variants are valued from their own operator-set cost, so a
            // transfer must never overwrite it — mirrors recordPurchase and the
            // vendor-bill receive path's identical guard. When no cost is known
            // anywhere the average is left alone too: stamping a fabricated 0
            // would read as a real "$0 cost" in getValuation and drop the
            // variant off the "no cost set" report.
            const resolvedCost = target.unitCostOverride ?? parentEffectiveCost ?? null;
            const unitCost = costDecimal(resolvedCost ?? 0);
            const updatesAverage =
              variant.costingMethod !== CostingMethod.STANDARD && resolvedCost != null;
            const variantNotes = dto.notes
              ? `${dto.notes} — Assigned from ${parent.name}`
              : `Assigned from ${parent.name}`;

            const lotQty = lotCredit.gt(qtyDecimal) ? qtyDecimal : lotCredit;
            if (lotQty.gt(0)) {
              await tx.stockLot.create({
                data: {
                  productId: variant.id,
                  purchaseDate: new Date(),
                  qty: lotQty,
                  remainingQty: lotQty,
                  unitCost,
                  reference,
                  notes: variantNotes,
                },
              });
              lotCredit = lotCredit.sub(lotQty);
            }

            stockRows.push({
              productId: variant.id,
              type: MovementType.ADJUSTMENT,
              quantity: qtyDecimal,
              // W-2014: no cost known anywhere = no cost on the row (the fold reads a 0 as a real $0 cost).
              unitCost: resolvedCost == null ? null : unitCost,
              average: updatesAverage ? { receive: unitCost } : "keep",
              reference,
              notes: variantNotes,
              performedById,
            });

            restockedProductIds.push(variant.id);
            assignmentResults.push({
              productId: variant.id,
              variantName: variant.variantName ?? null,
              qty: target.qty,
              unitCost: Number(unitCost),
              created: !target.existing,
            });
          }

          const applied = await applyStockMovements(tx, this.stockTenantId(), stockRows);
          const movementIds = applied.map((m) => m.id);
          // W-1504 PR2: both legs of the transfer are stock changes a person made; one row each, in this tx.
          await writeStockAdjusted(tx, {
            tenantId: this.stockTenantId(),
            planned: stockRows,
            applied,
            performedById,
          });

          return {
            reference,
            parentProductId: parent.id,
            parentRemaining: Number(parentStockAfter),
            assignments: assignmentResults,
            movementIds,
          };
        },
        // Serializable, not the Postgres default READ COMMITTED: the pool check
        // is a read-then-write invariant, and at READ COMMITTED two operators
        // splitting the same generic at once would both read the same
        // `currentStock`, both pass, and both decrement — driving the parent
        // negative. Same pattern as credit-notes/invoices/orders.
        { isolationLevel: "Serializable", timeout: 60_000 },
      ),
    );

    // Never inside the transaction — the same fire-and-forget rule as every
    // other restocking writer in this service.
    this.fireStockAlerts(restockedProductIds);
    return result;
  }

  // ─── Stock count / audit session ─────────────────────────────────────────────

  async commitStockCount(dto: CommitStockCountDto, performedById: string) {
    await assertNotDurableCountId(this.prisma.forTenant(), dto.sessionId); // B640
    const productIds = Array.from(new Set(dto.items.map((i) => i.productId)));
    const products = await this.prisma
      .forTenant()
      .product.findMany({ where: { id: { in: productIds } } });

    const productMap = new Map(products.map((p) => [p.id, p]));
    const missingProductIds = productIds.filter((id) => !productMap.has(id));
    if (missingProductIds.length > 0) {
      throw new NotFoundException({
        message: "One or more products could not be found",
        missingProductIds,
      });
    }
    assertSellableLines(products); // WS8: a counted FAMILY would drain phantom stock into its variants

    const reference = `STOCK_COUNT-${dto.sessionId}`;
    const restockedProductIds: string[] = [];

    // SA-767 L-2: every counted product is locked in one statement, THEN read inside the tx, so the
    // REPLACE delta is `counted - the locked stock` (not the stock read above, which a sale may have
    // moved). The whole tx re-runs on a 40P01 / 40001 / P2034: the id list is cleared per attempt and
    // the alerts fire once, after the commit.
    const result = await retryStockTx("inventory.commitStockCount", () =>
      this.stockTx(async (tx) => {
        restockedProductIds.length = 0;
        await this.lockProducts(tx, productIds);
        const lockedMap = await this.readLockedStockRows(tx, productIds);

        // Idempotency: a client whose response was lost (timeout / 502) may re-post
        // the SAME sessionId. Without this, every ADD delta would be applied twice
        // and lots duplicated. If this session already wrote movements, return the
        // prior result instead of re-applying. Read AFTER the lock, so a duplicate that
        // waited behind the first commit sees its movements.
        const already = await tx.stockMovement.findMany({
          where: { reference },
          select: { id: true },
        });
        if (already.length > 0) {
          return {
            sessionId: dto.sessionId,
            reference,
            applied: already.length,
            skipped: 0,
            movementIds: already.map((m) => m.id),
            alreadyCommitted: true,
          };
        }
        // Row 563: the date gate runs AFTER the idempotency read, so a lost-response replay of a count that already
        // committed returns its result even if its month was filed since. A refusal writes nothing.
        const effectiveDate = await stockWriteDate(tx, {
          tenantId: this.prisma.getTenantId(),
          productIds,
          raw: dto.effectiveDate,
        });

        const { movementIds, skipped } = await this.applyStockCountItemsInTx(tx, {
          items: dto.items,
          lockedMap,
          reference,
          effectiveDate,
          notes: dto.notes,
          performedById,
          restockedProductIds,
        });

        return {
          sessionId: dto.sessionId,
          reference,
          applied: movementIds.length,
          skipped,
          movementIds,
        };
      }),
    );

    this.fireStockAlerts(restockedProductIds);
    return result;
  }

  /**
   * The shared body of a stock-count commit: one ADJUSTMENT movement per
   * non-zero delta, the product's stock incremented, and a lot opened for a
   * positive delta. Extracted so the legacy client-session endpoint and the
   * durable-session commit (PR-C) apply IDENTICAL stock semantics — there must
   * never be two commit formulas that can drift apart.
   *
   * SA-767 L-2: the caller has LOCKED every counted product and read `lockedMap` in its own tx
   * (`lockProducts` then `readLockedStockRows`), so a REPLACE delta is `counted - the locked stock`.
   * The counter moves by that delta as an increment and each movement's `stockAfter` is the counter
   * the update RETURNED (SA-136 §1), never the value the delta was computed from.
   *
   * `restockedProductIds` is appended in place; the caller fires stock alerts
   * AFTER the transaction commits (never inside it).
   */
  private async applyStockCountItemsInTx(
    tx: Prisma.TransactionClient,
    args: {
      items: Array<{
        productId: string;
        quantity: number;
        mode: "REPLACE" | "ADD";
        /**
         * A durable-session line's snapshot of the stock when it was counted. Set ⇒ REPLACE is
         * `counted - expectedQty` (a sale that landed after the count survives); unset (the legacy
         * client-session path has no snapshot) ⇒ `counted - the locked stock`.
         */
        expectedQty?: Prisma.Decimal;
      }>;
      lockedMap: Map<
        string,
        { id: string; currentStock: Prisma.Decimal; averageCost: Prisma.Decimal | null }
      >;
      reference: string;
      effectiveDate: Date;
      notes?: string;
      performedById: string;
      restockedProductIds: string[];
      /**
       * Costs corrected earlier in THIS transaction (session commits apply
       * `unitCostOverride` first). Passed in rather than re-reading each
       * product: a large count would otherwise add one query per line inside
       * the interactive transaction, pushing a big session toward its timeout.
       */
      correctedCosts?: Map<string, Prisma.Decimal>;
      /** SA-804(3): why these lines moved stock. Absent = a count correction (the session and legacy commits). */
      reason?: { reason: AdjustmentReason; reasonNote?: string | null };
    },
  ): Promise<{
    movementIds: string[];
    skipped: number;
    /** One row per movement written (the delta is the signed pieces; stockAfter the helper's own stamp). */
    lines: Array<{
      productId: string;
      movementId: string;
      delta: Prisma.Decimal;
      stockAfter: Prisma.Decimal;
    }>;
  }> {
    const { items, lockedMap, reference, effectiveDate, notes, performedById } = args;
    let skipped = 0;
    // Running stock per product so repeated items in one count session
    // produce truthful deltas against the stock left by the previous item.
    const runningStock = new Map<string, Prisma.Decimal>();
    // SA-927 §1: the rows are collected and written once through applyStockMovements; a positive
    // delta's lot is opened after, from the same cost the row carries.
    const stockRows: StockMovementRow[] = [];
    const rowDeltas: Prisma.Decimal[] = [];
    const lotsToOpen: {
      productId: string;
      delta: Prisma.Decimal;
      avgCost: Prisma.Decimal | null;
      itemNotes: string;
    }[] = [];

    for (const item of items) {
      const product = lockedMap.get(item.productId);
      if (!product) throw new NotFoundException("Product not found");
      const stockBefore =
        item.expectedQty ?? runningStock.get(item.productId) ?? product.currentStock;
      const counted = new Prisma.Decimal(item.quantity);
      const delta = item.mode === "REPLACE" ? counted.minus(stockBefore) : counted;

      if (delta.eq(0)) {
        // W-3428: a session's line (expectedQty) is its own record
        if (item.mode === "REPLACE" && item.expectedQty == null) {
          // eslint-disable-next-line no-await-in-loop -- one tx client, sequential by design
          await writeStockCounted(tx, {
            tenantId: this.stockTenantId(),
            productId: item.productId,
            stock: counted,
            reason: args.reason?.reason ?? AdjustmentReason.COUNT_CORRECTION,
            reasonNote: args.reason?.reasonNote,
            performedById,
          });
        }
        skipped += 1;
        continue;
      }

      const itemNotes = notes
        ? `${notes} (mode=${item.mode} counted=${counted.toString()})`
        : `mode=${item.mode} counted=${counted.toString()}`;

      // A cost corrected earlier in this transaction must be what the movement
      // and any new lot are valued at — otherwise the correction is stamped
      // stale on the very rows it was meant to fix.
      const avgCost = args.correctedCosts?.get(item.productId) ?? product.averageCost ?? null;

      runningStock.set(
        item.productId,
        (runningStock.get(item.productId) ?? product.currentStock).add(delta),
      );

      // SA-929 §5: a REPLACE against the live counter is the helper's absolute `target` form (it takes
      // q = counted - the locked counter under its own lock); a durable line with an expectedQty
      // snapshot and an ADD stay deltas, as master books them. "keep" stamps the locked average, which
      // already holds a cost corrected earlier in this tx (setCostBasisInTx writes it through the helper).
      const replaceLive = item.mode === "REPLACE" && item.expectedQty == null;
      stockRows.push({
        productId: item.productId,
        type: MovementType.ADJUSTMENT,
        ...(replaceLive ? { target: counted } : { quantity: delta }),
        average: "keep",
        reference,
        notes: itemNotes,
        reason: args.reason?.reason ?? AdjustmentReason.COUNT_CORRECTION,
        reasonNote: args.reason?.reasonNote ?? null,
        performedById,
        // B562: the count's effective date is the accounting date; createdAt stays write-once.
        effectiveAt: effectiveDate,
      });
      rowDeltas.push(delta);
      if (delta.gt(0)) lotsToOpen.push({ productId: item.productId, delta, avgCost, itemNotes });
    }

    const applied = await applyStockMovements(tx, this.stockTenantId(), stockRows);
    const movementIds = applied.map((m) => m.id);
    // A zero delta was skipped above, so the helper keeps every row and `applied` follows `stockRows`.
    const lines = applied.map((m, i) => ({
      productId: m.productId,
      movementId: m.id,
      delta: rowDeltas[i],
      stockAfter: m.stockAfter as Prisma.Decimal,
    }));

    for (const lot of lotsToOpen) {
      await tx.stockLot.create({
        data: {
          productId: lot.productId,
          purchaseDate: effectiveDate,
          qty: lot.delta,
          remainingQty: lot.delta,
          unitCost: lot.avgCost ?? new Prisma.Decimal(0),
          reference,
          notes: lot.itemNotes,
        },
      });
      args.restockedProductIds.push(lot.productId);
    }

    // W-1504 PR2: one `stock.adjusted` row per applied movement, in this tx (a zero delta never reached here).
    await writeStockAdjusted(tx, {
      tenantId: this.stockTenantId(),
      planned: stockRows.map((r, i) => ({ ...r, quantity: rowDeltas[i] })),
      applied,
      performedById,
    });

    return { movementIds, skipped, lines };
  }

  /**
   * Internal — the single sale-costing path, called from the orders service
   * inside an existing transaction. Writes the SALE movement WITH its unit
   * cost (COGS), stamps snapshots and decrements stock. Lots are not
   * consumed on a sale (SA-804 (1): FIFO/LIFO are retired and costed as AVCO).
   * Stock can go negative; never throws for insufficient stock.
   */
  async recordSale(
    productId: string,
    quantity: Prisma.Decimal,
    reference: string | null,
    performedById: string | null,
    tx: Prisma.TransactionClient,
  ): Promise<{ unitCost: Prisma.Decimal; stockAfter: Prisma.Decimal }> {
    // SA-767 L-2: a no-op when the caller already holds the row (the live order paths lock first); it keeps
    // this writer safe if it is ever called on its own.
    // SA-927 §1: the sale row (cost resolved by sale-movement.ts, shared with the order stock paths, so a
    // sale is costed one way everywhere) is built INSIDE the helper's plan function, i.e. under the
    // product lock; the helper moves the counter and stamps stockAfter. A foreign product id is a
    // 404 from the helper with nothing written.
    let unitCost = new Prisma.Decimal(0);
    let stockAfter = new Prisma.Decimal(0);
    const applied = await applyStockMovements(
      tx,
      this.stockTenantId(),
      async (locked) => {
        stockAfter = (locked.get(productId) as LockedStock).currentStock;
        const row = await saleMovementRow(tx, {
          productId,
          quantity: quantity.neg(),
          reference,
          performedById,
        });
        if (!row) {
          unitCost = (await resolveSaleCost(tx, productId, quantity)).unitCost;
          return [];
        }
        unitCost = row.unitCost as Prisma.Decimal;
        return [row];
      },
      { productIds: [productId] },
    );
    if (applied[0]?.stockAfter != null) stockAfter = applied[0].stockAfter;

    return { unitCost, stockAfter };
  }

  // ─── Suppliers ───────────────────────────────────────────────────────────────

  async listSuppliers() {
    return this.prisma.forTenant().supplier.findMany({ orderBy: { name: "asc" } });
  }

  async createSupplier(dto: CreateSupplierDto) {
    return this.prisma.forTenant().supplier.create({ data: dto });
  }

  async updateSupplier(id: string, dto: UpdateSupplierDto) {
    const supplier = await this.prisma.forTenant().supplier.findUnique({ where: { id } });
    if (!supplier) throw new NotFoundException("Supplier not found");
    return this.prisma.forTenant().supplier.update({ where: { id }, data: dto });
  }

  // ── Purchase Orders ──
  private async nextPoNumber(
    client: Pick<
      Prisma.TransactionClient,
      "purchaseOrder" | "tenantConfig"
    > = this.prisma.forTenant() as never,
  ): Promise<string> {
    const year = await numberYear(client, this.prisma.getTenantId());
    const prefix = `PO-${year}-`;
    const last = await client.purchaseOrder.findFirst({
      where: { poNumber: { startsWith: prefix } },
      orderBy: { poNumber: "desc" },
    });
    const seq = last ? parseInt(last.poNumber.split("-")[2], 10) + 1 : 1;
    return `${prefix}${String(seq).padStart(4, "0")}`;
  }

  /**
   * Create a DRAFT purchase order inside a caller's tenant transaction — the
   * "raise a PO from a scanned bill" path (units/PO step 7). Two documents, ruled:
   * the PO is what moves stock (send → receive, unchanged); the bill linked to it
   * is money only. Lines arrive in the PO's denomination — PIECES and a per-PIECE
   * cost — with the supplier's own SKU / pack size carried through for display.
   * Running in the caller's transaction means the bill and its PO are created, or
   * not created, together.
   */
  async createDraftPurchaseOrderInTx(
    tx: Prisma.TransactionClient,
    input: {
      supplierId: string;
      notes?: string | null;
      lines: {
        productId: string;
        qtyOrdered: Prisma.Decimal;
        unitCost: Prisma.Decimal;
        /**
         * INTERNAL CALLERS ONLY, never a DTO field (a client must never name a stored total).
         * The bill line's EXACT total (invoice denomination): a bill entered per case must not be re-derived as
         * pieces x the 4 dp per-piece cost (the same drift as a case-entered PO). Falls back to the product.
         */
        totalCost?: number;
        sku?: string | null;
        packSize?: number | null;
        /** SA-1207 S2b: the bill line's own unit and family, carried to the PO twin. */
        unitLabel?: string | null;
        familyProductId?: string | null;
        familyGroupId?: string | null;
      }[];
    },
  ) {
    if (input.lines.length === 0) throw new BadRequestException("At least one item is required");

    // The same checks createPurchaseOrder makes — this path is reachable from a bill
    // whose lines are deliberately loose (a bill legitimately carries negative
    // discount/deposit lines), and a PO line must be a real, positive purchase.
    const supplier = await tx.supplier.findUnique({ where: { id: input.supplierId } });
    if (!supplier) throw new NotFoundException("Supplier not found");
    for (const l of input.lines) {
      if (!(Number(l.qtyOrdered) > 0) || Number(l.unitCost) < 0) {
        throw new BadRequestException(
          "A purchase order can't carry a zero or negative quantity or a negative price — " +
            "take discount and deposit lines off the bill before raising a purchase order from it.",
        );
      }
    }
    const products = await tx.product.findMany({
      where: { id: { in: [...new Set(input.lines.map((l) => l.productId))] } },
      select: { id: true, name: true, kind: true },
    });
    assertSellableLines(products); // WS8
    const known = new Set(products.map((p) => p.id));
    for (const l of input.lines) {
      if (!known.has(l.productId)) throw new NotFoundException(`Product ${l.productId} not found`);
    }

    // B571: explicit tenantId on the nested lines — the tenant proxy only stamps the top-level create.
    const tenantId = this.prisma.getTenantId();
    const items = input.lines.map((l) => ({
      tenantId,
      productId: l.productId,
      qtyOrdered: l.qtyOrdered,
      qtyReceived: 0,
      unitCost: l.unitCost,
      totalCost:
        l.totalCost !== undefined
          ? roundMoney(l.totalCost)
          : roundMoney(Number(l.qtyOrdered) * Number(l.unitCost)),
      sku: l.sku ?? null,
      packSize: l.packSize ?? null,
      unitLabel: l.unitLabel ?? null,
      familyProductId: l.familyProductId ?? null,
      familyGroupId: l.familyGroupId ?? null,
    }));
    return tx.purchaseOrder.create({
      data: {
        poNumber: await this.nextPoNumber(tx),
        supplierId: input.supplierId,
        status: "DRAFT",
        notes: input.notes ?? null,
        totalAmount: roundMoney(items.reduce((sum, i) => sum + i.totalCost, 0)),
        items: { create: items },
      },
      select: { id: true, poNumber: true, status: true },
    });
  }

  async createPurchaseOrder(dto: any, userId: string, idempotencyKey?: string) {
    if (!dto.supplierId) throw new BadRequestException("supplierId is required");
    if (!dto.items || dto.items.length === 0)
      throw new BadRequestException("At least one item is required");
    const supplier = await this.prisma
      .forTenant()
      .supplier.findUnique({ where: { id: dto.supplierId } });
    if (!supplier) throw new NotFoundException("Supplier not found");
    const products = await this.prisma.forTenant().product.findMany({
      where: { id: { in: dto.items.map((i: any) => i.productId) } },
    });
    const productMap = new Map(products.map((p) => [p.id, p]));
    assertSellableLines(products); // WS8
    let totalAmount = 0;
    const itemsData = dto.items.map((item: any) => {
      const prod = productMap.get(item.productId);
      if (!prod) throw new NotFoundException(`Product ${item.productId} not found`);
      // Server-side line money through the one pricing builder: a line entered per case (caseCost) totals
      // roundMoney(caseCost x cases) from the ENTERED figures; a per-piece line totals roundMoney(qty x unitCost).
      const line = poLineFromInput(item, null);
      if (!(line.qtyOrdered > 0)) throw new BadRequestException("Item quantity must be positive");
      totalAmount = roundMoney(totalAmount + line.totalCost);
      return {
        productId: item.productId,
        qtyOrdered: line.qtyOrdered,
        qtyReceived: 0,
        unitCost: line.unitCost,
        totalCost: line.totalCost,
        // packSize is the denomination: stored only when the cost was entered per case
        ...(line.packSize !== null ? { packSize: line.packSize } : {}),
      };
    });
    // SA-1222: one transaction (number + PO + lines) with a P2002 retry, an Idempotency-Key replay and the builder-draft consume.
    const include = {
      supplier: { select: { id: true, name: true } },
      items: {
        include: { product: { select: { id: true, name: true, unit: true, unitsPerBox: true } } },
      },
    };
    const tenantId = this.prisma.getTenantId();
    return createPurchaseOrderGuarded({
      prisma: this.prisma,
      idempotency: this.idempotency,
      tenantId,
      userId,
      key: idempotencyKey,
      draftId: dto.draftId,
      body: {
        supplierId: dto.supplierId,
        expectedDate: dto.expectedDate,
        notes: dto.notes,
        items: dto.items,
      },
      write: async (tx) =>
        tx.purchaseOrder.create({
          data: {
            poNumber: await this.nextPoNumber(tx),
            supplierId: dto.supplierId,
            status: "DRAFT",
            expectedDate: dto.expectedDate ? new Date(dto.expectedDate) : null,
            notes: dto.notes,
            totalAmount,
            // B571: explicit tenantId on the nested lines - the tenant proxy only stamps the
            // top-level create, and a tenant-less PurchaseOrderItem is invisible to the
            // tenant-scoped item update receivePurchaseOrder performs.
            items: {
              create: itemsData.map((i: Record<string, unknown>) => ({ ...i, tenantId })),
            },
          },
          include,
        }),
      load: async (id) => {
        const po = await this.prisma
          .forTenant()
          .purchaseOrder.findUnique({ where: { id }, include });
        if (!po) throw new NotFoundException("Purchase order not found");
        return po;
      },
    });
  }

  async listPurchaseOrders(query: ListPurchaseOrdersDto) {
    const { supplierId, status, page = 1, limit = 20 } = query;
    const skip = (page - 1) * limit;
    const where: any = {};
    if (supplierId) where.supplierId = supplierId;
    if (status) where.status = status;
    const [data, total] = await Promise.all([
      this.prisma.forTenant().purchaseOrder.findMany({
        where,
        // W-1477 S3b: the row's Send to supplier fills its address from the supplier's email.
        include: { supplier: { select: { id: true, name: true, email: true } }, items: true },
        skip,
        take: limit,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      }),
      this.prisma.forTenant().purchaseOrder.count({ where }),
    ]);
    return { data, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  async getPurchaseOrder(id: string) {
    const tenantId = this.prisma.getTenantId();
    const po = await this.prisma.forTenant().purchaseOrder.findUnique({
      where: { id },
      include: {
        supplier: true,
        items: {
          include: {
            product: {
              select: {
                id: true,
                name: true,
                unit: true,
                unitsPerBox: true,
                units: { select: { factorToBase: true } }, // read for unitUnknown below, never sent
                currentStock: true,
                parentProductId: true,
                variantName: true,
                nameIsWhole: true,
                // tenantId is selected only for tenantSafeParentView's comparison, then removed.
                parent: { select: { tenantId: true, name: true } },
              },
            },
          },
        },
        vendorBills: {
          where: tenantId ? { tenantId } : {},
          select: { id: true, billNumber: true, status: true },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        },
        // W-1482 E0 / W-1483 B1: the live charges, expected (ESTIMATE) and actual (bill-backed). A nested include is
        // not tenant-filtered by forTenant, so the tenant is explicit; voided and reversed rows are not live.
        // getTenantId() is null only with no tenant context (SUPER_ADMIN), where forTenant() is unscoped too.
        charges: {
          include: { vendorBill: { select: { billNumber: true } } },
          where: {
            ...(tenantId ? { tenantId } : {}),
            voidedAt: null,
            // Neither half of a reversal pair is live: not the reversed row, not the reversing row.
            reversedBy: null,
            reversesChargeId: null,
          },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        },
      },
    });
    if (!po) throw new NotFoundException("Purchase order not found");

    // The PO's receipts history. There is no movement -> PO foreign key, only `reference = poNumber`
    // (operator-editable on manual purchases), so the join is narrowed to what can only be this PO's:
    // tenant-scoped (forTenant), the PO's own products, nothing written before the PO existed, and
    // for receipts the PO's own supplier. A reversal is a re-apply's compensating row ("PO edit
    // reversal — reverses <movementId>": a negative PURCHASE since SA-808 §5, an ADJUSTMENT before),
    // flagged and pointed at the receipt it undoes (`poReversalOf`: the one pairing rule).
    const names = new Map(po.items.map((i) => [i.productId, i.product?.name ?? null]));
    const movements = await this.prisma.forTenant().stockMovement.findMany({
      where: {
        reference: po.poNumber,
        type: { in: [MovementType.PURCHASE, MovementType.ADJUSTMENT] },
        productId: { in: [...names.keys()] },
        createdAt: { gte: po.createdAt },
      },
      orderBy: [{ effectiveAt: "desc" }, { createdAt: "desc" }, { id: "desc" }],
      // W-1477 S2a: who received it (the user the receive stamped on each movement).
      include: { performedBy: { select: { id: true, username: true } } },
    });
    const receivedBy = (m: (typeof movements)[number]) =>
      m.performedBy ? { id: m.performedBy.id, username: m.performedBy.username } : null;
    // A receipt is this PO's when it carries the PO's supplier. A supplier-only edit of a received
    // PO changes the header but leaves the receipts on the OLD supplier, so for a product whose net
    // posted quantity (own-supplier receipts + corrections) does not match what the line says was
    // received, widen to any supplier for that product rather than show "nothing received" while
    // stock was posted.
    // W-1482 B: stock only ever held accepted (arriving minus damaged), so that is what the posted rows must match.
    const damagedOf = await damagedByItem(
      this.prisma.forTenant(),
      po.items.map((i) => i.id),
    );
    const qtyReceivedByProduct = new Map<string, number>();
    for (const i of po.items) {
      qtyReceivedByProduct.set(
        i.productId,
        (qtyReceivedByProduct.get(i.productId) ?? 0) +
          acceptedQty(i.qtyReceived, damagedOf.get(i.id)).toNumber(),
      );
    }
    // A reversing row is PURCHASE-typed too now (negative): it is never a receipt.
    const purchases = movements.filter(
      (m) => m.type === MovementType.PURCHASE && poReversalOf(m) == null,
    );
    // Receipts a re-apply has already compensated no longer count towards what is on hand.
    const reversedIds = new Set(
      movements.map((m) => poReversalOf(m)).filter((x): x is string => x != null),
    );
    const ownSupplier = purchases.filter(
      (m) => m.supplierId === po.supplierId && !reversedIds.has(m.id),
    );
    const widened = new Set<string>();
    for (const [productId, want] of qtyReceivedByProduct) {
      const net = ownSupplier
        .filter((m) => m.productId === productId)
        .reduce((t, m) => t + Number(m.quantity), 0);
      if (want > 0 && Math.abs(net - want) > 0.0005) widened.add(productId);
    }
    const receiptRows = purchases.filter(
      (m) => m.supplierId === po.supplierId || widened.has(m.productId),
    );
    const receiptIds = new Set(receiptRows.map((m) => m.id));
    const receipts: PurchaseOrderReceipt[] = [];
    for (const m of movements) {
      if (m.type === MovementType.PURCHASE && receiptIds.has(m.id)) {
        receipts.push({
          id: m.id,
          kind: "RECEIPT",
          productId: m.productId,
          productName: names.get(m.productId) ?? null,
          quantity: Number(m.quantity),
          unitCost: m.unitCost == null ? null : Number(m.unitCost),
          at: m.createdAt.toISOString(),
          receivedBy: receivedBy(m),
        });
      } else if (poReversalOf(m) != null) {
        // Free text is not trusted on its own (B608): a correction shows only when it points at one
        // of this PO's own receipts.
        const reversesId = poReversalOf(m) as string;
        if (!receiptIds.has(reversesId)) continue;
        receipts.push({
          id: m.id,
          kind: "REVERSAL",
          productId: m.productId,
          productName: names.get(m.productId) ?? null,
          quantity: Number(m.quantity),
          unitCost: m.unitCost == null ? null : Number(m.unitCost),
          at: m.createdAt.toISOString(),
          receivedBy: receivedBy(m),
          reversesId,
        });
      }
    }
    // A parent row from another tenant is never followed on a read (B1211's read-side twin).
    const items = po.items.map((i) => {
      if (!i.product) return i;
      const { units: _units, ...product } = i.product;
      return {
        ...i,
        // W-3632: this line can take what was ordered, not more (the receive page says why)
        unitUnknown: classifyBillLinePack(i.packSize, i.product, i.unitLabel) === "unknown",
        product: { ...product, parent: tenantSafeParentView(product.parent, tenantId) },
      };
    });
    const vendorBills = po.vendorBills ?? [];
    return {
      ...po,
      items,
      receipts,
      vendorBills,
      // W-3633: the one bill older clients read: the oldest live one.
      vendorBill: vendorBills.find((b) => b.status !== "VOID") ?? vendorBills[0] ?? null,
      charges: (po.charges ?? []).map(toChargeRow),
    };
  }

  async sendPurchaseOrder(id: string) {
    // W-1477 S3a: the status is read under the PO row lock (FIX 7209030264, slice 3), so a send racing a receive,
    // an edit or another send decides on the row as it is now. The supplier email calls this only after a delivered
    // send, so the lock is never held across the email. R-545: a lock wait that times out re-runs the flip (as the other
    // PO writers do), and exhausted retries are the coded 503, not a raw 500. W-1477 S2b (R-513 MEDIUM-1): the same lock
    // is the one cancel takes, so a cancel that commits first is refused here, and the send stamps when it happened.
    return retryStockTx("inventory.sendPurchaseOrder", () =>
      this.stockTx(async (tx) => {
        await this.lockPurchaseOrder(tx, id);
        const po = await tx.purchaseOrder.findUnique({
          where: { id },
          select: { status: true, sentAt: true },
        });
        if (!po) throw new NotFoundException("PO not found");
        // W-3632: a draft received while its email was on the way: stamped as sent, the received status stays.
        const receivedUnsent =
          !po.sentAt &&
          (po.status === PurchaseOrderStatus.PARTIAL || po.status === PurchaseOrderStatus.RECEIVED);
        if (po.status !== PurchaseOrderStatus.DRAFT && !receivedUnsent)
          throw new BadRequestException("Only DRAFT purchase orders can be sent");
        return tx.purchaseOrder.update({
          where: { id },
          data: {
            status: receivedUnsent ? po.status : PurchaseOrderStatus.SENT,
            sentAt: new Date(),
          },
        });
      }),
    );
  }

  async receivePurchaseOrder(id: string, dto: any, userId: string, idempotencyKey?: string) {
    const restockedProductIds: string[] = [];
    // W-1482: the key is durable (checked under the PO lock). A call that sent none (an installed mobile client) gets a
    // server-minted `srv:` key and is logged as a legacy call; it protects nothing across retries.
    const key = idempotencyKey ?? mintServerKey();
    if (!idempotencyKey)
      this.logger.log(`receivePurchaseOrder ${id}: legacy call, no Idempotency-Key`);
    const hash = receiveRequestHash(id, dto);
    const reloadPo = (tx: any) =>
      tx.purchaseOrder.findUnique({
        where: { id },
        include: {
          supplier: { select: { id: true, name: true } },
          items: {
            include: {
              product: { select: { id: true, name: true, unit: true, unitsPerBox: true } },
            },
          },
        },
      });

    // SA-767 L-1: the whole tx re-runs on a 40P01 / 40001 / P2034 (the lock order removes the
    // deadlock, this is the backstop). The body is idempotent (a rolled-back attempt wrote nothing)
    // and has no effect outside the tx; the id list is cleared per attempt, alerts fire after commit.
    const runBody = async (tx: any) => {
      restockedProductIds.length = 0;
      // Serialize against a concurrent receive / edit-and-re-apply of the SAME
      // PO: without the row lock both read the same qtyReceived and post twice.
      await this.lockPurchaseOrder(tx, id);
      const po = await tx.purchaseOrder.findUnique({ where: { id }, include: { items: true } });
      if (!po) throw new NotFoundException("PO not found");
      // W-1482: the key is read after the PO lock, so a twin request sees the committed receipt. The same key, PO and body
      // replays (nothing is written again); any other use of the key is a 409.
      const keyed = await resolveReceiptKey(tx, {
        tenantId: this.stockTenantId(),
        poId: id,
        key,
        hash,
      });
      if (keyed.replay) return reloadPo(tx);
      if (po.status === "CLOSED")
        throw new BadRequestException("Cannot receive against a closed PO");
      if (po.status === PurchaseOrderStatus.CANCELLED)
        throw new BadRequestException(
          "This purchase order was cancelled; nothing can be received against it.",
        );
      // W-3632: more than ordered is booked, line by line, when the line says what the page showed as received
      // (`receivedBefore`) and that still holds. A draft is received like a sent order.
      if (po.status === "RECEIVED" && !dto.items?.some((i: any) => i.receivedBefore != null))
        throw new BadRequestException("PO is already fully received");
      // B1520 (SA-1324 A): every entry names exactly one line and no line twice, checked before any write.
      // `tx` and `dto` are untyped here, so the line and entry keep the `any` the loop always had.
      const resolution = resolveReceiveLines<any, any>(po.items, dto.items);
      if (!resolution.ok) throw await this.receiveResolveError(tx, po.poNumber, resolution.fault);
      await this.lockProducts(
        tx,
        po.items.map((i) => i.productId),
      );

      // W-1482: pass 1 checks every line and plans what arrives (no write); then the receipt is written; pass 2 books it,
      // so each movement can carry its receipt line.
      const planned: Array<{ item: any; prod: any; actualQty: number; damaged: number }> = [];
      for (const { entry: recv, line: item } of resolution.resolved) {
        const prod = await tx.product.findUnique({
          where: { id: item.productId },
          include: { units: { select: { factorToBase: true } } },
        });
        const livePack = Number(prod?.unitsPerBox ?? 0);

        // Boxed payloads convert to pieces up front; a bare receivedQty/
        // qtyReceived KEEPS meaning pieces (existing callers must be
        // untouched) — mirrors recordPurchase's contract above: everything
        // below this line is PIECES, and item.unitCost is per PIECE.
        // ONE boxes+pieces -> pieces conversion for both the arriving and the damaged side (W-1482 B).
        const piecesOf = (boxes?: number, pieces?: number) =>
          normalizeBoxesPieces({
            boxes,
            pieces,
            // #2734: the line's stored pack wins; the live product pack is only the fallback.
            unitsPerBox: linePack(item, livePack),
          }).qty;
        const explicitBoxed = recv.boxes != null || recv.pieces != null;
        const receivedQty = explicitBoxed
          ? piecesOf(recv.boxes, recv.pieces)
          : (recv.receivedQty ?? recv.qtyReceived ?? 0);

        // Never silently clamp a receipt above the order down to what remains: a PO raised
        // in BOXES (mobile, or anything created before the box→piece cutover)
        // has a box-denominated qtyOrdered, so clamping a piece-denominated
        // receipt against it under-receives by unitsPerBox, writes a per-box
        // unitCost as if per piece, and flips the PO to RECEIVED — after which
        // the missing pieces can never be received. Fail loudly instead, also for an entry
        // that may go above the order, when nobody said whether the line counts boxes or pieces (W-3632).
        // Compare in Decimal — qtyOrdered/qtyReceived are Decimal(10,3) and
        // decimal-unit lines are real (both qty inputs step by 0.001), so a
        // float subtraction (1.2 − 0.4 = 0.7999999999999999) would reject the
        // exact remaining quantity now that this guard throws instead of clamping.
        const outstanding = item.qtyOrdered.minus(item.qtyReceived);
        const actualQty = receivedQty;
        // Damage on a line that brought nothing is a mistake, never silently dropped (R-2002).
        const damagedBoxed = recv.damagedBoxes != null || recv.damagedPieces != null;
        const damaged = damagedBoxed
          ? piecesOf(recv.damagedBoxes, recv.damagedPieces)
          : (recv.damagedQty ?? 0);
        if (damaged > actualQty) {
          throw new BadRequestException(
            `Damaged ${damaged} is more than the ${actualQty} arriving of "${prod?.name ?? item.productId}".`,
          );
        }
        if (actualQty <= 0) continue;
        // W-1318: a legacy FAMILY line must not post stock; a qty-0 line (clients send every line) is skipped above.
        if (prod) assertSellableLines([prod]);
        // SA-1227 MEDIUM-2: a lot line is received in whole packs (pieces here, packs in the check).
        assertWholeLotReceive(
          {
            description: prod?.name ?? item.productId,
            packSize: item.packSize,
            unitLabel: item.unitLabel,
          },
          new Prisma.Decimal(String(actualQty)).div(billLineUnit(item).factor),
        );
        const receivedInAll = item.qtyReceived.plus(actualQty);
        if (
          outstanding.lt(actualQty) &&
          (recv.receivedBefore == null ||
            !item.qtyReceived.eq(recv.receivedBefore) ||
            receivedInAll.gt(MAX_RECEIVED_QTY) ||
            classifyBillLinePack(item.packSize, prod, item.unitLabel) === "unknown")
        ) {
          throw new BadRequestException(
            `Cannot receive ${actualQty} of "${prod?.name ?? item.productId}" — only ${outstanding} ` +
              `outstanding on ${po.poNumber} (ordered ${Number(item.qtyOrdered)}, already received ` +
              `${Number(item.qtyReceived)}). If the PO was raised in boxes, close it and record the ` +
              `receipt against a new one — quantities are stored in pieces.`,
          );
        }
        planned.push({ item, prod, actualQty, damaged });
      }

      const receipt =
        planned.length > 0
          ? await writeReceipt(tx, {
              tenantId: this.stockTenantId(),
              poId: id,
              userId,
              key,
              hash,
              notes: dto.notes,
              vendorReference: dto.vendorReference,
              lines: planned.map((l) => ({
                purchaseOrderItemId: l.item.id,
                qtyArriving: l.actualQty,
                qtyDamaged: l.damaged,
              })),
            })
          : null;

      for (const { item, prod, actualQty, damaged } of planned) {
        restockedProductIds.push(item.productId);
        // B1520: an increment, never a value derived from the read taken before the loop.
        await tx.purchaseOrderItem.update({
          where: { id: item.id },
          data: { qtyReceived: { increment: new Prisma.Decimal(String(actualQty)) } },
        });

        const receiptLineId = receipt?.lineIdByItem.get(item.id);
        // Stock and the lot take accepted only (arriving - damaged); an all-damaged line posts nothing.
        const accepted = acceptedQty(actualQty, damaged).toNumber();
        if (accepted <= 0) continue;
        await this.postPoReceipt(
          tx,
          po,
          item,
          prod,
          accepted,
          userId,
          undefined,
          undefined,
          undefined,
          undefined,
          receiptLineId,
        );
      }

      const updatedPo = await tx.purchaseOrder.findUnique({
        where: { id },
        include: { items: true },
      });
      const newStatus = statusFromReceived(updatedPo!.items) ?? po.status;
      return tx.purchaseOrder.update({
        where: { id },
        data: { status: newStatus },
        include: {
          supplier: { select: { id: true, name: true } },
          items: {
            include: {
              product: { select: { id: true, name: true, unit: true, unitsPerBox: true } },
            },
          },
        },
      });
    };
    const result = await retryStockTx("inventory.receivePurchaseOrder", () =>
      this.stockTx(runBody),
    );

    this.fireStockAlerts(restockedProductIds);
    return result;
  }

  /** B1520: the operator-language 400 for a receive entry that does not name exactly one line. */
  private async receiveResolveError(
    tx: Prisma.TransactionClient,
    poNumber: string,
    fault: ReceiveResolveFault,
  ): Promise<BadRequestException> {
    if (fault.kind === "NOT_ON_PO") {
      // B1237: an item that is not on the PO is refused by name, never skipped with a 200.
      return new BadRequestException(`Item ${fault.ref} is not on purchase order ${poNumber}.`);
    }
    const prod = await tx.product.findUnique({
      where: { id: fault.productId },
      select: { name: true },
    });
    const name = `"${prod?.name ?? fault.productId}"`;
    if (fault.kind === "REPEATED") {
      return new BadRequestException({
        code: API_ERROR_CODES.DUPLICATE_LINE_ID,
        message: `${name} is in this receipt more than once for purchase order ${poNumber}. Send each line once, with its full quantity.`,
      });
    }
    if (fault.kind === "AMBIGUOUS") {
      return new BadRequestException(
        `${name} is on purchase order ${poNumber} on more than one line. Name the line you are receiving.`,
      );
    }
    return new BadRequestException(
      `The line you named on purchase order ${poNumber} is not ${name}. Check that the line and the product match.`,
    );
  }

  /**
   * Post ONE receipt line of a purchase order: the PURCHASE movement, the
   * StockLot and the product's stock/average. The single writer shared by
   * {@link receivePurchaseOrder} and the re-apply leg of
   * {@link updatePurchaseOrder}, so a re-applied PO is valued exactly like a
   * fresh receive of the same lines. `qty` is PIECES.
   *
   * `currentStock` is written as an `increment`, never as a value derived from
   * the earlier read: a concurrent order's stock decrement between that read and
   * this write would otherwise be silently overwritten.
   */
  /**
   * Row-lock a purchase order for the rest of the transaction. Scoped to the
   * caller's tenant so a foreign id can't hold a lock before the tenant-scoped
   * read 404s, and taken BEFORE that read so a concurrent receive/edit can't
   * interleave on stale quantities.
   */
  private async lockPurchaseOrder(tx: Prisma.TransactionClient, id: string) {
    // SA-767 R6: the PO row lock comes BEFORE the Product rows, so its wait is bounded here (lock_timeout), first.
    await setStockLockTimeout(tx);
    const tenantId = this.prisma.getTenantId();
    await tx.$executeRaw`SELECT id FROM "PurchaseOrder" WHERE id = ${id} AND "tenantId" = ${tenantId} FOR UPDATE`;
  }

  /**
   * Row-lock the products a PO write is about to read-modify-write (stock +
   * average cost), in sorted id order so two transactions can't deadlock.
   * currentStock is written as an increment, but the average is derived from
   * the read - the lock is what keeps that read consistent with the write.
   */
  /** The caller's tenant for `applyStockMovements` (never read from a product row); a tenantless call is a bug. */
  private stockTenantId(): string {
    const id = this.prisma.getTenantId();
    if (!id) throw new Error("InventoryService: stock writes need a tenant context");
    return id;
  }

  /** A stock-writer transaction with the 15 s budget (`STOCK_TX_OPTIONS`): the 5 s lock timeout fires before P2028. */
  private stockTx<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return this.prisma.tenantTransaction(fn, STOCK_TX_OPTIONS);
  }

  async lockProducts(tx: Prisma.TransactionClient, productIds: Iterable<string>) {
    // SA-767 L-1: a thin delegate of the one stock lock (house order: family -> recipe product -> rest).
    await lockProductsForStock(tx, this.prisma.getTenantId(), productIds);
  }

  /**
   * SA-767 L-2: the stock / cost values a writer decides from, read INSIDE its tx and AFTER
   * {@link lockProducts} - the locked rows, one query for all ids. Calling it before the lock reads
   * a value another writer can still change (the structural pin refuses that order).
   */
  private async readLockedStockRows(tx: Prisma.TransactionClient, productIds: Iterable<string>) {
    const rows = await tx.product.findMany({
      where: { id: { in: [...new Set(productIds)] } },
      // `kind` and `name`: a batch re-checks the product is still countable UNDER the lock (SA-767 n2).
      select: {
        id: true,
        name: true,
        kind: true,
        currentStock: true,
        averageCost: true,
        costingMethod: true,
        // W-1504 R9 (PR-5c): the before of a STANDARD product's Set cost, read under the lock.
        standardCost: true,
      },
    });
    return new Map(rows.map((r) => [r.id, r]));
  }

  private async postPoReceipt(
    tx: Prisma.TransactionClient,
    po: { poNumber: string; supplierId: string },
    item: { productId: string; unitCost: Prisma.Decimal | number | string },
    _prod: {
      currentStock: Prisma.Decimal;
      averageCost: Prisma.Decimal | null;
      costingMethod: CostingMethod;
    } | null,
    qty: number | Prisma.Decimal,
    userId: string,
    /**
     * The purchase date of the LOT — a re-apply passes the original lot's date so
     * the re-created lot keeps its place in FIFO/LIFO order. The movement itself is
     * dated by `effectiveAt` (below), now when none is given. Defaults to now (a fresh receive).
     */
    lotPurchaseDate?: Date,
    /**
     * Explicit timestamp for the movement. A re-apply passes strictly increasing ones
     * (compensation, then re-post) because the cost replay orders by effectiveAt, then
     * createdAt, then a RANDOM id — two rows of one transaction share `now()`, so without
     * this their replay order (and the average it yields) would be a coin flip. B562: it
     * stamps BOTH columns unless `effectiveAt` says otherwise.
     */
    movementAt?: Date,
    /**
     * SA-808 §5 (PO edit sibling): the accounting date of a re-apply's re-post — the original
     * receipt's date, or `movementAt` (now) when that period is filed — so the re-post lands in the
     * month its reversal sits in. Only meaningful with `movementAt`; `createdAt` stays `movementAt`.
     */
    effectiveAt?: Date,
    /**
     * The StockLot to create: omitted ⇒ one lot of `qty` (a fresh receive); a Decimal ⇒ one lot of
     * that quantity (a re-apply posts a line as several per-receipt movements but keeps ONE lot per
     * line, as before); `false` ⇒ none (the line's lot was already made by an earlier slice).
     */
    lotQty?: Prisma.Decimal | false,
    /** W-1482: the receipt line this movement books (a fresh receive only; a re-apply passes none). */
    receiptLineId?: string,
  ): Promise<string | null> {
    const qtyReceived = new Prisma.Decimal(qty);
    // The PO line's cost basis is a property of the STORED row, never of the
    // receive payload: `item.unitCost` is written once at PO creation and is
    // always per PIECE (createPurchaseOrder stores it raw, and the Create-PO
    // form converts a Cost-per-Box entry to per-piece before posting — see
    // PurchaseOrderItemDto). So boxes/pieces here convert the QUANTITY only;
    // dividing the cost again would value the same goods at 1/unitsPerBox.
    const itemUnitCost = costDecimal(item.unitCost);

    // SA-927 §1: the helper reads the counter/average under the lock and stamps stockAfter and
    // avgCostAfter (AVCO blends; a STANDARD product's average is left alone - a receipt must not move
    // it, same guard as recordPurchase and the vendor-bill receive path). A product missing from the
    // tenant is a 404 (master wrote an orphan movement and no counter write when `prod` was null).
    const [posted] = await applyStockMovements(tx, this.stockTenantId(), [
      {
        productId: item.productId,
        type: MovementType.PURCHASE,
        quantity: qtyReceived,
        unitCost: itemUnitCost,
        average: { receive: itemUnitCost },
        supplierId: po.supplierId,
        reference: po.poNumber,
        performedById: userId,
        ...(receiptLineId ? { receiptLineId } : {}),
        ...(movementAt ? { createdAt: movementAt, effectiveAt: effectiveAt ?? movementAt } : {}),
      },
    ]);

    // Create StockLot for FIFO/LIFO tracking
    if (lotQty !== false) {
      const lot = lotQty ?? qtyReceived;
      await tx.stockLot.create({
        data: {
          productId: item.productId,
          purchaseDate: lotPurchaseDate ?? new Date(),
          qty: lot,
          remainingQty: lot,
          unitCost: itemUnitCost,
          reference: po.poNumber,
        },
      });
    }

    return posted?.id ?? null;
  }

  /**
   * Undo every stock effect of a purchase order's receipts — the whole-document
   * reverse the re-apply leg of {@link updatePurchaseOrder} starts from.
   *
   * The ledger is never edited: each live PURCHASE movement (`reference = poNumber`)
   * is compensated by a costed NEGATIVE PURCHASE (SA-808 §5, B846's shape: the tobacco
   * filing sums signed PURCHASE rows, so the reversal must be one or an edited PO counts
   * its receipt twice). The replay reads it as the exact inverse of a purchase, and the
   * pair is found again by {@link poReversalOf} (legacy rows are ADJUSTMENT and pair the
   * same way). The reversal is dated at the receipt's own `effectiveAt` so every period
   * nets — unless that instant is in a filed period for the product, then it is dated
   * now and the note names the filing (`documentStockDate`; 409 if now is filed too).
   * The average is reversed newest-first through {@link reverseAverageCost}.
   *
   * REFUSES, before anything is written, when:
   *  - a product is regulated (`trackedCategoryId`) — regulated purchase reports sum
   *    PURCHASE movements; edit it document-only;
   *  - any of the PO's lots is partly consumed (FIFO/LIFO) — B583: surrendering only
   *    what remains and then re-creating a full-size lot would INFLATE the lot pool
   *    by what was already sold; the consumed part can't be un-sold, so the caller
   *    gets a 409 and the document-only edit;
   *  - the live movements don't add up to the lines' `qtyReceived` per product — a
   *    legacy or hand-edited PO whose stock effect cannot be reconstructed must not
   *    be re-applied on top of an unknown baseline.
   *
   * Accepted approximation (plan risk 1): if sales happened since the receipt the
   * restated average is approximate and stock may pass through a lower value inside
   * the transaction — exactly what a bill's revertToDraft does today.
   *
   * LEGACY LOTS (POs re-applied under #966, before B583) are NOT special-cased. That
   * release surrendered a partly-consumed lot by zeroing it and writing "(PO edited; N
   * already consumed)" into its free-text `notes`; a later version parsed that text to
   * credit N back. It was removed (B608): `receiveStock` writes BOTH `reference` and
   * `notes` from operator input onto a StockLot, and this method finds lots by
   * `reference`, so anyone able to receive stock could mint a lot naming a real PO with
   * that text and have N credited as free stock once it drained. A PO from that window
   * now refuses re-apply like any other partly-consumed lot (409 PO_LOT_PARTIALLY_CONSUMED)
   * and stays document-only editable; there is no migration.
   *
   * Returns the original purchase date of each product's lot, so the re-posted lot
   * keeps its place in FIFO/LIFO order; the date the re-post's MOVEMENT books at (the
   * earliest reversed receipt's date, moved forward when filed — same rule as the
   * reversal, so the pair lands in one month); and the earliest instant written per
   * product, for the caller's replay.
   */
  private async reversePoReceipts(
    tx: Prisma.TransactionClient,
    po: {
      poNumber: string;
      items: { id: string; productId: string; qtyReceived: Prisma.Decimal }[];
    },
    /** W-1482 B: damaged pieces per PO line; stock only ever held arriving minus damaged. */
    damaged: Map<string, Prisma.Decimal>,
    userId: string,
    /** Strictly increasing timestamps for the compensating movements (see postPoReceipt). */
    nextAt: () => Date,
  ): Promise<{
    lotDates: Map<string, Date>;
    /** Per product, the reversed receipts OLDEST first, each with its quantity and the date its re-post books at. */
    receipts: Map<string, ReversedReceipt[]>;
    earliestAt: Map<string, Date>;
    /** Ids of the reversal rows this call wrote (the caller's replay never counts them as "newer"). */
    ownRowIds: string[];
  }> {
    const productIds = [...new Set(po.items.map((i) => i.productId))];

    // ── Refuse first: nothing below runs unless every check passes ──
    const regulated = await tx.product.findFirst({
      where: { id: { in: productIds }, trackedCategoryId: { not: null } },
      select: { name: true },
    });
    if (regulated) {
      throw new BadRequestException(
        `"${regulated.name}" is a regulated product, so ${po.poNumber}'s inventory can't be re-applied — ` +
          "regulated purchase reports read the original receipt. Save the edit as document-only instead.",
      );
    }

    const lots = await tx.stockLot.findMany({
      where: { reference: po.poNumber, productId: { in: productIds } },
    });
    const consumedLots = lots.filter((l) => new Prisma.Decimal(l.remainingQty).lt(l.qty));
    if (consumedLots.length > 0) {
      throw poGoodsUsedConflict(
        po.poNumber,
        consumedLots.map((l) => l.id),
      );
    }

    const movements = await tx.stockMovement.findMany({
      where: {
        reference: po.poNumber,
        type: { in: [MovementType.PURCHASE, MovementType.ADJUSTMENT] },
        productId: { in: productIds },
      },
      // id as the tiebreak: two movements of one receive share a transaction-time
      // createdAt, and reverseAverageCost's empties-stock short-circuit is
      // order-sensitive. B562: accounting order first (effectiveAt).
      orderBy: [{ effectiveAt: "desc" }, { createdAt: "desc" }, { id: "desc" }],
    });
    // A previous re-apply's reversing rows — negative PURCHASE (SA-808 §5) or legacy ADJUSTMENT —
    // name the receipt they undid; `poReversalOf` is the ONE pairing rule (a legacy row pairs too,
    // so a second edit never reverses a receipt twice).
    const reversedIds = new Set<string>();
    for (const m of movements) {
      const target = poReversalOf(m);
      if (target != null) reversedIds.add(target);
    }
    // Live receipts: positive PURCHASE movements a previous re-apply hasn't already compensated.
    const live = movements.filter(
      (m) =>
        m.type === MovementType.PURCHASE &&
        new Prisma.Decimal(m.quantity).gt(0) &&
        poReversalOf(m) == null &&
        !reversedIds.has(m.id),
    );

    // SA-1093 Rule 3: a receipt older than a Boxes answer can't be re-entered. One read per product.
    for (const productId of new Set(live.map((m) => m.productId))) {
      const intros = await boxIntrosOf(tx, productId);
      const older = live.some(
        (m) => m.productId === productId && packFactor(introsAfter(intros, m.createdAt)) > 1,
      );
      if (older) throw receivedBeforePackError("purchase-order");
    }

    // Row 645: the lot figure above no longer moves on a sale (#3487) — the ledger does.
    const usedProducts = await productsUsedSinceReceipt(tx, live);
    if (usedProducts.length > 0) throw poGoodsUsedConflict(po.poNumber, [], usedProducts);

    const posted = new Map<string, Prisma.Decimal>();
    for (const m of live) {
      posted.set(m.productId, (posted.get(m.productId) ?? new Prisma.Decimal(0)).add(m.quantity));
    }
    const lineTotals = new Map<string, Prisma.Decimal>();
    for (const i of po.items) {
      lineTotals.set(
        i.productId,
        (lineTotals.get(i.productId) ?? new Prisma.Decimal(0)).add(
          acceptedQty(i.qtyReceived, damaged.get(i.id)),
        ),
      );
    }
    for (const [productId, lineQty] of lineTotals) {
      const postedQty = posted.get(productId) ?? new Prisma.Decimal(0);
      if (!postedQty.eq(lineQty)) {
        throw new BadRequestException(
          `${po.poNumber}: the stock movements on record (${postedQty.toString()}) do not match what its lines ` +
            `say was received (${lineQty.toString()}), so its inventory cannot be re-applied safely. ` +
            `Save the edit as document-only (keep stock as is) instead.`,
        );
      }
    }

    // ── Date every row (refuses first: a 409 here writes nothing) ──
    // SA-808 §3 / §5: the reversal is dated at the receipt's own instant so every period nets,
    // UNLESS that instant is in a period filed for this product — then it books at the stamp
    // `nextAt()` hands it (now) and the note names the filing. The re-post uses the SAME rule on
    // that SAME receipt's date (one re-post per reversed receipt), so each reversal/re-post pair
    // sits in one month and a PO received over several months keeps each month's quantity.
    const decideNow = new Date();
    const whenOf = new Map<string, DocumentStockDate>();
    // one filed-period read per (product, distinct date)
    const decided = new Map<string, DocumentStockDate>();
    const decide = async (productId: string, documentDate: Date) => {
      const key = `${productId}|${documentDate.getTime()}`;
      let got = decided.get(key);
      if (!got) {
        got = (
          await documentStockDate(tx, {
            tenantId: this.prisma.getTenantId(),
            productIds: [productId],
            documentDate,
            now: decideNow,
          })
        ).get(productId) as DocumentStockDate;
        decided.set(key, got);
      }
      return got;
    };
    for (const m of live) whenOf.set(m.id, await decide(m.productId, new Date(m.effectiveAt)));
    const earliestAt = new Map<string, Date>();
    const noteEarliest = (productId: string, at: Date) => {
      const prior = earliestAt.get(productId);
      if (!prior || at < prior) earliestAt.set(productId, at);
    };

    // ── Compensate, newest receipt first ──
    const byProduct = new Map<string, typeof live>();
    for (const m of live) {
      const list = byProduct.get(m.productId) ?? [];
      list.push(m);
      byProduct.set(m.productId, list);
    }
    const receipts = new Map<string, ReversedReceipt[]>();
    const ownRowIds: string[] = [];
    for (const [productId, list] of byProduct) {
      // `list` is newest first (the average is reversed newest-first); the re-post walks oldest first.
      receipts.set(
        productId,
        [...list].reverse().map((m) => {
          const when = whenOf.get(m.id) as DocumentStockDate;
          return {
            qty: new Prisma.Decimal(m.quantity),
            effectiveAt: when.effectiveAt,
            moved: when.movedFromPeriod != null,
          };
        }),
      );
      // SA-927 §1: the whole product's reversal rows go through the helper in one call, newest receipt
      // first. {reverse: cost} is reverseAverageCost (a reversal that would empty stock keeps the
      // average; a STANDARD product's average is never moved); the helper stamps stockAfter and writes
      // the counter. A product missing from the tenant is a 404 (master skipped it silently).
      const rows: StockMovementRow[] = list.map((m) => {
        const at = nextAt();
        const when = whenOf.get(m.id) as DocumentStockDate;
        // Filed period ⇒ books now (this row's own stamp); else the receipt's own instant.
        const effectiveAt = when.movedFromPeriod ? at : when.effectiveAt;
        noteEarliest(productId, effectiveAt);
        return {
          productId,
          // SA-808 §5: a negative PURCHASE, not ADJUSTMENT — the tobacco filing sums signed
          // PURCHASE rows, so an ADJUSTMENT left the original receipt AND its re-post counted.
          type: MovementType.PURCHASE,
          quantity: new Prisma.Decimal(m.quantity).negated(),
          unitCost: m.unitCost,
          average: { reverse: m.unitCost },
          supplierId: m.supplierId,
          reference: po.poNumber,
          notes: poReversalNote(m.id, when.movedFromPeriod),
          performedById: userId,
          // B562: createdAt is the strictly increasing stamp (replay tiebreak); effectiveAt is the
          // accounting date above.
          createdAt: at,
          effectiveAt,
        };
      });
      const applied = await applyStockMovements(tx, this.stockTenantId(), rows);
      for (const r of applied) if (r?.id) ownRowIds.push(r.id);
    }

    // ── Lots: every one is untouched (checked above), so each is reversed by its
    // full original qty — deleted — and re-created by the re-post. ──
    if (lots.length > 0) {
      await tx.stockLot.deleteMany({ where: { id: { in: lots.map((l) => l.id) } } });
    }
    const lotDates = new Map<string, Date>();
    for (const l of lots) {
      const seen = lotDates.get(l.productId);
      if (!seen || l.purchaseDate < seen) lotDates.set(l.productId, l.purchaseDate);
    }
    return { lotDates, receipts, earliestAt, ownRowIds };
  }

  /**
   * Edit a purchase order — `PATCH /inventory/purchase-orders/:id`.
   *
   *  - DRAFT / SENT: nothing was received, so lines and header edit freely.
   *  - PARTIAL / RECEIVED, header only (notes, expected date): always allowed.
   *  - PARTIAL / RECEIVED with `items` (or a supplier change) — the caller MUST
   *    say what happens to stock via `reapplyInventory`:
   *      • `true`  — ONE transaction: reverse every stock effect of this PO
   *        ({@link reversePoReceipts}), apply the edit, and re-post EXACTLY the
   *        quantities that were previously received, at the edited cost and
   *        original receipt date, through {@link postPoReceipt}.
   *      • `false` — document-only: stock and cost are untouched (the PO cost
   *        may then diverge from valuation — by the operator's explicit choice).
   *    Either way (owner/lead ruling, three-document rule): a received line can't
   *    drop below what was received (or ordered, when more arrived), change product or be removed — a received
   *    quantity only comes back out through a recorded return — and a raised
   *    `qtyOrdered` or an added line is OUTSTANDING, received later through the
   *    normal receive and its over-receipt gate. A RECEIVED PO with outstanding
   *    quantity therefore becomes PARTIAL.
   *  - CLOSED: rejected.
   *
   * The PO row (and the products it touches) are locked for the transaction, and
   * so is every receive, so an edit can't interleave with a receipt of the same PO.
   *
   * Accepted by the plan (risks 1 and 5), stated here so nobody rediscovers them:
   *  - The reversal COMPENSATES rather than deletes: each live PURCHASE movement gets
   *    a costed negative PURCHASE (SA-808 §5; an ADJUSTMENT before it, still paired),
   *    so the ledger keeps the audit trail and the tobacco filing nets. Reversal and
   *    re-post both book at the receipt's own date — or now, with the filing named,
   *    when that period is filed — and the re-created lot keeps its original purchase
   *    date. Rows other than the edit's own that sort after a backdated write trigger
   *    a replay of the product.
   *  - REFUSED (nothing written): a regulated product, a partly-consumed FIFO/LIFO
   *    lot (409 PO_LOT_PARTIALLY_CONSUMED — re-applying would invent the stock that
   *    was already sold, B583), or movements that don't add up to the lines.
   *  - `items` is a full replacement: a line left out of the payload is removed.
   */
  async updatePurchaseOrder(
    id: string,
    dto: UpdatePurchaseOrderDto,
    userId: string,
    /** W-2044: `false` = the caller may not see cost: no item change, nothing that re-applies stock. Absent = a trusted internal caller. */
    costVisible?: boolean,
  ) {
    if (costVisible === false && dto.items !== undefined) throw costNeededForItems();
    const restockedProductIds: string[] = [];

    // SA-767 Nit 5 / Nit 6: a stock writer (the re-apply leg reverses and re-posts the receipts), so
    // the whole tx re-runs on a 40P01 / 40001 / P2034 and exhausting the attempts is a coded 503. The
    // body is idempotent (a rolled-back attempt wrote nothing) and has no effect outside the tx; the
    // id list is cleared per attempt and the alerts fire after commit.
    const runBody = async (tx: Prisma.TransactionClient) => {
      restockedProductIds.length = 0;
      await this.lockPurchaseOrder(tx, id);
      const po = await tx.purchaseOrder.findUnique({ where: { id }, include: { items: true } });
      if (!po) throw new NotFoundException("Purchase order not found");
      if (po.status === "CLOSED")
        throw new BadRequestException("Cannot edit a closed purchase order");
      if (po.status === PurchaseOrderStatus.CANCELLED)
        throw new BadRequestException("Cannot edit a cancelled purchase order");

      const wasReceived = po.status === "PARTIAL" || po.status === "RECEIVED";
      const editsLines = dto.items !== undefined;
      if (editsLines && dto.items!.length === 0)
        throw new BadRequestException("At least one item is required");
      const supplierChanged = dto.supplierId !== undefined && dto.supplierId !== po.supplierId;

      // A PO with a LIVE linked bill can't change what it authorised: the bill was gated
      // against these lines and this supplier, and letting either move would let the two
      // documents drift apart (an over-billed PO, a bill for another supplier's order).
      // Header edits (notes, expected date) stay open. Void the bill to release the PO.
      if (editsLines || supplierChanged) {
        const liveBill = await tx.vendorBill.findFirst({
          where: { purchaseOrderId: id, status: { not: "VOID" as never } },
          select: { billNumber: true },
        });
        if (liveBill) {
          throw new ConflictException({
            code: API_ERROR_CODES.PO_HAS_LINKED_BILL,
            message:
              `${po.poNumber} has already been billed (${liveBill.billNumber}), so its lines and supplier ` +
              "are locked — the bill was checked against them. Void the bill to change them, or edit " +
              "only the notes or expected date.",
            billNumber: liveBill.billNumber,
          });
        }
      }
      const touchesStock = wasReceived && (editsLines || supplierChanged);
      // W-2044: a header change that would re-apply stock needs the items' costs; refused before anything is written.
      if (costVisible === false && touchesStock) throw costNeededForItems();
      if (touchesStock && dto.reapplyInventory === undefined) {
        throw new BadRequestException(
          "This purchase order has already been received — say whether to re-apply the edit to " +
            "inventory (reapplyInventory: true) or keep stock as is (reapplyInventory: false).",
        );
      }
      if (wasReceived && supplierChanged && dto.reapplyInventory === false) {
        throw new BadRequestException(
          "The supplier of a received purchase order can only change together with re-applying inventory.",
        );
      }
      const reapply = touchesStock && dto.reapplyInventory === true;
      // SA-1540 A3 D4: a re-apply reverses receipts that a posted landed charge sits on.
      if (reapply) await assertPoHasNoPostedCharges(tx, this.prisma.getTenantId() as string, id);

      const header: Prisma.PurchaseOrderUncheckedUpdateInput = {};
      if (supplierChanged) {
        const supplier = await tx.supplier.findUnique({ where: { id: dto.supplierId! } });
        if (!supplier) throw new NotFoundException("Supplier not found");
        header.supplierId = dto.supplierId!;
      }
      if (dto.expectedDate !== undefined)
        header.expectedDate = dto.expectedDate ? new Date(dto.expectedDate) : null;
      if (dto.notes !== undefined) header.notes = dto.notes;

      if (!editsLines) {
        // W-1484: line notes ride the parent update (a nested where reaches a legacy null-tenant line through its PO)
        const notes = lineNoteWrites(dto.lineNotes, new Set(po.items.map((i) => i.id)));
        if (Object.keys(header).length === 0 && notes.size === 0)
          return {
            po: await this.loadPoForResponse(tx, id),
            gapsDetected: [],
            landedCostUnplaceable: [],
          };
        await tx.purchaseOrder.update({
          where: { id },
          data: {
            ...header,
            ...(notes.size > 0
              ? {
                  items: {
                    update: [...notes].map(([lineId, note]) => ({
                      where: { id: lineId },
                      data: { note },
                    })),
                  },
                }
              : {}),
          },
        });
        return {
          po: await this.loadPoForResponse(tx, id),
          gapsDetected: [],
          landedCostUnplaceable: [],
        };
      }

      // ── Resolve the edited line set ──
      // Every line through the one pricing builder: a case line (caseCost) totals from the ENTERED figures and
      // stores its pack (a kept line its stored one, W-3632); a per-piece line keeps qtyOrdered/unitCost (and whatever
      // packSize it sent, as before).
      const items = dto.items!.map((l) => {
        // R-2388: the stored row is the same line id AND the same product; a swapped product is a new line's figures
        const stored = po.items.find((i) => i.id === l.id && i.productId === l.productId) ?? null;
        const amounts = poLineFromInput(l, stored);
        // W-3632: a line that stored no pack still stores none, unless the save says a person stated one
        if (!l.packStated && stored && !(Number(stored.packSize) > 1))
          amounts.packSize = stored.packSize;
        // A case line's `cases` may be 0 (@Min(0)) with no loose pieces, so the DTO's per-piece @Min(0.001) no
        // longer covers it: the same positive-quantity gate createPurchaseOrder has.
        if (!(amounts.qtyOrdered > 0))
          throw new BadRequestException("Item quantity must be positive");
        return {
          id: l.id,
          productId: l.productId,
          sku: l.sku,
          qtyOrdered: amounts.qtyOrdered,
          unitCost: amounts.unitCost,
          totalCost: amounts.totalCost,
          packSize: l.caseCost != null ? amounts.packSize : l.packSize,
        };
      });
      const existingById = new Map<string, (typeof po.items)[number]>(
        po.items.map((i) => [i.id, i] as const),
      );
      const keptIds = new Set<string>();
      for (const line of items) {
        if (line.id === undefined) continue;
        if (!existingById.has(line.id))
          throw new BadRequestException(`Line ${line.id} does not belong to ${po.poNumber}`);
        if (keptIds.has(line.id))
          throw new BadRequestException(`Line ${line.id} appears more than once`);
        keptIds.add(line.id);
      }
      const notes = lineNoteWrites(dto.lineNotes, keptIds); // W-1484: a note on a removed line is a 400, not a 500
      // A kept line that swaps product starts without its old note, unless this save sets one.
      const noteData = (line: (typeof items)[number]) =>
        notes.has(line.id!)
          ? { note: notes.get(line.id!) }
          : existingById.get(line.id!)!.productId !== line.productId
            ? { note: null }
            : {};
      const products = await tx.product.findMany({
        where: { id: { in: [...new Set(items.map((l) => l.productId))] } },
      });
      assertSellableLines(products); // WS8
      const productIds = new Set(products.map((p) => p.id));
      for (const line of items) {
        if (!productIds.has(line.productId))
          throw new NotFoundException(`Product ${line.productId} not found`);
      }
      // SA-1238 A2/A3: a labelled line carries its stored pack; only a changed line is judged.
      for (const line of items) {
        const ex = line.id ? existingById.get(line.id) : undefined;
        if (!ex) continue;
        const description = products.find((p) => p.id === line.productId)?.name ?? line.productId;
        line.packSize = editedLinePack(ex, {
          productId: line.productId,
          packSize: line.packSize,
          qty: line.qtyOrdered,
          description,
        }) as typeof line.packSize;
      }
      const removed = po.items.filter((i) => !keptIds.has(i.id));

      // ── Guards on a received PO (re-apply AND document-only) ──
      // What the old movements prove arrived can never be edited away here: a
      // received quantity only comes back out through a recorded return, and a
      // re-apply may not invent stock the movements don't prove. So a received
      // line can't drop below what was received, change product, or be removed.
      if (wasReceived) {
        const nameOf = (productId: string) =>
          products.find((p) => p.id === productId)?.name ?? productId;
        for (const line of items) {
          const ex = line.id ? existingById.get(line.id) : undefined;
          if (!ex) continue;
          // W-3632: a line that got more than ordered may stay at its own ordered quantity.
          const floor = Prisma.Decimal.min(ex.qtyReceived, ex.qtyOrdered);
          if (new Prisma.Decimal(line.qtyOrdered).lt(floor)) {
            throw new BadRequestException(
              `Cannot lower "${nameOf(line.productId)}" to ${line.qtyOrdered} — ${Number(ex.qtyReceived)} ` +
                `already received on ${po.poNumber}. A received quantity can only come back out by ` +
                `recording a return.`,
            );
          }
          if (ex.qtyReceived.gt(0) && line.productId !== ex.productId) {
            throw new BadRequestException(
              "A line that has been received can't change product — record a return and add a new line.",
            );
          }
        }
        for (const r of removed) {
          if (r.qtyReceived.gt(0)) {
            throw new BadRequestException(
              "A line that has been received can't be removed — record a return instead.",
            );
          }
        }
        // W-2109: a posting restricts its line's delete; a clear 409 instead of the Prisma P2003 500.
        if (removed.length)
          await assertPoHasNoPostedCharges(
            tx,
            this.prisma.getTenantId() as string,
            id,
            removed.map((r) => r.id),
          );
      }

      // ── Reverse (re-apply only) ──
      let lotDates = new Map<string, Date>();
      let reversedReceipts = new Map<string, ReversedReceipt[]>();
      let earliestAt = new Map<string, Date>();
      // Ids of every movement THIS edit wrote: the replay below never counts them as "newer".
      const ownRowIds: string[] = [];
      const gapsDetected: { productId: string; name: string; stockDrift: number }[] = [];
      const landedCostUnplaceable: { productId: string; name: string }[] = [];
      // Strictly increasing movement timestamps: compensation(s) first, then the re-post.
      const clockBase = Date.now();
      let tick = 0;
      const nextAt = () => new Date(clockBase + tick++);
      const damaged = await damagedByItem(
        tx,
        po.items.map((i) => i.id),
      );
      if (reapply) {
        await this.lockProducts(tx, [
          ...po.items.map((i) => i.productId),
          ...items.map((l) => l.productId),
        ]);
        const reversed = await this.reversePoReceipts(tx, po, damaged, userId, nextAt);
        ({ lotDates, earliestAt } = reversed);
        reversedReceipts = reversed.receipts;
        ownRowIds.push(...reversed.ownRowIds);
      }
      const tenantId = this.prisma.getTenantId();

      // ── Received quantity per line ──
      // Exactly what was received before — re-apply restates its COST (and
      // supplier), never its quantity. A raised qtyOrdered or an added line is
      // OUTSTANDING: it arrives later through the normal receive (and its
      // over-receipt gate), which is why a RECEIVED PO can become PARTIAL here.
      const targetReceived = (line: (typeof items)[number]): Prisma.Decimal => {
        const ex = line.id ? existingById.get(line.id) : undefined;
        return wasReceived && ex ? ex.qtyReceived : new Prisma.Decimal(0);
      };

      const lineData = items.map((line) => {
        const qtyReceived = targetReceived(line);
        return {
          line,
          totalCost: line.totalCost,
          qtyReceived,
          // What stock re-posts: received minus the damaged pieces recorded on its receipts.
          accepted: line.id ? acceptedQty(qtyReceived, damaged.get(line.id)) : qtyReceived,
        };
      });
      const totalAmount = roundMoney(lineData.reduce((s, l) => s + l.totalCost, 0));

      const nextStatus = (() => {
        if (!wasReceived) return po.status;
        const all = lineData.every((l) => l.qtyReceived.gte(l.line.qtyOrdered));
        const any = lineData.some((l) => l.qtyReceived.gt(0));
        return all ? "RECEIVED" : any ? "PARTIAL" : "SENT";
      })();

      await tx.purchaseOrder.update({
        where: { id },
        data: {
          ...header,
          totalAmount,
          status: nextStatus,
          items: {
            ...(removed.length > 0 ? { deleteMany: { id: { in: removed.map((r) => r.id) } } } : {}),
            update: lineData
              .filter((l) => l.line.id !== undefined)
              .map((l) => ({
                where: { id: l.line.id! },
                data: {
                  productId: l.line.productId,
                  qtyOrdered: l.line.qtyOrdered,
                  qtyReceived: l.qtyReceived,
                  unitCost: l.line.unitCost,
                  totalCost: l.totalCost,
                  ...(l.line.sku !== undefined ? { sku: l.line.sku } : {}),
                  ...(l.line.packSize !== undefined ? { packSize: l.line.packSize } : {}),
                  ...noteData(l.line),
                },
              })),
            create: lineData
              .filter((l) => l.line.id === undefined)
              .map((l) => ({
                // B571: explicit tenantId - nested creates get none from the tenant proxy,
                // and a tenant-less line is invisible to tenant-scoped item writes.
                tenantId,
                productId: l.line.productId,
                qtyOrdered: l.line.qtyOrdered,
                qtyReceived: l.qtyReceived,
                unitCost: l.line.unitCost,
                totalCost: l.totalCost,
                sku: l.line.sku ?? null,
                packSize: l.line.packSize ?? null,
              })),
          },
        },
      });

      // ── Re-post (re-apply only) ──
      if (reapply) {
        const supplierId = supplierChanged ? dto.supplierId! : po.supplierId;
        // SA-808 §3(A) per receipt: each line is re-posted as one PURCHASE per reversed receipt (oldest
        // first, a receipt shared by two lines of one product is split), each dated by ITS receipt —
        // the receipt's own instant, or now when that period is filed — so a PO received over several
        // months keeps every month's quantity. The line keeps ONE lot, as before.
        const queues = new Map(
          [...reversedReceipts].map(([productId, list]) => [
            productId,
            list.map((r) => ({ ...r, left: r.qty })),
          ]),
        );
        for (const l of lineData) {
          if (l.accepted.lte(0)) continue;
          const productId = l.line.productId;
          const queue = queues.get(productId) ?? [];
          let need = l.accepted;
          let firstSlice = true;
          while (need.gt(0)) {
            const head = queue.find((r) => r.left.gt(0));
            const take = head ? Prisma.Decimal.min(need, head.left) : need;
            if (head) head.left = head.left.sub(take);
            need = need.sub(take);
            const at = nextAt(); // strictly after every reversal stamp
            // No receipt left to date it by (the movements-match guard makes this unreachable): now.
            const effectiveAt = head && !head.moved ? head.effectiveAt : at;
            const prior = earliestAt.get(productId);
            if (!prior || effectiveAt < prior) earliestAt.set(productId, effectiveAt);
            const prod = await tx.product.findUnique({ where: { id: productId } });
            const rowId = await this.postPoReceipt(
              tx,
              { poNumber: po.poNumber, supplierId },
              { productId, unitCost: l.line.unitCost },
              prod,
              take,
              userId,
              lotDates.get(productId),
              at,
              effectiveAt,
              firstSlice ? l.accepted : false,
            );
            if (rowId) ownRowIds.push(rowId);
            firstSlice = false;
          }
          restockedProductIds.push(productId);
        }

        // Like a bill receive / revert: rows OTHER than this edit's own (excluded by id) that sort
        // after a backdated write can move the average they imply — replay the product (a dated
        // COST_BASIS correction, SA-136 §4). A gap never aborts the edit; it is reported (as the
        // bill path's `gapsDetected`) so the caller can flag the product.
        for (const [productId, from] of earliestAt) {
          const newer = await tx.stockMovement.count({
            where: {
              productId,
              effectiveAt: { gt: from },
              ...(ownRowIds.length > 0 ? { id: { notIn: ownRowIds } } : {}),
            },
          });
          if (newer === 0) continue;
          const replay = await this.recomputeProductInTx(tx, productId, {
            throwOnGap: false,
            trigger: `PO:${id}`,
            performedById: userId,
          });
          const replayName = products.find((p) => p.id === productId)?.name ?? productId;
          if (replay?.gapDetected) {
            gapsDetected.push({ productId, name: replayName, stockDrift: replay.stockDrift });
          } else if (replay?.landedCostUnplaceable) {
            landedCostUnplaceable.push({ productId, name: replayName });
          }
        }
      }

      return { po: await this.loadPoForResponse(tx, id), gapsDetected, landedCostUnplaceable };
    };
    // B1549: po-send outside the retried transaction, so a draft edit cannot change the PO while its PDF is being emailed.
    const result = await withPoSendLock(this.prisma.getTenantId(), id, "edit", () =>
      retryStockTx("inventory.updatePurchaseOrder", () => this.stockTx(runBody)),
    );

    this.fireStockAlerts([...new Set(restockedProductIds)]);
    // gapsDetected is additive (as in a bill receive): products whose cost history could not be replayed.
    return {
      ...result.po,
      gapsDetected: result.gapsDetected,
      landedCostUnplaceable: result.landedCostUnplaceable,
    };
  }

  private loadPoForResponse(tx: Prisma.TransactionClient, id: string) {
    return tx.purchaseOrder.findUniqueOrThrow({
      where: { id },
      include: {
        supplier: { select: { id: true, name: true } },
        items: {
          include: { product: { select: { id: true, name: true, unit: true, unitsPerBox: true } } },
        },
      },
    });
  }

  /**
   * W-1477 S1: close only a PO that was sent (SENT, PARTIAL or RECEIVED), the rule web and mobile show.
   * A DRAFT close and a repeat close are a 400 and write nothing. The status is read under the PO row
   * lock, so a close cannot interleave with a receive that is moving the same PO.
   */
  /**
   * W-1482 PR C (SA-1540 P4a-1): add an ESTIMATE charge, or with a `vendorBillId` an ACTUAL one (W-1483 P4a-2), to a PO. Its own request and transaction: the PO row
   * lock first (C3), then the key check, the gates and the write. A repeat with the same Idempotency-Key returns the first
   * response (C5, amendment 1). A charge writes no stock movement.
   */
  async createPoCharge(
    poId: string,
    input: CreateChargeInput,
    userId: string | null,
    key?: string,
  ): Promise<ChargeRow> {
    const tenantId = this.stockTenantId();
    if (!key) warnNoChargeKey(poId);
    return retryStockTx("inventory.createPoCharge", () =>
      this.stockTx(async (tx) => {
        // W-1483 P4a-2 lock order: the bill's VendorBill row (tenant-scoped), then the PurchaseOrder row.
        if (input.vendorBillId) {
          await setStockLockTimeout(tx); // SA-767 R6: bound the bill row lock wait too
          await lockBillRows(tx, tenantId, [input.vendorBillId]);
        }
        await this.lockPurchaseOrder(tx, poId);
        const idem = this.idempotency;
        const scope = poChargeKeyScope(poId);
        const replay =
          key && idem
            ? {
                check: async () => {
                  await idem.acquireLock(idem.hashFor(key, tenantId, scope), tx);
                  return idem.check<StoredCharge>(key, tenantId, scope, tx);
                },
                save: async (stored: StoredCharge) => {
                  // Fails closed (C5 amendment): a store error aborts the create, so no charge commits without its key.
                  await idem.saveOrThrow(key, tenantId, scope, stored, tx);
                },
              }
            : undefined;
        if (input.vendorBillId) {
          return createActualCharge(tx as never, {
            tenantId,
            poId,
            userId,
            input: { ...input, vendorBillId: input.vendorBillId },
            replay,
          });
        }
        return createEstimateCharge(tx as never, { tenantId, poId, userId, input, replay });
      }),
    );
  }

  /** W-1482 PR C: void a charge (admin-only, C2). A posted one is reversed out of stock cost first (W-1483 P4b-3). */
  voidPoCharge(poId: string, chargeId: string, userId: string | null): Promise<ChargeRow> {
    return this.chargeTx("voidPoCharge", poId, chargeId, userId, (tx, settle) =>
      voidEstimateCharge(tx as never, {
        poId,
        chargeId,
        userId,
        reversePosted: () => settle(true),
      }),
    );
  }

  /** W-1483 P4b-3 (SA-1540 A3.4): put a bill-backed charge into stock cost; a second Post returns the first result. */
  postPoCharge(poId: string, chargeId: string, userId: string | null): Promise<ChargeRow> {
    return this.chargeTx("postPoCharge", poId, chargeId, userId, async (_tx, settle) =>
      toChargeRow(await settle(false)),
    );
  }

  /** Lock order VendorBill -> PurchaseOrder (the charge's bill row first), then `run`. */
  private chargeTx<T>(
    name: string,
    poId: string,
    chargeId: string,
    userId: string | null,
    run: (
      tx: Prisma.TransactionClient,
      settle: (reverse: boolean) => ReturnType<typeof settleLandedCharge>,
    ) => Promise<T>,
  ): Promise<T> {
    const tenantId = this.stockTenantId();
    return retryStockTx(`inventory.${name}`, async () => {
      const zone = await tenantTimeZone(this.prisma);
      return this.stockTx(async (tx) => {
        const c = await tx.purchaseOrderCharge.findFirst({
          where: { id: chargeId, poId, tenantId },
          select: { vendorBillId: true },
        });
        if (c?.vendorBillId) {
          await setStockLockTimeout(tx);
          await lockBillRows(tx, tenantId, [c.vendorBillId]);
        }
        await this.lockPurchaseOrder(tx, poId);
        return run(tx, (reverse) =>
          settleLandedCharge(tx, {
            tenantId,
            poId,
            chargeId,
            userId,
            zone,
            reverse,
            now: new Date(),
            replay: (t, productId) =>
              this.recomputeProductInTx(t, productId, {
                trigger: "LANDED_COST",
                performedById: userId,
              }),
          }),
        );
      });
    });
  }

  async closePurchaseOrder(id: string) {
    return this.stockTx(async (tx) => {
      await this.lockPurchaseOrder(tx, id);
      const po = await tx.purchaseOrder.findUnique({
        where: { id },
        select: { id: true, status: true },
      });
      if (!po) throw new NotFoundException("PO not found");
      if (po.status === PurchaseOrderStatus.DRAFT)
        throw new BadRequestException("Send the purchase order before closing it.");
      if (po.status === PurchaseOrderStatus.CLOSED)
        throw new BadRequestException("This purchase order is already closed.");
      if (po.status === PurchaseOrderStatus.CANCELLED)
        throw new BadRequestException("This purchase order was cancelled; it cannot be closed.");
      return tx.purchaseOrder.update({
        where: { id },
        data: { status: PurchaseOrderStatus.CLOSED, closedAt: new Date() },
      });
    });
  }

  /**
   * W-1477 S2b: cancel a purchase order that never moved stock or money. Only a DRAFT or SENT PO with nothing
   * received (every line's qtyReceived is 0) and no live supplier bill; anything else is a 400 that says why. Read
   * under the PO row lock, so a receive or a bill cannot slip in between the check and the write. A cancelled PO
   * refuses every later transition (send, receive, edit, close, bill).
   */
  async cancelPurchaseOrder(id: string) {
    const tenantId = this.prisma.getTenantId();
    // B1549: po-send first (it waits out an email in flight), then the PO row inside the transaction; never the other way round.
    return withPoSendLock(tenantId, id, "cancel", () =>
      this.cancelPurchaseOrderLocked(id, tenantId!),
    );
  }

  private async cancelPurchaseOrderLocked(id: string, tenantId: string) {
    const cancelBody = async (tx: Prisma.TransactionClient) => {
      await this.lockPurchaseOrder(tx, id);
      const po = await tx.purchaseOrder.findUnique({
        where: { id },
        select: { id: true, status: true, items: { select: { qtyReceived: true } } },
      });
      if (!po) throw new NotFoundException("PO not found");
      if (po.status === PurchaseOrderStatus.CANCELLED)
        throw new BadRequestException("This purchase order is already cancelled.");
      const nothingReceived = po.items.every((i) => Number(i.qtyReceived) === 0);
      if (
        (po.status !== PurchaseOrderStatus.DRAFT && po.status !== PurchaseOrderStatus.SENT) ||
        !nothingReceived
      )
        throw new BadRequestException(
          "Only a draft or sent purchase order with nothing received can be cancelled. Close it instead.",
        );
      const liveBill = await tx.vendorBill.findFirst({
        where: { purchaseOrderId: id, status: { not: VendorBillStatus.VOID } },
        select: { billNumber: true },
      });
      if (liveBill)
        throw new BadRequestException(
          `Supplier bill ${liveBill.billNumber} is linked to this purchase order. Void the bill first.`,
        );
      // B1549: the supplier already has it when the PO was SENT, or was a DRAFT whose email was delivered but whose flip failed (R-610).
      const supplierEmailed =
        po.status === PurchaseOrderStatus.SENT || (await this.poEmailDelivered(tx, tenantId, id));
      const cancelled = await tx.purchaseOrder.update({
        where: { id },
        data: { status: PurchaseOrderStatus.CANCELLED, cancelledAt: new Date() },
      });
      return { ...cancelled, supplierEmailed };
    };
    // W-2427: retried INSIDE the po-send lock (as updatePurchaseOrder is); lock order stays po-send, then the PO row.
    return retryStockTx("inventory.cancelPurchaseOrder", () => this.stockTx(cancelBody), {
      busyMessage: PO_BUSY_MESSAGE,
    });
  }

  private async poEmailDelivered(tx: Prisma.TransactionClient, tenantId: string, id: string) {
    const delivered = await tx.emailDelivery.findFirst({
      where: {
        tenantId,
        kind: "PURCHASE_ORDER_SENT",
        entityType: "PurchaseOrder",
        entityId: id,
        status: "SENT",
      },
      select: { id: true },
    });
    return Boolean(delivered);
  }

  /**
   * W-3632: take back a close or a cancel. Neither moved stock or money, so only the status and its dates change. The
   * status comes from what was received; with nothing received, from whether the supplier was told. An order that is
   * already open (a second press, another person) comes back as it is.
   */
  async reopenPurchaseOrder(id: string) {
    const tenantId = this.stockTenantId();
    const reopenBody = async (tx: Prisma.TransactionClient) => {
      await this.lockPurchaseOrder(tx, id);
      const po = await tx.purchaseOrder.findUnique({ where: { id }, include: { items: true } });
      if (!po) throw new NotFoundException("PO not found");
      const wasClosed = po.status === PurchaseOrderStatus.CLOSED;
      if (!wasClosed && po.status !== PurchaseOrderStatus.CANCELLED) return po;
      let status: PurchaseOrderStatus | null = null;
      // Asked first: "every line in full" is also true of an order with no lines.
      if (po.items.some((i) => Number(i.qtyReceived) > 0)) status = statusFromReceived(po.items);
      // A closed order was sent: a draft can't be closed (since #4649; one closed before that can't be told apart).
      else if (wasClosed || po.sentAt || (await this.poEmailDelivered(tx, tenantId, id)))
        status = PurchaseOrderStatus.SENT;
      return tx.purchaseOrder.update({
        where: { id },
        data: { status: status ?? PurchaseOrderStatus.DRAFT, closedAt: null, cancelledAt: null },
      });
    };
    return retryStockTx("inventory.reopenPurchaseOrder", () => this.stockTx(reopenBody), {
      busyMessage: PO_BUSY_MESSAGE,
    });
  }

  // ── Forecasting ──
  /**
   * 30-day demand per product, from invoiced sales windowed on
   * Invoice.issueDate. `StockMovement type:"SALE"` is not viable: SALE rows
   * only exist since B562 PR-2 (order stock events), so history before it reads
   * as zero demand, and they move at order time, not sale. Line `pieces` (W-1998: `qty` is boxes
   * on a box-unaware boxed line) is the denomination order-create decrements
   * `currentStock` by, so `daysRemaining = currentStock / avgDaily` stays unit-consistent. See
   * common/invoiced-sales.ts for the through-Invoice rule.
   */
  async getForecasting() {
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
    const products = await this.prisma.forTenant().product.findMany({ where: { isActive: true } });
    const lines = await fetchInvoicedSaleLines(this.prisma.forTenant(), {
      from: thirtyDaysAgo,
      to: new Date(),
      dateBasis: "issueDate",
    });

    const usageMap = new Map<string, number>();
    for (const line of lines) {
      if (!line.productId) continue;
      usageMap.set(line.productId, (usageMap.get(line.productId) ?? 0) + line.pieces);
    }

    return products.map((p) => {
      const totalUsed30 = usageMap.get(p.id) ?? 0;
      const avgDailyUsage = totalUsed30 / 30;
      const currentStock = Number(p.currentStock);
      const daysRemaining = avgDailyUsage > 0 ? Math.floor(currentStock / avgDailyUsage) : null;
      return {
        productId: p.id,
        name: p.name,
        sku: p.sku,
        unit: p.unit,
        currentStock,
        avgDailySales: Math.round(avgDailyUsage * 100) / 100,
        totalUsed30Days: roundQty(totalUsed30),
        daysRemaining,
        reorderPoint: p.reorderPoint,
        reorderQty: p.reorderQty,
        needsReorder: p.reorderPoint != null && currentStock < p.reorderPoint,
      };
    });
  }

  async setReorderPoint(productId: string, reorderPoint?: number, reorderQty?: number) {
    // B1238: an id that does not resolve in the caller's catalog is a 404, not a raw Prisma error.
    const exists = await this.prisma
      .forTenant()
      .product.findUnique({ where: { id: productId }, select: { id: true } });
    if (!exists) throw new NotFoundException("Product not found");
    return this.prisma.forTenant().product.update({
      where: { id: productId },
      data: { reorderPoint, reorderQty },
    });
  }

  // ─── Cost basis & valuation ─────────────────────────────────────────────────

  /**
   * W-2044: may this caller see cost figures (`maySeeCost`, the one rule)? Asked here, in the service, so it holds
   * whatever PERMISSIONS_MODE is. A deny list that cannot be read is a refusal (fail closed).
   */
  costVisibleFor(viewer: PermissionPrincipal): Promise<boolean> {
    return costVisibleFor(this.prisma, viewer);
  }

  /**
   * The valuation is a cost figure: an operator reads it only while holding PRICING (W-2234; `@CostRead("refuse")` on
   * the route says the same). Enforced here whatever the permissions mode. Admins always read.
   */
  async getValuationFor(viewer: PermissionPrincipal) {
    if (!(await costVisibleFor(this.prisma, viewer))) throw permissionDeniedException(["PRICING"]);
    return this.getValuation();
  }

  /** Total inventory value at effective cost, plus which products have no cost set. */
  async getValuation() {
    const products = await this.prisma.forTenant().product.findMany({
      where: { isActive: true },
      select: {
        id: true,
        name: true,
        currentStock: true,
        averageCost: true,
        standardCost: true,
        costingMethod: true,
        unitsPerBox: true,
        unit: true,
        packLabel: true,
        baseUnitLabel: true,
      },
    });

    let totalValue = 0;
    const missing: typeof products = [];
    for (const p of products) {
      // Same effective-cost rule as getStockOverview so the two money surfaces reconcile.
      const { value } = this.effectiveValue(p);
      if (value == null) {
        missing.push(p);
        continue;
      }
      totalValue += value;
    }

    const ladders = await loadUnitLadders(
      this.prisma.forTenant(),
      missing.map((p) => p.id),
    );
    return {
      totalValue: roundMoney(totalValue),
      productCount: products.length,
      missingCostCount: missing.length,
      // W-3298: with the words and sizes a cost can be entered in.
      missingCostProducts: missing.map((p) => ({
        id: p.id,
        name: p.name,
        unitsPerBox: p.unitsPerBox ?? null,
        unit: p.unit,
        packLabel: p.packLabel ?? null,
        baseUnitLabel: p.baseUnitLabel ?? null,
        units: (ladders.get(p.id) ?? []).map((u) => ({
          id: (u as typeof u & { id: string }).id,
          label: u.label,
          factorToBase: u.factorToBase,
        })),
      })),
    };
  }

  /** Manually set a product's average cost. Audited via a COST_BASIS movement (qty 0). */
  async setCostBasis(
    productId: string,
    dto: SetCostBasisDto,
    performedById: string,
    impersonatedBy: string | null = null,
    /** W-3902: Put back answers with an old cost, so only someone who may see costs gets one. */
    viewer?: PermissionPrincipal,
  ) {
    if (dto.putBackOf && !(await costVisibleFor(this.prisma, viewer)))
      throw permissionDeniedException(["PRICING"]);
    const product = await this.prisma.forTenant().product.findUnique({ where: { id: productId } });
    if (!product) throw new NotFoundException("Product not found");
    assertSellableLines([product]); // WS8: a FAMILY has no cost basis (no stock)

    // SA-767 L-2: lock, then stamp the movement from the LOCKED stock (a sale committing since the
    // read above has moved it). The whole tx re-runs on a 40P01 / 40001 / P2034.
    return retryStockTx("inventory.setCostBasis", () =>
      this.stockTx(async (tx) => {
        await this.lockProducts(tx, [productId]);
        const locked = (await this.readLockedStockRows(tx, [productId])).get(productId);
        if (!locked) throw new NotFoundException("Product not found");
        // W-2207: a figure that names its unit is read as the pack stands NOW, under the lock (a pack edit waits on it).
        let read = { cost: dto.unitCost, sizeChanged: false };
        if (dto.putBackOf) {
          read.cost = await putBackCost(tx, this.stockTenantId(), locked, dto);
        } else if (dto.per !== undefined) {
          const pack = await tx.product.findUnique({ where: { id: productId } });
          if (!pack) throw new NotFoundException("Product not found");
          read = await readTypedCost(tx, { productId, pack, cost: dto.unitCost, fields: dto });
        }
        const movement = await this.setCostBasisInTx(
          tx,
          locked,
          { ...dto, unitCost: read.cost },
          { userId: performedById, impersonatedBy },
        );
        return { ...movement, sizeChanged: read.sizeChanged };
      }),
    );
  }

  async bulkSetCostBasis(
    dto: BulkSetCostBasisDto,
    performedById: string,
    impersonatedBy: string | null = null,
  ) {
    // R-660: one entry per product, checked on the payload before any read (the HTTP pipe refuses it first).
    assertUniqueCostBasisProducts(dto.items);
    const productIds = Array.from(new Set(dto.items.map((i) => i.productId)));
    const products = await this.prisma
      .forTenant()
      .product.findMany({ where: { id: { in: productIds } } });
    const productMap = new Map(products.map((p) => [p.id, p]));
    const missing = productIds.filter((id) => !productMap.has(id));
    if (missing.length > 0) {
      throw new NotFoundException({
        message: "One or more products could not be found",
        missingProductIds: missing,
      });
    }
    assertSellableLines(products); // WS8

    // SA-767 L-2: ONE lock statement over every product (sorted by the helper), then one locked read.
    return retryStockTx("inventory.bulkSetCostBasis", () =>
      this.stockTx(async (tx) => {
        await this.lockProducts(tx, productIds);
        const lockedMap = await this.readLockedStockRows(tx, productIds);
        const { costs, rows, sizeChanged } = await pieceCostsForBulk(tx, dto.items);
        const movementIds: string[] = [];
        for (const item of dto.items) {
          if (rows.some((r) => r.productId === item.productId)) continue; // W-3298: asked, not written
          const locked = lockedMap.get(item.productId);
          if (!locked) throw new NotFoundException("Product not found");
          const unitCost = costs.get(item.productId) ?? item.unitCost;
          const movement = await this.setCostBasisInTx(
            tx,
            locked,
            { unitCost, notes: dto.notes, applyToLots: dto.applyToLots },
            { userId: performedById, impersonatedBy },
          );
          movementIds.push(movement.id);
        }
        return { updated: movementIds.length, movementIds, rows, sizeChanged };
      }),
    );
  }

  /** `product` is the row the caller read INSIDE its tx, after `lockProducts` (SA-767 L-2). */
  private async setCostBasisInTx(
    tx: Prisma.TransactionClient,
    product: {
      id: string;
      costingMethod: CostingMethod;
      averageCost: Prisma.Decimal | null;
      standardCost: Prisma.Decimal | null;
    },
    dto: SetCostBasisDto,
    actor: { userId: string; impersonatedBy: string | null },
    reference?: string,
  ) {
    const performedById = actor.userId;
    const unitCost = costDecimal(dto.unitCost);

    // A STANDARD product is valued from standardCost, so also set it — otherwise
    // "Set cost" writes averageCost only and the stock table (which reads
    // standardCost for STANDARD) never clears its "No cost set" state.
    // SA-927 §1: {set, standard: true} sets the average (and standardCost for a STANDARD product, read
    // under the lock by the helper); the COST_BASIS row (qty 0) is kept by the helper and carries the
    // counter it read as stockAfter.
    const [applied] = await applyStockMovements(tx, this.stockTenantId(), [
      {
        productId: product.id,
        type: MovementType.COST_BASIS,
        quantity: 0,
        unitCost,
        average: { set: unitCost, standard: true },
        notes: dto.notes,
        performedById,
        // A count's cost correction carries the session reference: it is what makes the batch resumable.
        ...(reference ? { reference } : {}),
      },
    ]);
    const movement = await tx.stockMovement.findUniqueOrThrow({ where: { id: applied.id } });

    // W-1504 R9 (PR-5c), W-3902: the same history row a product edit writes, via STAFF, in this tx, for every costing
    // method. `before` is the cost the product was valued at, read under the lock (a STANDARD product with no standard
    // cost yet: its average). The same cost at 4 dp writes none.
    await writeCostChanged(tx, {
      tenantId: this.stockTenantId(),
      productId: product.id,
      field: costFieldOf(product.costingMethod),
      before: effectiveUnitCost(product),
      after: unitCost,
      actor: {
        ...auditIdentity(actor.userId, currentRequestRole(), actor.impersonatedBy),
        via: "STAFF",
      },
    });

    if (dto.applyToLots) {
      await tx.stockLot.updateMany({
        where: { productId: product.id, remainingQty: { gt: 0 } },
        data: { unitCost },
      });
    }

    return movement;
  }

  // ─── Durable stock-count sessions (PR-C) ────────────────────────────────────
  //
  // Before this, a count lived only in the counter's browser/app storage: it
  // could not be resumed on another device, had no attribution, and left no
  // history. These make the session a first-class server object. The pre-existing
  // one-shot `commitStockCount` above is untouched and still works.

  /** Shape returned for one line, with everything the review screen needs. */
  private stockCountLineSelect() {
    return {
      id: true,
      productId: true,
      mode: true,
      countedQty: true,
      boxes: true,
      pieces: true,
      expectedQty: true,
      unitCostOverride: true,
      countedById: true,
      updatedAt: true,
      product: {
        select: {
          id: true,
          name: true,
          variantName: true,
          nameIsWhole: true,
          parentProductId: true,
          parent: { select: { name: true, tenantId: true } },
          sku: true,
          unit: true,
          unitsPerBox: true,
          currentStock: true,
          averageCost: true,
        },
      },
    } as const;
  }

  async startStockCountSession(
    dto: StartStockCountDto,
    user: { sub: string; role?: string | null; impersonatedBy?: string | null },
    /**
     * Row 562 S2b (C1): set ONLY by the stock reset's apply (an unrouted caller; the HTTP route never passes it). The
     * session takes the request id as its id, its lines are the reset's pre-filled targets, and its marker row commits in
     * the same transaction as the create. An id that already names a session is the 409 RESET_REQUEST_ID_TAKEN.
     */
    opts?: {
      reset: Parameters<typeof writeResetStarted>[1] & { lines: SeedLine[] };
    },
  ) {
    // A pre-existing OPEN session is a WARNING, never a lock: two people
    // counting different aisles must not block each other. The client shows
    // "you already have a count open — open it instead?" and decides.
    const openSessions = await this.prisma.forTenant().stockCountSession.findMany({
      where: { status: { in: ["OPEN", "REVIEW"] } },
      select: { id: true, name: true, startedAt: true, startedById: true },
      orderBy: { startedAt: "desc" },
      take: 5,
    });

    let seedLines: Array<{
      productId: string;
      countedQty: Prisma.Decimal;
      boxes: number | null;
      pieces: number | null;
      mode: "REPLACE" | "ADD";
    }> = [];
    if (opts?.reset) seedLines = opts.reset.lines;
    if (dto.amendsSessionId) {
      const source = await this.prisma.forTenant().stockCountSession.findUnique({
        where: { id: dto.amendsSessionId },
        include: { lines: true },
      });
      if (!source) throw new NotFoundException("Stock count session not found");
      // Row 562 S2b (C1): a reset is not amended; its own page takes it back.
      await refuseIfResetSession(this.prisma.forTenant(), this.prisma.getTenantId(), source.id);
      if (source.status !== "COMMITTED") {
        throw new BadRequestException("Only a committed count can be amended");
      }
      seedLines = source.lines.map((l) => ({
        productId: l.productId,
        countedQty: roundCountQty(l.countedQty), // the one rounding helper (legacy rows may be unrounded)
        boxes: l.boxes,
        pieces: l.pieces,
        mode: l.mode as "REPLACE" | "ADD",
      }));
    }

    // An amendment seeds lines too: the same one-open-count-per-product rule as an add (SA-767 r-note 5 SA-3).
    // Row 562 S1: a pre-check refuses before anything exists; then the session, then the lines in batches of
    // COUNT_SEED_BATCH (stock-count-seed.ts: sorted locks, re-check, baseline, one createMany per transaction).
    // A failure part-way discards the session, so no half-seeded OPEN count holds products.
    const taken = await findOpenCountConflicts(this.prisma.forTenant(), [
      ...new Set(seedLines.map((l) => l.productId)),
    ]);
    if (taken.length > 0) throw productInOpenCount(taken);
    // SA-999: the seed-state. The create that makes the session OPEN also says how many lines the seed will write
    // (the count AFTER the one-line-per-product dedupe); a 0-line seed has no batch to stamp it, so it is complete
    // in the create. Until the final batch stamps seedCompletedAt the commit answers 409 STOCK_COUNT_SEEDING.
    const planned = planSeedLines(seedLines);
    const createSession = (db: Prisma.TransactionClient | ReturnType<PrismaService["forTenant"]>) =>
      db.stockCountSession.create({
        data: {
          ...(opts?.reset ? { id: opts.reset.sessionId } : {}),
          name: dto.name ?? null,
          startedById: user.sub,
          amendsSessionId: dto.amendsSessionId ?? null,
          seedPlannedLines: planned.length,
          ...(planned.length === 0 ? seedCompletionStamp() : {}),
        },
      });
    let session: Awaited<ReturnType<typeof createSession>>;
    try {
      session = opts?.reset
        ? await this.prisma.tenantTransaction(async (tx) => {
            const created = await createSession(tx);
            await writeResetStarted(tx, opts.reset);
            return created;
          })
        : await createSession(this.prisma.forTenant());
    } catch (e) {
      if (opts?.reset && e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
        throw await this.resetCreateConflict(opts.reset.sessionId, opts.reset.bodyHash);
      }
      throw e;
    }
    try {
      await seedStockCountLines(this.prisma, {
        sessionId: session.id,
        userId: user.sub,
        lines: planned,
      });
    } catch (err) {
      await discardUnfinishedSeed(this.prisma, session.id).catch((discardErr: unknown) => {
        // The seed's own error is what the caller gets; a failed cleanup must not hide behind it unseen.
        this.logger.warn(
          `could not discard the unfinished seeded stock count ${session.id}: ${(discardErr as Error)?.message}`,
        );
      });
      throw err;
    }

    return { ...session, otherOpenSessions: openSessions };
  }

  async listStockCountSessions(dto: ListStockCountSessionsDto) {
    const page = dto.page ?? 1;
    const limit = dto.limit ?? 20;
    const where: Prisma.StockCountSessionWhereInput = {};
    if (dto.status) where.status = dto.status;

    const [rows, total] = await Promise.all([
      this.prisma.forTenant().stockCountSession.findMany({
        where,
        include: {
          startedBy: { select: { id: true, username: true } },
          committedBy: { select: { id: true, username: true } },
          _count: { select: { lines: true } },
          // Net variance $ is a headline column of the history list, so it is
          // computed HERE rather than left to the client — a list of sessions
          // would otherwise need one detail fetch per row (N+1) to show it.
          // Only the four fields the sum needs are selected, and the lines
          // themselves are dropped from the response below.
          lines: {
            select: {
              mode: true,
              countedQty: true,
              expectedQty: true,
              product: { select: { averageCost: true } },
            },
          },
        },
        orderBy: [{ startedAt: "desc" }, { id: "desc" }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.forTenant().stockCountSession.count({ where }),
    ]);

    const data = rows.map(({ lines, ...session }) => {
      // Same delta rule the commit applies: REPLACE = counted − expected,
      // ADD = counted. Valued at the product's CURRENT average cost, never a
      // line's unitCostOverride (that sets the basis going forward; it does
      // not change what today's variance is worth).
      const netVarianceMoney = roundMoney(
        lines.reduce((sum, l) => {
          const counted = Number(l.countedQty);
          const delta = l.mode === "ADD" ? counted : counted - Number(l.expectedQty);
          return sum + delta * Number(l.product?.averageCost ?? 0);
        }, 0),
      );
      return { ...session, netVarianceMoney };
    });

    return { data, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  async getStockCountSession(id: string) {
    const session = await this.prisma.forTenant().stockCountSession.findUnique({
      where: { id },
      include: {
        startedBy: { select: { id: true, username: true } },
        committedBy: { select: { id: true, username: true } },
        lines: { select: this.stockCountLineSelect(), orderBy: { updatedAt: "desc" } },
      },
    });
    if (!session) throw new NotFoundException("Stock count session not found");
    return {
      ...session,
      lines: session.lines.map((line) => this.withTenantSafeParent(line)),
      commit: await this.commitProgressOf(session),
    };
  }

  /** Row 562 S1: the pure-read poll behind a long seed or commit (stock-count-progress.ts). */
  getStockCountProgress(id: string) {
    return readStockCountProgress(this.prisma, id);
  }

  /**
   * `{ committedLines, totalLines }` while a commit is UNFINISHED - some movement exists for the
   * session and it is not COMMITTED / DISCARDED - else null (SA-767 L-2.4 D). The same movement query
   * the edit paths' committing check makes, bounded by `startedAt`. A session that is not OPEN /
   * REVIEW is not looked up at all.
   */
  private async commitProgressOf(session: {
    id: string;
    status: string;
    startedAt: Date;
    lines: Parameters<typeof computeCommitProgress>[0];
  }): Promise<StockCountCommitProgress | null> {
    if (session.status !== "OPEN" && session.status !== "REVIEW") return null;
    const moves = await this.prisma.forTenant().stockMovement.findMany({
      where: { reference: stockCountReference(session.id), createdAt: { gte: session.startedAt } },
      select: { productId: true, type: true },
    });
    if (moves.length === 0) return null;
    return computeCommitProgress(session.lines, moves);
  }

  /**
   * The one entry of every line edit (upsert / remove) and of discard, run INSIDE the caller's own tx
   * (SA-767 L-2.4 B, r-note 4 B). It takes the SHARED `stock-count:<sessionId>` advisory lock for the
   * tx - the committer holds the same key pair exclusively across all of its batches - so an edit and a
   * commit never interleave: if the committer has it the edit is 409 STOCK_COUNT_COMMITTING at once.
   * Everything that decides whether the edit may happen is read AFTER the lock: the session's status
   * (a commit that just finished made it COMMITTED, which the lock-free check of the old code could
   * miss) and the movements check. The lock is what protects a commit whose lines are all zero-delta
   * (it writes no movement, so the movements check alone can never see it); the movements check
   * stays for a commit that was interrupted (the committer is gone, its movements remain).
   * `startedAt` bounds the movement lookup to the count's own lifetime (`reference` has no index).
   */
  private async enterSessionEdit(tx: Prisma.TransactionClient, sessionId: string) {
    if (!(await tryAdvisoryXactLockShared(tx, STOCK_COUNT_LOCK_FAMILY, sessionId))) {
      throw stockCountCommitting();
    }
    const session = await tx.stockCountSession.findFirst({
      where: { id: sessionId },
      select: { id: true, status: true, startedAt: true },
    });
    if (!session) throw new NotFoundException("Stock count session not found");
    // Row 562 S2b (C1): a marked reset session is edited and discarded only by the reset service (read under the lock).
    await refuseIfResetSession(tx, this.prisma.getTenantId(), sessionId);
    if (session.status === "COMMITTED") {
      throw new BadRequestException(
        "This count is already committed — amend it to make a correction",
      );
    }
    if (session.status === "DISCARDED") {
      throw new BadRequestException("This count was discarded");
    }
    const started = await tx.stockMovement.findFirst({
      where: {
        reference: stockCountReference(session.id),
        ...(session.startedAt ? { createdAt: { gte: session.startedAt } } : {}),
      },
      select: { id: true },
    });
    if (started) throw stockCountCommitting();
    return session;
  }

  /**
   * Autosave one counted line (the scan path calls this per scan, debounced).
   * Idempotent by `@@unique([sessionId, productId])`, so a retry after a dropped
   * connection can never create a duplicate line — but note `increment: true`
   * is by definition NOT idempotent, which is why the client sends the running
   * total for edits and only uses increment for a live scan.
   */
  async upsertStockCountLine(
    sessionId: string,
    dto: UpsertStockCountLineDto,
    user: { sub: string } & Partial<PermissionPrincipal>,
  ) {
    // W-3821: a null from a page that was given no cost is not a cleared cost, so the stored one stays.
    const keepCost =
      dto.unitCostOverride === null &&
      !dto.clearUnitCost &&
      !(await this.costVisibleFor(user as PermissionPrincipal));
    const line = await this.prisma.tenantTransaction(async (tx) => {
      // The shared `stock-count` lock, then the status / movements checks (SA-767 L-2.4 B).
      await this.enterSessionEdit(tx, sessionId);

      // The product AND its live stock, read in THIS tx (SA-767 L-2.4 A): the stock is the baseline
      // stamp below, not a stock write, so a plain read is enough (no Product lock).
      const live = await tx.product.findFirst({
        where: { id: dto.productId },
        select: { id: true, name: true, kind: true, currentStock: true, unitsPerBox: true },
      });
      if (!live) throw new NotFoundException("Product not found");
      assertSellableLines([live]); // WS8: a counted FAMILY must not reach assignToVariants

      // Boxes/pieces win when present — the server recomputes qty from the split
      // exactly like the order builders, so a boxed product is never miscounted
      // as loose pieces.
      const upb = Number(live.unitsPerBox ?? 0);
      const fromSplit =
        dto.boxes != null || dto.pieces != null
          ? normalizeBoxesPieces({ boxes: dto.boxes, pieces: dto.pieces, unitsPerBox: upb })
          : null;
      // Rounded to the column's 3 dp ONCE, here: the compare below and the write both see what Postgres
      // will store (SA-767 r-note 5 MF3), so a client float never reads as a changed count.
      const incoming = roundCountQty(fromSplit ? fromSplit.qty : (dto.countedQty ?? 0));

      const existing = await tx.stockCountLine.findUnique({
        where: { sessionId_productId: { sessionId, productId: dto.productId } },
      });

      const countedQty = dto.increment
        ? roundCountQty(new Prisma.Decimal(existing?.countedQty ?? 0).add(incoming))
        : incoming;

      const data = {
        mode: dto.mode ?? existing?.mode ?? "REPLACE",
        countedQty,
        boxes: fromSplit ? fromSplit.boxes : (dto.boxes ?? existing?.boxes ?? null),
        pieces: fromSplit ? fromSplit.pieces : (dto.pieces ?? existing?.pieces ?? null),
        countedById: user.sub,
        ...(dto.unitCostOverride !== undefined && !keepCost
          ? {
              unitCostOverride:
                dto.unitCostOverride === null ? null : costDecimal(dto.unitCostOverride),
            }
          : {}),
      };

      if (existing) {
        // The baseline is the stock when this line's counting BEGAN: its create, or its last ABSOLUTE write
        // THAT CHANGED THE COUNT (a typed / set total or a recount whose quantity or boxes / pieces split
        // differs from the stored line). That write re-stamps it, otherwise a sale between two counts would
        // be subtracted twice (the REPLACE delta is `countedQty - expectedQty`). Everything else keeps it:
        // an increment scan is one physical count accumulating, and a cost-only edit, a mode toggle or a
        // same-value resend (both clients resend the full countedQty on every edit) is not a recount - a
        // re-stamp there would erase a sale made since the count (SA-767 r-note 5 SA-1). ADD-mode lines
        // never read it.
        const recount = !dto.increment && absoluteCountChanged(existing, data);
        // W-3428: `updatedAt` is when the figure was typed, so a write that isn't a count keeps it.
        if (!dto.increment && !recount) Object.assign(data, { updatedAt: existing.updatedAt });
        return tx.stockCountLine.update({
          where: { id: existing.id },
          data: recount ? { ...data, expectedQty: live.currentStock } : data,
          select: this.stockCountLineSelect(),
        });
      }
      // ADDING the product to this count (SA-767 r-note 5 SA-3, one open count per product): serialise
      // every adder of this product, THEN look for another open count that already has it.
      await advisoryXactLock(
        tx,
        STOCK_COUNT_PRODUCT_LOCK_FAMILY,
        `${this.prisma.getTenantId() ?? ""}:${dto.productId}`,
      );
      const taken = await findOpenCountConflicts(tx, [dto.productId], sessionId);
      if (taken.length > 0) throw productInOpenCount(taken);
      return tx.stockCountLine.create({
        data: {
          sessionId,
          productId: dto.productId,
          // The create stamps the live stock (rule 1); see the update branch for the absolute writes.
          expectedQty: live.currentStock,
          ...data,
        },
        select: this.stockCountLineSelect(),
      });
      // 15 s, not Prisma's 5 s default: the product-lock helper bounds its wait with a 5 s lock_timeout, and a
      // tx budget equal to it would expire first as an unmapped P2028 500 instead of 55P03 -> the 503.
    }, COUNT_ADD_TX_OPTIONS);
    return this.withTenantSafeParent(line);
  }

  async removeStockCountLine(sessionId: string, productId: string) {
    return this.prisma.tenantTransaction(async (tx) => {
      await this.enterSessionEdit(tx, sessionId);
      await tx.stockCountLine.deleteMany({ where: { sessionId, productId } });
      return { removed: true };
    });
  }

  /**
   * The create of a reset session met the primary key. The same request still running (same body, session OPEN) is
   * IN_PROGRESS; anything else, or a session of another business (invisible here), is TAKEN.
   */
  private async resetCreateConflict(
    sessionId: string,
    bodyHash: string,
  ): Promise<ConflictException> {
    const db = this.prisma.forTenant();
    const session = await db.stockCountSession.findUnique({
      where: { id: sessionId },
      select: { status: true },
    });
    if (!session) return resetRequestIdTaken(true);
    const marker = await readResetMarker(db, this.prisma.getTenantId(), sessionId);
    if (marker?.bodyHash === bodyHash && session.status === "OPEN")
      return resetInProgress(sessionId);
    const moved = await db.stockMovement.count({
      where: { reference: `STOCK_COUNT-${sessionId}` },
    });
    return resetRequestIdTaken(moved === 0);
  }

  /**
   * Discard a count. Under the shared `stock-count` lock (a commit in flight is 409), and a CAS:
   * only an OPEN / REVIEW session flips, so a discard can never overwrite a status a commit set - and a
   * commit that finds DISCARDED under its own lock stops before its first batch, so stock is never
   * adjusted under a DISCARDED session (SA-767 L-2.4 B). A CAS that matches no row is a 409.
   */
  async discardStockCountSession(id: string) {
    return this.prisma.tenantTransaction(async (tx) => {
      await this.enterSessionEdit(tx, id);
      const flipped = await tx.stockCountSession.updateMany({
        where: { id, status: { in: ["OPEN", "REVIEW"] } },
        data: { status: "DISCARDED", discardedAt: new Date() },
      });
      if (flipped.count === 0) throw stockCountCommitting();
      return tx.stockCountSession.findUnique({ where: { id } });
    });
  }

  /**
   * Commit a durable session. Uncounted products are NEVER touched — a count
   * only asserts what it actually saw.
   *
   * SA-767 L-2.2 (r-note 2 (b)): the commit is BATCHED. One committer holds the session-scoped
   * `stock-count` advisory lock (try mode, EXCLUSIVE) across all batches; the lines are applied
   * COUNT_COMMIT_BATCH at a time, ordered by productId, each batch its own short tx (see
   * {@link commitStockCountBatch}), so a sale of a counted product waits behind at most one batch.
   * The session stays OPEN / REVIEW (no new enum value) until a CAS after the LAST batch flips it to
   * COMMITTED. A second committer gets 409 STOCK_COUNT_COMMITTING; a crashed commit resumes, because
   * a line whose movement already exists is skipped.
   *
   * SA-767 L-2.4 B (r-note 4 B): the cheap refusals below (not found, discarded, committed, empty) run
   * BEFORE the lock, but nothing is decided from lines read there: the committer takes the lock FIRST
   * and re-reads the session (status and lines) under it, so an edit that was in flight finishes before
   * batch 1 and nothing it saved is dropped. Line edits and discard hold the SHARED form of the lock
   * for their own tx, so none of them runs beside a commit.
   *
   * Ordering inside a batch is deliberate: a line's `unitCostOverride` is applied BEFORE its
   * quantity adjustment, so the ADJUSTMENT movement's `avgCostAfter` and any
   * lot opened for a positive delta are valued at the CORRECTED cost. Applying
   * it after would stamp the stale cost onto both.
   */
  async commitStockCountSession(
    id: string,
    dto: CommitStockCountSessionDto,
    user: { sub: string; role?: string | null; impersonatedBy?: string | null },
    /** Row 562 S2b: set ONLY by `commitResetSession` (an unrouted caller); the HTTP route never passes it. */
    opts?: { reset: true },
  ): Promise<StockCountCommitOutcome> {
    // Row 562 S2b (C1): the routed commit never finishes a reset; `commitResetSession` (unrouted) does.
    if (!opts?.reset) {
      await refuseIfResetSession(this.prisma.forTenant(), this.prisma.getTenantId(), id);
    }
    const session = await this.prisma.forTenant().stockCountSession.findUnique({
      where: { id },
      include: { lines: true },
    });
    if (!session) throw new NotFoundException("Stock count session not found");
    if (session.status === "DISCARDED") {
      throw new BadRequestException("This count was discarded");
    }
    if (session.status === "COMMITTED") {
      // Idempotent: a client whose response was lost must not double-apply.
      return this.alreadyCommittedOutcome(
        id,
        session.movementReference ?? stockCountReference(id),
        session.lines.length,
      );
    }
    if (session.lines.length === 0) {
      throw new BadRequestException("Nothing counted yet");
    }
    // SA-999: the early answer. The read under the lock below is the authority (the seed may finish or start
    // between these two reads); this one only spares a lock connection.
    refuseIfSeeding(session);
    // A product that can never be counted (gone, or a FAMILY: WS8) is refused HERE, before a lock
    // connection is spent. The same check runs again on the lines re-read under the lock. "Finish with skips" decides this
    // under the lock instead.
    if (dto.finishWithSkips !== true && !opts?.reset) {
      this.refuseUncountableProducts(await this.readCountProducts(session.lines));
    }

    const reference = stockCountReference(id);

    let held;
    try {
      held = await this.runUnderCountLock(id, async () => {
        // SA-999: the FIRST read under the exclusive lock. The seed's batches hold the shared form of it, so
        // none is mid-flight here; "seeding" (running, or its process died) is the coded 409, nothing written.
        await refuseWhileSeeding(this.prisma.forTenant(), id);
        return this.commitStockCountBatches({
          id,
          reference,
          rawEffectiveDate: dto.effectiveDate,
          notes: dto.notes,
          finishWithSkips: dto.finishWithSkips === true,
          user,
        });
      });
    } catch (e) {
      // Every "busy" answer the committer can raise - no lock connection, retries exhausted in a batch
      // (retryStockTx's 503), a raw lock timeout / deadlock outside a batch - becomes ONE 503 that also
      // says how far the commit got. Anything else propagates untouched.
      const busy =
        e instanceof LockUnavailableError ||
        (e instanceof ServiceUnavailableException &&
          (e.getResponse() as { code?: string })?.code === API_ERROR_CODES.LOCK_UNAVAILABLE) ||
        stockTxRetryState(e) !== null;
      if (busy) throw await this.lockUnavailableWithProgress(id);
      throw e;
    }
    if (!held.acquired) throw stockCountCommitting();
    return held.value;
  }

  /**
   * Row 562 S2b: the UNROUTED entry that finishes a MARKED reset session (only `stock-reset-apply.ts` calls it, pinned
   * in `stock-reset-marker.spec.ts`). A session with no marker is a 404 here: this door is never a second way to commit
   * an ordinary count. The commit is the same engine; the batches resolve the marker themselves (R5).
   */
  async commitResetSession(
    id: string,
    dto: CommitStockCountSessionDto,
    user: { sub: string; role?: string | null; impersonatedBy?: string | null },
  ): Promise<StockCountCommitOutcome> {
    if (!(await readResetMarker(this.prisma.forTenant(), this.prisma.getTenantId(), id))) {
      throw new NotFoundException("Stock reset not found");
    }
    return this.commitStockCountSession(id, dto, user, { reset: true });
  }

  /**
   * The 503 LOCK_UNAVAILABLE of a count commit, with `committedLines` / `totalLines` (SA-767 L-2.4 D)
   * so the client can say "Partly saved - commit again to finish" or "Nothing was saved". The code
   * stays LOCK_UNAVAILABLE (clients that retry on it are unchanged); `retryStockTx` is not touched,
   * only the count committer adds the fields. A failure to read the progress degrades to the plain 503.
   */
  private async lockUnavailableWithProgress(id: string): Promise<ServiceUnavailableException> {
    let progress: StockCountCommitProgress | null = null;
    try {
      const s = await this.prisma.forTenant().stockCountSession.findUnique({
        where: { id },
        select: {
          startedAt: true,
          lines: { select: { productId: true, mode: true, countedQty: true, expectedQty: true } },
        },
      });
      if (s) {
        const moves = await this.prisma.forTenant().stockMovement.findMany({
          where: { reference: stockCountReference(id), createdAt: { gte: s.startedAt } },
          select: { productId: true, type: true },
        });
        progress = computeCommitProgress(s.lines, moves);
      }
    } catch (err) {
      this.logger.warn(`count commit progress unavailable for ${id}: ${(err as Error)?.message}`);
    }
    return new ServiceUnavailableException({
      code: API_ERROR_CODES.LOCK_UNAVAILABLE,
      message:
        progress && progress.committedLines > 0
          ? "Part of this count was saved. Commit again to finish."
          : "Nothing was saved. Please try again in a moment.",
      ...(progress ?? {}),
    });
  }

  /**
   * Take the session's EXCLUSIVE `stock-count` lock in try mode and run `fn` under it. A busy lock is
   * retried COUNT_LOCK_ATTEMPTS times (an edit mid-flight holds the shared form for milliseconds), then
   * reported as `{ acquired: false }` - the caller answers 409 STOCK_COUNT_COMMITTING.
   */
  private async runUnderCountLock(
    id: string,
    fn: () => Promise<StockCountCommitOutcome>,
  ): Promise<LockResult<StockCountCommitOutcome>> {
    let held: LockResult<StockCountCommitOutcome> = { acquired: false };
    for (let attempt = 1; attempt <= COUNT_LOCK_ATTEMPTS; attempt++) {
      if (attempt > 1) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((r) => setTimeout(r, COUNT_LOCK_RETRY_MS));
      }
      // eslint-disable-next-line no-await-in-loop
      held = await withAdvisoryLock({ family: "stock-count", key: id, mode: "try" }, fn);
      if (held.acquired) break;
    }
    return held;
  }

  /** The body of the committer: runs only while the caller holds the session's `stock-count` lock. */
  private async commitStockCountBatches(args: {
    id: string;
    reference: string;
    /** Row 563: the person-chosen date, gated under the lock by `stockWriteDate` (missing = now). */
    rawEffectiveDate?: string;
    notes?: string;
    finishWithSkips: boolean;
    user: { sub: string; role?: string | null; impersonatedBy?: string | null };
  }): Promise<StockCountCommitOutcome> {
    const { id, reference, rawEffectiveDate, notes, user } = args;

    // Under the lock: no edit is in flight and none can start. Re-read the session AND its lines - a
    // committer that waited out an edit sees the finished edit; one that waited out another committer
    // (or whose predecessor finished and lost its response) must not start over; one that waited out a
    // discard must not move stock under a DISCARDED session.
    const fresh = await this.prisma.forTenant().stockCountSession.findUnique({
      where: { id },
      include: { lines: true },
    });
    if (!fresh) throw new NotFoundException("Stock count session not found");
    if (fresh.status === "DISCARDED") throw new BadRequestException("This count was discarded");
    if (fresh.status === "COMMITTED") {
      return this.alreadyCommittedOutcome(id, reference, fresh.lines.length);
    }
    if (fresh.lines.length === 0) throw new BadRequestException("Nothing counted yet");
    const marker = await readResetMarker(this.prisma.forTenant(), this.prisma.getTenantId(), id);
    // Row 562 S2b (R6): a marked reset always runs in skip mode (never a 400 on a first run).
    const finishWithSkips = args.finishWithSkips || marker != null;

    // The batch order: productId, then line id (stable across a resume).
    const byProductThenId = (a: { productId: string; id: string }, b: typeof a) =>
      a.productId === b.productId ? (a.id < b.id ? -1 : 1) : a.productId < b.productId ? -1 : 1;
    const lines = [...fresh.lines].sort(byProductThenId);

    // One open count per product (SA-767 r-note 5 SA-3): an overlap left by legacy sessions refuses the
    // commit before anything is written, "finish with skips" included. The operator removes the
    // products from one of the counts.
    const overlaps = await findOpenCountConflicts(
      this.prisma.forTenant(),
      [...new Set(lines.map((l) => l.productId))],
      id,
    );
    if (overlaps.length > 0) throw productInOpenCount(overlaps);

    // Row 563: the date gate, under the lock and AFTER the COMMITTED re-read above (a committed count is never refused),
    // over ALL line products, before the first batch: a refusal writes nothing.
    const effectiveDate = await stockWriteDate(this.prisma.forTenant(), {
      tenantId: this.prisma.getTenantId(),
      productIds: [...new Set(lines.map((l) => l.productId))],
      raw: rawEffectiveDate,
    });

    const countProducts = await this.readCountProducts(lines);
    const { productMap } = countProducts;

    // Which lines go to the batches. Normally all of them, after the pre-check: a missing product is a
    // 404 naming the ids, a FAMILY is the WS8 400 - the commit stops and writes nothing new.
    // "Finish with skips" (SA-767 L-2.4 C, r-note 4 C) instead SKIPS and RECORDS every line whose
    // product is permanently uncountable (a FAMILY now, or gone) and commits the rest. A line whose
    // movement already exists is done and is never a skip. Only a partly saved count may use it.
    // Transient errors (lock timeouts, deadlocks) are not classified here at all: they come out of the
    // batches as the retry / 503 they always were.
    let batchLines = lines;
    const skippedProducts: StockCountSkippedProduct[] = [];
    // Row 562 S2b (R6): a MARKED reset skips and lists a product that is gone, a FAMILY now, or inactive when the reset
    // left inactive ones out, on the FIRST run too (no "partly saved" rule), and still commits the rest.
    const skipInactive = marker != null && !marker.includeInactive;
    if (finishWithSkips) {
      const started = await this.prisma.forTenant().stockMovement.findMany({
        where: { reference, ...(fresh.startedAt ? { createdAt: { gte: fresh.startedAt } } : {}) },
        select: { productId: true },
      });
      if (started.length === 0 && !marker) {
        throw new BadRequestException(
          "Finish with skips is only for a count that was partly saved. Fix or remove the line instead.",
        );
      }
      const done = new Set(started.map((m) => m.productId));
      batchLines = lines.filter((l) => {
        if (done.has(l.productId)) return true;
        const product = productMap.get(l.productId);
        const reason: StockCountSkipReason | null = !product
          ? "PRODUCT_DELETED"
          : product.kind === "FAMILY"
            ? "PRODUCT_IS_FAMILY"
            : skipInactive && product.isActive === false
              ? "PRODUCT_INACTIVE"
              : null;
        if (!reason) return true;
        skippedProducts.push({
          productId: l.productId,
          ...(product ? { name: product.name } : {}),
          reason,
        });
        return false;
      });
    } else {
      this.refuseUncountableProducts(countProducts);
    }

    const movementIds: string[] = [];
    const costMovementIds: string[] = [];
    let skipped = 0;
    for (let i = 0; i < batchLines.length; i += COUNT_COMMIT_BATCH) {
      // eslint-disable-next-line no-await-in-loop
      const batch = await this.commitStockCountBatch(batchLines.slice(i, i + COUNT_COMMIT_BATCH), {
        reference,
        effectiveDate,
        notes,
        userId: user.sub,
        impersonatedBy: user.impersonatedBy ?? null,
        finishWithSkips,
        reset: marker != null,
        skipInactive,
      });
      // A product that became a FAMILY after the pre-checks, found under the batch lock (SA-767 n2).
      skippedProducts.push(...batch.skippedFamilies);
      movementIds.push(...batch.movementIds);
      costMovementIds.push(...batch.costMovementIds);
      skipped += batch.skipped;
      // Never inside the transaction: after THIS batch committed.
      if (batch.restockedProductIds.length > 0) this.fireStockAlerts(batch.restockedProductIds);
    }

    // Each skip is a line in the session's notes (appended after the committer's own note), written
    // by the same CAS that commits the session: the record cannot be lost between the two.
    const skipNotes = skippedProducts.map(stockCountSkipNote);
    const finalNotes =
      skipNotes.length > 0
        ? [notes ?? fresh.notes, ...skipNotes].filter((n) => !!n).join("\n")
        : notes;

    // The CAS: only the committer that still finds the session OPEN / REVIEW flips it.
    const casData = {
      status: "COMMITTED" as const,
      committedAt: new Date(),
      committedById: user.sub,
      movementReference: reference,
      ...(finalNotes !== undefined ? { notes: finalNotes } : {}),
    };
    const casWhere = {
      id,
      status: { in: ["OPEN", "REVIEW"] },
    } as Prisma.StockCountSessionWhereInput;
    const tenantId = this.prisma.getTenantId() ?? null;
    // Row 562 S2b (R5): the engine resolves the marker itself, never from a caller. A marked reset flips the session,
    // writes its committed row and the skip rows in ONE transaction (a lost CAS writes nothing); an ordinary count
    // keeps the bare CAS and the swallow-errors skip rows below.
    let flipped = { count: 0 };
    if (marker) {
      flipped = await this.prisma.tenantTransaction(
        async (tx) => {
          const res = await tx.stockCountSession.updateMany({ where: casWhere, data: casData });
          if (res.count === 0) return res;
          await writeResetCommitted(tx, {
            tenantId: tenantId ?? "",
            sessionId: id,
            reference,
            user,
            marker,
            skipped: skippedProducts.length,
          });
          for (const skip of skippedProducts) {
            // eslint-disable-next-line no-await-in-loop
            await tx.auditLog.create({
              data: {
                tenantId,
                userId: user.sub,
                impersonatedBy: user.impersonatedBy ?? null,
                action: "stock-count.line-skipped",
                entityType: "stock-count",
                entityId: id,
                meta: { sessionId: id, productId: skip.productId, reason: skip.reason },
              },
            });
          }
          return res;
        },
        { timeout: 60_000 },
      );
    } else {
      flipped = await this.prisma
        .forTenant()
        .stockCountSession.updateMany({ where: casWhere, data: casData });
    }
    if (flipped.count === 0) {
      const now = await this.prisma.forTenant().stockCountSession.findUnique({
        where: { id },
        select: { status: true },
      });
      if (now?.status === "DISCARDED") throw new BadRequestException("This count was discarded");
      return this.alreadyCommittedOutcome(id, reference, lines.length);
    }

    // One audit row per skipped line, only by the committer whose CAS landed (a lost CAS recorded
    // nothing above, so nothing is audited twice). AuditService.log never throws. A marked reset wrote its rows in
    // the CAS transaction above.
    for (const skip of marker ? [] : skippedProducts) {
      // eslint-disable-next-line no-await-in-loop
      await this.audit?.log({
        tenantId: this.prisma.getTenantId() ?? null,
        userId: user.sub,
        action: "stock-count.line-skipped",
        entityType: "stock-count",
        entityId: id,
        meta: { sessionId: id, productId: skip.productId, reason: skip.reason },
      });
    }

    return {
      sessionId: id,
      reference,
      applied: movementIds.length,
      skipped,
      movementIds,
      costMovementIds,
      skippedProducts,
    };
  }

  private alreadyCommittedOutcome(
    id: string,
    reference: string,
    lineCount: number,
  ): StockCountCommitOutcome {
    return {
      sessionId: id,
      reference,
      applied: 0,
      skipped: lineCount,
      movementIds: [],
      alreadyCommitted: true,
    };
  }

  /** The products behind a count's lines, as they are now (tenant-scoped). */
  private async readCountProducts(lines: ReadonlyArray<{ productId: string }>) {
    const productIds = Array.from(new Set(lines.map((l) => l.productId)));
    const products = await this.prisma
      .forTenant()
      .product.findMany({ where: { id: { in: productIds } } });
    return { productIds, products, productMap: new Map(products.map((p) => [p.id, p])) };
  }

  /** The plain commit's refusals: a missing product is a 404 naming the ids, a FAMILY the WS8 400. */
  private refuseUncountableProducts(counted: {
    productIds: string[];
    products: Array<{ id: string; name?: string | null; kind?: string | null }>;
    productMap: Map<string, unknown>;
  }) {
    const missingProductIds = counted.productIds.filter((pid) => !counted.productMap.has(pid));
    if (missingProductIds.length > 0) {
      throw new NotFoundException({
        message: "One or more products could not be found",
        missingProductIds,
      });
    }
    assertSellableLines(counted.products); // WS8
  }

  /**
   * ONE batch of a count commit, its own short tx (SA-767 L-2.2): lock the batch's products (role
   * rank, one statement), read them locked, then per line: SKIP when a movement with this session's
   * reference already exists for the product (an earlier, interrupted run applied it - checked under
   * the product lock, so a resume never applies a line twice), else apply the cost correction and then
   * the adjustment. REPLACE is `counted - the line's expectedQty`, ADD is `counted`, written as an
   * increment with `stockAfter` from the UPDATE's returned row. The whole tx re-runs on
   * 40P01 / 40001 / P2034 / 55P03 / P2028 and every attempt starts from clean state.
   */
  private async commitStockCountBatch(
    batch: StockCountBatchLine[],
    ctx: {
      reference: string;
      effectiveDate: Date;
      notes?: string;
      userId: string;
      impersonatedBy: string | null;
      finishWithSkips: boolean;
      /** A marked reset (R6): a product gone since the pre-read is skipped, and one deactivated too when `skipInactive`. */
      reset?: boolean;
      skipInactive?: boolean;
    },
  ) {
    const { reference } = ctx;
    const productIds = batch.map((l) => l.productId);
    return retryStockTx("inventory.commitStockCountSession", () =>
      this.prisma.tenantTransaction(
        async (tx) => {
          await this.lockProducts(tx, productIds);
          const lockedMap = await this.readLockedStockRows(tx, productIds);

          // Idempotent resume: a movement of this reference for the product means the line is done.
          const done = await tx.stockMovement.findMany({
            where: { reference, productId: { in: productIds } },
            select: { id: true, productId: true, type: true },
          });
          const doneProducts = new Set(done.map((m) => m.productId));
          const movementIds = done
            .filter((m) => m.type === MovementType.ADJUSTMENT)
            .map((m) => m.id);
          const costMovementIds = done
            .filter((m) => m.type === MovementType.COST_BASIS)
            .map((m) => m.id);
          let pending = batch.filter((l) => !doneProducts.has(l.productId));

          // The pre-checks read these products BEFORE the lock; one can have been variant-assigned (become
          // a FAMILY) since. Re-check `kind` on the locked rows (SA-767 n2): it is permanent, so without
          // the flag it is the same coded 400 the pre-check throws (nothing of this batch is written), and
          // with "finish with skips" the line is skipped here and recorded by the caller.
          const skippedFamilies: StockCountSkippedProduct[] = [];
          const familyLines = pending.filter((l) => lockedMap.get(l.productId)?.kind === "FAMILY");
          if (familyLines.length > 0) {
            if (!ctx.finishWithSkips) {
              assertSellableLines(familyLines.map((l) => lockedMap.get(l.productId)!)); // WS8
            }
            for (const l of familyLines) {
              skippedFamilies.push({
                productId: l.productId,
                name: lockedMap.get(l.productId)!.name,
                reason: "PRODUCT_IS_FAMILY",
              });
            }
            pending = pending.filter((l) => !familyLines.includes(l));
          }

          // Row 562 S2b (R6): under the lock a reset also skips a product that vanished since the pre-read (listed as
          // PRODUCT_DELETED) or was deactivated (PRODUCT_INACTIVE); the ordinary count refuses or errors as before.
          if (ctx.reset) {
            const gone = pending.filter((l) => !lockedMap.has(l.productId));
            const off = ctx.skipInactive
              ? new Set(
                  (
                    await tx.product.findMany({
                      where: { id: { in: pending.map((l) => l.productId) } },
                      select: { id: true, isActive: true },
                    })
                  )
                    .filter((r) => r.isActive === false)
                    .map((r) => r.id),
                )
              : new Set<string>();
            for (const l of pending) {
              const locked = lockedMap.get(l.productId);
              if (locked && !off.has(l.productId)) continue;
              skippedFamilies.push({
                productId: l.productId,
                ...(locked ? { name: locked.name } : {}),
                reason: locked ? "PRODUCT_INACTIVE" : "PRODUCT_DELETED",
              });
            }
            const out = new Set([...gone.map((l) => l.productId), ...off]);
            pending = pending.filter((l) => !out.has(l.productId));
          }

          // 1) Cost corrections first — see the ordering note on commitStockCountSession.
          const correctedCosts = new Map<string, Prisma.Decimal>();
          for (const line of pending) {
            if (line.unitCostOverride == null) continue;
            const unitCost = costDecimal(Number(line.unitCostOverride));
            // Present at the pre-tx validation read, gone under the lock: a 404, not a TypeError.
            const locked = lockedMap.get(line.productId);
            if (!locked) throw new NotFoundException("Product not found");
            const movement = await this.setCostBasisInTx(
              tx,
              locked,
              {
                unitCost: Number(line.unitCostOverride),
                notes: `Stock count ${reference}`,
              } as SetCostBasisDto,
              { userId: ctx.userId, impersonatedBy: ctx.impersonatedBy },
              reference,
            );
            costMovementIds.push(movement.id);
            correctedCosts.set(line.productId, unitCost);
          }

          // 2) Then the quantity adjustments, through the SHARED routine so the durable path can never
          //    drift from the legacy one.
          const restockedProductIds: string[] = [];
          const applied = await this.applyStockCountItemsInTx(tx, {
            items: pending.map((l) => ({
              productId: l.productId,
              quantity: Number(l.countedQty),
              mode: l.mode as "REPLACE" | "ADD",
              expectedQty: l.expectedQty,
            })),
            lockedMap,
            reference,
            effectiveDate: ctx.effectiveDate,
            notes: ctx.notes,
            performedById: ctx.userId,
            restockedProductIds,
            correctedCosts,
          });
          movementIds.push(...applied.movementIds);

          return {
            movementIds,
            costMovementIds,
            skipped: applied.skipped,
            restockedProductIds,
            skippedFamilies,
          };
        },
        // One batch is at most COUNT_COMMIT_BATCH lines (a movement create + product update, + a lot on a
        // positive delta, each): well inside this budget, and a stuck batch fails instead of hanging.
        { timeout: 60_000 },
      ),
    );
  }

  // ─── Cost recompute (history-preserving) ────────────────────────────────────

  /**
   * B562 PR-3 (SA-136 §4): check — and on apply, correct — each product's average cost by replaying
   * its movement ledger. **Dry run is the default** (`dryRun` omitted ⇒ true). The apply path writes
   * ONLY the §4 correction: one appended `COST_BASIS` row + `Product.averageCost`, per product whose
   * replayed average differs — no existing movement is ever rewritten. Products whose ledger can't
   * account for their `currentStock` are reported under `gapsDetected` and never written; products
   * with no costful history (no PURCHASE with a unit cost, no manual COST_BASIS) under `noHistory`.
   * Every apply writes an audit row naming the corrections.
   */
  async recomputeCosts(dto: RecomputeCostsDto, performedById: string | null = null) {
    const dryRun = dto.dryRun !== false;
    const where: Prisma.ProductWhereInput = {};
    if (dto.productIds?.length) where.id = { in: dto.productIds };
    const products = await this.prisma.forTenant().product.findMany({
      where,
      select: { id: true, name: true, currentStock: true, averageCost: true, costingMethod: true },
      orderBy: { name: "asc" },
    });

    const results: {
      productId: string;
      name: string;
      gap: number;
      oldAvgCost: number | null;
      newAvgCost: number | null;
      correctionId: string | null;
    }[] = [];
    const noHistory: { productId: string; name: string }[] = [];
    const gapsDetected: { productId: string; name: string; stockDrift: number }[] = [];
    // W-1483: products with a landed-cost charge that has no stock or cost to sit on; listed, never written.
    const landedCostUnplaceable: { productId: string; name: string }[] = [];

    for (const product of products) {
      // One transaction per product to bound lock time on big tenants.
      const replay = dryRun
        ? await this.replayProduct(product, null)
        : await this.prisma.tenantTransaction((tx) =>
            this.replayProduct(product, tx, { trigger: "ENDPOINT", performedById }),
          );

      if (replay.landedCostUnplaceable) {
        landedCostUnplaceable.push({ productId: product.id, name: product.name });
      } else if (replay.gapDetected) {
        gapsDetected.push({
          productId: product.id,
          name: product.name,
          stockDrift: replay.stockDrift,
        });
      } else if (!replay.hasCostfulHistory) {
        noHistory.push({ productId: product.id, name: product.name });
      } else {
        results.push({
          productId: product.id,
          name: product.name,
          gap: replay.stockDrift,
          oldAvgCost: replay.oldAvgCost,
          newAvgCost: replay.newAvgCost,
          correctionId: replay.correctionId,
        });
      }
    }

    const corrected = results.filter((r) => r.correctionId != null);
    if (!dryRun) {
      await this.audit?.log({
        tenantId: this.prisma.getTenantId() ?? null,
        userId: performedById,
        action: "INVENTORY_RECOMPUTE_COSTS_APPLY",
        entityType: "inventory",
        meta: {
          reason: dto.reason ?? null,
          processed: products.length,
          corrections: corrected.map(({ productId, oldAvgCost, newAvgCost, correctionId }) => ({
            productId,
            oldAvgCost,
            newAvgCost,
            correctionId,
          })),
          gapsDetected: gapsDetected.map((g) => g.productId),
          landedCostUnplaceable: landedCostUnplaceable.map((g) => g.productId),
        },
      });
    }

    return {
      dryRun,
      processed: products.length,
      // Products whose average this call corrected (0 on a dry run). Kept as `updated` for the
      // shared RecomputeCostsResult contract.
      updated: corrected.length,
      noHistory,
      gapsDetected,
      landedCostUnplaceable,
      results,
    };
  }

  /** Replay a single product inside an existing transaction (the backdated-write check). */
  // Public: every stock writer that supports an effective date in the past (manual purchase,
  // adjustment, vendor-bill receive at billDate) calls this after its own write, so a backdated row
  // that changes the average gets its dated COST_BASIS correction (SA-136 §4).
  //
  // throwOnGap defaults to true because this call sits mid-transaction inside a live write
  // (recordPurchase/recordAdjustment): if the ledger can't account for currentStock, the whole
  // backdated write must fail loudly and roll back rather than correct the average off a replay that
  // can't be trusted. Vendor-bill receive passes `{ throwOnGap: false }` and flags the one gapped line
  // instead of aborting the bill (vendor-bills.service.ts `receive()`).
  async recomputeProductInTx(
    tx: Prisma.TransactionClient,
    productId: string,
    opts: { throwOnGap?: boolean; trigger?: string; performedById?: string | null } = {},
  ) {
    const product = await tx.product.findFirst({
      where: { id: productId },
      select: { id: true, name: true, currentStock: true, averageCost: true, costingMethod: true },
    });
    if (!product) return null;
    return this.replayProduct(product, tx, { ...opts, throwOnGap: opts.throwOnGap ?? true });
  }

  /**
   * B562 PR-3 (SA-136 §4): a PURE computation over the ledger — movements in accounting order
   * (effectiveAt, createdAt, id) folded with a running (stock, avg):
   * - COST_BASIS (a manual/owner cost basis) ⇒ avg := unitCost
   * - PURCHASE with unitCost ⇒ weighted average update
   * - ADJUSTMENT with unitCost ⇒ weighted forward (qty>0; an unknown average is seeded from the row's own avgCostAfter, W-2014) / exact reverse (qty<0)
   * - everything else (SALE / RETURN / WRITE_OFF / quantity-only) ⇒ quantity only
   *
   * Snapshots are WRITE-ONCE: this never updates an existing row's `avgCostAfter`/`stockAfter` — a
   * row keeps the state after ITS insertion. `gap = currentStock − Σquantity`:
   * - gap ≠ 0 ⇒ the ledger can't explain the counter, the fold ran on a wrong stock balance, and
   *   nothing is written (throw when `throwOnGap`, else report) — the L-207 guard.
   * - gap = 0 and |impliedAvg − averageCost| ≥ 0.0001 — or |impliedAvg − the last row's
   *   avgCostAfter| ≥ 0.0001, the as-of-now snapshot the cost index reads — (with a tx) ⇒ APPEND one COST_BASIS row
   *   (quantity 0, unitCost = avgCostAfter = impliedAvg, stockAfter = the counter, effectiveAt = now,
   *   reference `RECOMPUTE:<trigger>`, notes `old → new`) and set `Product.averageCost`. The
   *   correction is dated when it is made, so prior-period COGS reports do not move.
   *
   * A `RECOMPUTE:` row is this fold's own OUTPUT, never an input: folding it would pin the average
   * at the moment it was written, so any row later inserted with an earlier effectiveAt (the next
   * backdated purchase) would be erased by it and the replay would "correct" the average back to a
   * stale figure. Manual cost-basis rows remain inputs.
   */
  private async replayProduct(
    product: {
      id: string;
      name: string;
      currentStock: Prisma.Decimal;
      averageCost: Prisma.Decimal | null;
      costingMethod: CostingMethod;
    },
    tx: Prisma.TransactionClient | null,
    opts: { throwOnGap?: boolean; trigger?: string; performedById?: string | null } = {},
  ) {
    const client = tx ?? this.prisma.forTenant();
    // B562 (SA-136 §3): accounting order — effectiveAt, then insertion time, then id.
    const movements = await client.stockMovement.findMany({
      where: { productId: product.id },
      orderBy: [{ effectiveAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      select: {
        id: true,
        type: true,
        quantity: true,
        unitCost: true,
        costValue: true,
        reference: true,
        avgCostAfter: true,
      },
    });
    // The as-of-now snapshot the point-in-time cost index reads (the last row in accounting order).
    const tailAvg = movements.length ? movements[movements.length - 1].avgCostAfter : null;

    // STANDARD products keep averageCost frozen — the live recordPurchase path
    // deliberately never moves it (valuation reads standardCost). Replaying the
    // weighted average here would fabricate a bogus correction, so mirror that:
    // carry the existing average forward untouched and never correct it.
    const isStandard = product.costingMethod === CostingMethod.STANDARD;
    // Row 635 (SA-902 MUST 3): the ONE fold, shared with the B562 D2 repair.
    const { stock, avg, hasCostfulHistory, unplaceableAtStock } = foldLedger(movements, {
      isStandard,
      averageCost: product.averageCost,
    });

    const stockDrift = new Prisma.Decimal(product.currentStock).sub(stock);
    const gapDetected = !stockDrift.isZero();
    const oldAvgCost = product.averageCost != null ? Number(product.averageCost) : null;

    if (gapDetected) {
      if (opts.throwOnGap) {
        // Operator-readable message (no internals — bug id, table names, file
        // paths); `code` carries the machine/log-readable detail, matching the
        // UNLINKED_ITEMS/DUPLICATE_VENDOR_BILL structured-conflict shape used
        // elsewhere in this codebase.
        throw new ConflictException({
          code: API_ERROR_CODES.INVENTORY_LEDGER_GAP,
          message:
            `"${product.name}" can't be updated right now — its stock records don't fully ` +
            "explain the quantity currently on hand (this usually happens after past sales). " +
            "Ask an admin to look into this product before backdating a purchase or adjustment " +
            "for it.",
          productId: product.id,
          name: product.name,
          stockDrift: Number(stockDrift),
        });
      }
      return {
        hasCostfulHistory,
        oldAvgCost,
        newAvgCost: null,
        stockDrift: Number(stockDrift),
        gapDetected: true,
        landedCostUnplaceable: false,
        correctionId: null,
      };
    }

    // W-1483 (SA-1540 §3.3): a LANDED_COST row with no stock or no known cost to sit on. The gap check
    // above wins (an untrusted fold is a gap, not a charge problem). Nothing is written. A caller that
    // aborts on a gap (`throwOnGap`) gets the 409; the rest get `landedCostUnplaceable: true` (never `gapDetected`: the stock records do explain the quantity).
    if (unplaceableAtStock != null) {
      if (opts.throwOnGap) {
        throw new ConflictException({
          code: API_ERROR_CODES.LANDED_COST_UNPLACEABLE,
          message:
            `This change would leave "${product.name}" with no stock, or no known cost, under a landed ` +
            "cost charge that is already recorded, so nothing was saved. The change must be dated after " +
            "that charge and after every later stock record.",
          productId: product.id,
          name: product.name,
        });
      }
      return {
        hasCostfulHistory,
        oldAvgCost,
        newAvgCost: null,
        stockDrift: 0,
        gapDetected: false,
        landedCostUnplaceable: true,
        correctionId: null,
      };
    }

    // The ledger explains the counter: the fold is trustworthy. Append the dated correction when the
    // average differs (STANDARD never — its average is frozen by contract) — from
    // `Product.averageCost`, OR from the as-of-now snapshot: a backdated row sorts before rows that
    // were written earlier, so the LAST row in accounting order can hold a stale average even when
    // `averageCost` is right (always, for a purchase-only ledger), and the cost index would read it
    // for the current period. The correction, dated now, is then the row the index reads.
    const differs = (x: Prisma.Decimal | null | undefined) =>
      avg != null && (x == null || avg.sub(x).abs().gte(AVG_CORRECTION_EPSILON));
    const productDrifted = differs(product.averageCost);
    const drifted =
      !isStandard && hasCostfulHistory && avg != null && (productDrifted || differs(tailAvg));
    let correctionId: string | null = null;
    if (tx && drifted && avg != null) {
      const updated = await tx.product.update({
        where: { id: product.id },
        data: { averageCost: avg },
        select: { currentStock: true },
      });
      const correction = await tx.stockMovement.create({
        data: {
          productId: product.id,
          type: MovementType.COST_BASIS,
          quantity: new Prisma.Decimal(0),
          unitCost: avg,
          avgCostAfter: avg,
          stockAfter: updated.currentStock,
          reference: `${REPLAY_CORRECTION_PREFIX}${opts.trigger ?? "ENDPOINT"}`,
          notes: productDrifted
            ? `${product.averageCost != null ? costDecimal(product.averageCost).toString() : "none"} → ${avg.toString()}`
            : `as-of-now snapshot ${tailAvg != null ? costDecimal(tailAvg).toString() : "none"} → ${avg.toString()}`,
          performedById: opts.performedById ?? null,
        },
        select: { id: true },
      });
      correctionId = correction.id;
    }

    return {
      hasCostfulHistory,
      oldAvgCost,
      newAvgCost: avg != null ? Number(avg) : null,
      stockDrift: Number(stockDrift),
      gapDetected: false,
      landedCostUnplaceable: false,
      correctionId,
    };
  }
}
