import { STOCK_TX_OPTIONS, setStockLockTimeout } from "../common/product-locks";
import { assertPoHasNoPostedCharges } from "../inventory/landed-cost-posting";
import { numberYear } from "../common/number-year";
import { assertRefsInTenant } from "../common/assert-refs-in-tenant";
import { retryStockTx } from "../common/tx-retry";
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
  Optional,
} from "@nestjs/common";
import { createReplay } from "../common/create-replay";
import { IdempotencyService } from "../common/idempotency.service";
import { lineReceivedQty } from "./line-received-qty";
import { lockBillRows, lockSupplierCredits } from "./bill-locks";
import {
  billHasPoChargesMessage,
  assertBillCoversCharges,
  assertBillHasNoChargeRows,
  assertBillHasNoLiveCharges,
  billsWithChargeRows,
} from "./bill-charge-guard";
import {
  billPostedUseVoidMessage,
  billCashPaidRefusal,
  isCashBillPayment,
  isPostedBill,
} from "./bill-cash-guard";
import type { CorrectBillPaymentDto } from "./dto/correct-bill-payment.dto";
import {
  billPaymentImpact,
  correctBillPayment,
  loadCashPayment,
  settleBill,
  sharedPaymentGroups,
} from "./supplier-payment-correction";
import { billLinesTotal } from "./bill-lines-total";
import { markTakenOut, takenOutOfStock } from "./bill-taken-out";
import {
  auditBillEvent,
  auditSupplierCreditEvent,
  auditSupplierPayment,
  staffActor,
  type SupplierAuditActor,
} from "./supplier-audit";
import { randomUUID } from "crypto";
import type { AuditRef } from "@routeflow/types";
import { PrismaService } from "../prisma/prisma.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { PlatformConfigService } from "../platform-admin/platform-config.service";
import { AI_SCAN_MAX_TOKENS, firstText } from "../platform-admin/ai-response";
import { Prisma, MovementType, PaymentMethod, PurchaseOrderStatus } from "@prisma/client";
import { costDecimal, reverseAverageCost } from "../inventory/costing";
import {
  boxIntrosOf,
  convertedLotShape,
  inTodaysPieces,
  introsAfter,
  lotShapeWhere,
  packFactor,
  packVoidClosingRows,
  receivedBeforePackError,
  revertPackOf,
  type BoxIntro,
} from "../products/pack-intro-undo";
import {
  applyStockMovements,
  type LockedStock,
  type StockAverage,
  type StockMovementRow,
} from "../inventory/stock-movements";
import {
  BILL_VOID_SHORTFALL_NOTE,
  billReceiptNote,
  billReversalNote,
  pairedReceiptIds,
} from "../inventory/bill-revert";
import { documentStockDate, type DocumentStockDate } from "../inventory/stock-write-date";
import { qtyUsedSinceReceipt } from "../inventory/po-use-since-receipt";
import { assertBillWithinPo, type BillLinePieces } from "./po-bill-match";
import { assertPackSizeKnownOrLog } from "./pack-size-gate";
import { lastBilledPrices, lastBilledUnits } from "./last-bill-units";
import { billLineUnit, roundMoney, toCents } from "@routeflow/pricing";
import {
  billItemData,
  billItemPack,
  NO_IDENTITY,
  type StoredBillItemIdentity,
} from "./bill-item-data";
import {
  assertWholeLotReceive,
  resolveCreateIdentities,
  resolveEditIdentities,
} from "./bill-line-identity";
import { assertMoneyInvariantsOrThrow } from "../common/money-invariants.util";
import { calendarDateFromIso, calendarDayRange, calendarFieldStamp } from "../common/calendar-date";
import { periodBucketOf } from "../regulated/period";
import Anthropic from "@anthropic-ai/sdk";
import sharp from "sharp";
import { buildTokenWeights, composedProductName, matchLine } from "./product-matcher";
import {
  DuplicateMatchService,
  extractSupplierInvoiceNumber,
  normalizeInvoiceNumber,
  type VendorBillDuplicateMatch,
} from "../import/duplicate-match.service";
import { StorageService } from "../storage/storage.service";
import { InventoryService } from "../inventory/inventory.service";
import { PO_BUSY_MESSAGE } from "../inventory/po-send-lock";
import { ProductAliasService, type AliasTarget } from "../import/product-alias.service";
import { matchSupplier } from "../import/supplier-match";
import { hashFile, lineFingerprint } from "./invoice-scan.fingerprint";
import { CheckVendorBillDuplicateDto } from "./dto/check-vendor-bill-duplicate.dto";
import { ReceiveVendorBillDto } from "./dto/receive-vendor-bill.dto";
import { SaveProductMappingDto } from "./dto/save-product-mapping.dto";
import { UpdateVendorBillDto } from "./dto/update-vendor-bill.dto";
import { RecordSupplierPaymentDto } from "./dto/supplier-payment.dto";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { aiKeyRefusedException, aiNotAvailableException } from "../common/ai-key-failure";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { assertSellableLines } from "../products/sellable-lines";
import { tenantSafeParentView } from "../products/product-parent";
import { tenantTimeZone } from "../common/tenant-time-zone";
import { paidInstantOf } from "../common/paid-instant";
import { advisoryXactLock } from "../common/db-locks";
import { loadPoReconciliation } from "./po-reconciliation";

type SameLinesBill = {
  billId: string;
  number: string;
  date: Date | null;
  total: number;
  supplierId: string | null;
};

const SAME_LINES_TIMEOUT_MS = 2000;

/** What clients render when a bill is blocked as a duplicate. */
export interface VendorBillDuplicatePayload {
  billId: string;
  billNumber: string;
  status: string;
  resumable: boolean;
  totalOwed: number;
  billDate: Date | null;
  receivedDate: Date | null;
  supplierName: string | null;
  itemCount: number;
  matchedBy: "number" | "fuzzy" | "lines" | "quantities";
  totalMatches: boolean;
}

/** One uploaded page. `fileName`/`size` are metadata only — the bytes are the document. */
export interface ScanInvoiceFile {
  buffer: Buffer;
  mimeType: string;
  fileName?: string;
  size?: number;
}

/**
 * What happened the last time these exact bytes were uploaded. Returned instead
 * of a fresh extraction so a repeat upload is instant, free, and tells the
 * operator whether the document already became a bill.
 */
export interface PriorScanSummary {
  scanId: string;
  scannedAt: Date;
  status: string;
  vendorBillId: string | null;
  billNumber: string | null;
  supplierInvoiceNumber: string | null;
  total: number | null;
}

/** Extension per accepted upload type — the stored key keeps the original bytes readable. */
/** The bill shape every bill write returns: supplier, lines with their product, newest payment first. */
const BILL_WITH_PAYMENTS_INCLUDE = {
  supplier: { select: { id: true, name: true } },
  items: {
    include: { product: { select: { id: true, name: true, sku: true, unit: true } } },
  },
  payments: { orderBy: { createdAt: "desc" as const } },
};

const SCAN_FILE_EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/heic": "heic",
  "image/heif": "heif",
  "application/pdf": "pdf",
};

const INVOICE_SCAN_STATUSES = ["SCANNED", "POSTED", "DISCARDED", "DUPLICATE"] as const;

/** Promoted columns only — `extractedPayload` is far too large for a list response. */
const INVOICE_SCAN_LIST_SELECT = {
  id: true,
  fileName: true,
  mimeType: true,
  pageCount: true,
  byteSize: true,
  fileKey: true,
  supplierNameRaw: true,
  supplierId: true,
  supplierInvoiceNumber: true,
  invoiceDate: true,
  subtotal: true,
  tax: true,
  total: true,
  lineCount: true,
  status: true,
  vendorBillId: true,
  scannedById: true,
  createdAt: true,
  supplier: { select: { id: true, name: true } },
  vendorBill: { select: { id: true, billNumber: true, status: true } },
} as const;

/** A receipt row `receive()` wrote for a bill, as `revertToDraft` reads it back (B846). */
interface LiveBillReceipt {
  id: string;
  quantity: Prisma.Decimal;
  unitCost: Prisma.Decimal | null;
  effectiveAt: Date;
  supplierId: string | null;
  /** Insertion time (the ledger's tiebreak clock); absent on a synthetic shortfall receipt. */
  createdAt?: Date;
  /** SA-1093: the Boxes answers written after this row: its lot may carry their shape. */
  intros?: BoxIntro[];
}

/** What a bill-stock reversal is for: revert refuses a ledger it cannot explain; void degrades. */
type BillReversalAction = "reverted to draft" | "voided";

/** Lots of one product, as a void's audit row names them (SA-808b lotsLeft, SA-808c lotsUnmatched). */
interface BillLotGroup {
  productId: string;
  name: string;
  lotIds: string[];
  remainingQty: string;
}

/** What the loader found for one product of a bill (SA-808b). */
interface ProductReceipts {
  /** Unpaired receipt rows, oldest first; their total never exceeds what the bill received. */
  rows: LiveBillReceipt[];
  /** Received minus found (> 0 only for a void): stock that has no receipt record. */
  shortfall: Prisma.Decimal;
}

/**
 * L-207: a reversal the ledger cannot explain is refused, never guessed (the tx rolls back).
 * SA-808b: a revert's message names the way out (void), which covers a shortfall only.
 * SA-808c: an excess (posted above received) has no exit here in either mode: the same repair copy,
 * and `ledgerExcess` asks the caller to flag it (a ledger-excess audit row, after the rollback).
 */
const ledgerGap = (
  productId: string,
  name: string,
  detail: string,
  stockDrift = 0,
  action: BillReversalAction = "reverted to draft",
  excess?: { posted: Prisma.Decimal; received: Prisma.Decimal },
) =>
  new ConflictException({
    code: API_ERROR_CODES.INVENTORY_LEDGER_GAP,
    message: excess
      ? `${name}'s stock records show more received than this bill, so it can't be ${action === "voided" ? "voided" : "reverted"} here. We've flagged it for a repair.`
      : `${name}'s stock records for this bill don't match what was received, so it can't go back to draft. Void the bill and enter it again.`,
    detail,
    productId,
    name,
    stockDrift,
    ...(excess
      ? { ledgerExcess: { posted: excess.posted.toString(), received: excess.received.toString() } }
      : {}),
  });

/** W-2214 C3: rows written before the column keep the number only in the notes phrase; show it. */
function withSupplierNumber<
  T extends { supplierInvoiceNumber: string | null; notes: string | null },
>(bill: T): T {
  const stored = bill.supplierInvoiceNumber ?? extractSupplierInvoiceNumber(bill.notes);
  return { ...bill, supplierInvoiceNumber: stored ?? null };
}

/** W-3628: what a received or paid bill still takes; none of them moves stock or money. */
const POSTED_BILL_FIELDS = ["supplierInvoiceNumber", "notes", "dueDate", "termsLabel"] as const;

const billNotEditable = (status: string) =>
  new BadRequestException({
    code: API_ERROR_CODES.BILL_NOT_EDITABLE,
    message:
      status === "VOID"
        ? "A void bill can't be changed."
        : "Lines, costs, tax, supplier and bill date can be changed only on a DRAFT bill. Revert to draft first.",
  });

/** What POST :id/receive answers with, first time or replayed. */
const { supplier, items } = BILL_WITH_PAYMENTS_INCLUDE;
const RECEIVED_BILL_VIEW = { supplier, items };

const alreadyReceived = () =>
  new ConflictException({
    code: API_ERROR_CODES.VENDOR_BILL_ALREADY_RECEIVED,
    message: "Bill already received",
  });

@Injectable()
export class VendorBillsService {
  private readonly logger = new Logger(VendorBillsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly systemConfig: SystemConfigService,
    private readonly platformConfig: PlatformConfigService,
    private readonly duplicateMatch: DuplicateMatchService,
    private readonly storage: StorageService,
    private readonly inventory: InventoryService,
    private readonly productAlias: ProductAliasService,
    @Optional() private readonly idempotency?: IdempotencyService,
  ) {}

  /**
   * A bill line's INVENTORY denomination. Suppliers price lines in whatever
   * unit the invoice prints — usually CASES for boxed goods — while
   * `Product.currentStock` and `Product.averageCost` are contractually per
   * PIECE (@routeflow/pricing `costPerSellingUnit`). A line with
   * `packSize > 1` is a case line: pieces = qty × packSize, per-piece cost =
   * unitCost ÷ packSize. The bill's own money is untouched — `totalOwed`
   * stays Σ qty × unitCost in invoice denomination, matching the printed
   * line totals. Receive, revert and void MUST all convert through this one
   * helper or reversals stop matching receipts.
   */
  private lineInventoryDelta(item: {
    qty: Prisma.Decimal | number | string;
    unitCost: Prisma.Decimal | number | string;
    packSize?: number | null;
    unitLabel?: string | null;
  }): { qty: Prisma.Decimal; unitCost: Prisma.Decimal } {
    const rawQty = new Prisma.Decimal(item.qty as Prisma.Decimal.Value);
    const rawCost = costDecimal(item.unitCost);
    // The one reader of the line's unit: a case and a lot both convert at their own pack.
    const { factor } = billLineUnit(item);
    if (factor > 1) {
      return { qty: rawQty.mul(factor), unitCost: costDecimal(rawCost.div(factor)) };
    }
    return { qty: rawQty, unitCost: rawCost };
  }

  /**
   * A DTO bill line in the PURCHASE ORDER's denomination — pieces and a
   * per-piece cost, via the same lineInventoryDelta receive/revert/void use — so
   * the bill-vs-PO gate and a PO raised from the bill's lines compare like for
   * like. Mirrors create()'s line defaults (qty 1, unitCost/unitPrice, packSize).
   */
  private billLineToPieces(item: any): BillLinePieces & {
    sku: string | null;
    packSize: number | null;
  } {
    const packSize = billItemPack(item);
    const ownQty = new Prisma.Decimal(item.qty || 1);
    const ownUnitCost = new Prisma.Decimal(item.unitCost ?? item.unitPrice ?? 0);
    const { qty, unitCost } = this.lineInventoryDelta({
      qty: ownQty,
      unitCost: ownUnitCost,
      packSize,
    });
    return {
      productId: item.productId || null,
      description: item.description || item.name || "",
      qty,
      unitCost,
      // SA-1207 check X: the PO gate judges the line's money in the unit it was billed in.
      ownQty,
      ownUnitCost,
      sku: item.sku || null,
      packSize: packSize != null && packSize > 0 ? packSize : null,
    };
  }

  /**
   * Two requests racing for the same PO (the bill link is unique) or the same next
   * PO number lose on a unique constraint — surface that as a retryable 409 instead
   * of a 500. Anything else passes through untouched.
   */
  private translateLinkRace(e: unknown, linking: boolean): unknown {
    if (linking && e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      return new ConflictException({
        code: API_ERROR_CODES.PO_LINK_CONFLICT,
        message:
          "Another bill or purchase order was created at the same moment — please try again.",
      });
    }
    return e;
  }

  /**
   * Link a new bill to an EXISTING purchase order (units/PO step 7). The PO must
   * exist in the tenant, be open, belong to the bill's supplier and not already
   * have a bill (one bill per PO), and the bill may not exceed it — see
   * po-bill-match.ts. Returns the PO id to store on the bill.
   */
  private async linkExistingPurchaseOrder(
    tx: Prisma.TransactionClient,
    purchaseOrderId: string,
    supplierId: string | null,
    items: any[],
  ): Promise<string> {
    // W-1477 S2b (R-513 MEDIUM-2): the PO row lock cancel takes (InventoryService.lockPurchaseOrder), taken BEFORE
    // the read, so a cancel and a link serialize: either the link sees CANCELLED, or the cancel sees this bill.
    await setStockLockTimeout(tx);
    await tx.$executeRaw`SELECT id FROM "PurchaseOrder" WHERE id = ${purchaseOrderId} AND "tenantId" = ${this.prisma.getTenantId()} FOR UPDATE`;
    const po = await tx.purchaseOrder.findUnique({
      where: { id: purchaseOrderId },
      include: { items: true },
    });
    if (!po) throw new NotFoundException("Purchase order not found");
    if (po.status === "CLOSED") {
      throw new BadRequestException(
        `Purchase order ${po.poNumber} is closed — it can't be billed.`,
      );
    }
    if (po.status === PurchaseOrderStatus.CANCELLED) {
      throw new BadRequestException(
        `Purchase order ${po.poNumber} was cancelled — it can't be billed.`,
      );
    }
    if (supplierId && po.supplierId !== supplierId) {
      throw new BadRequestException(
        `Purchase order ${po.poNumber} belongs to a different supplier than this bill.`,
      );
    }
    const already = await tx.vendorBill.findFirst({
      where: { purchaseOrderId: po.id, status: { not: "VOID" as any } },
      select: { billNumber: true },
    });
    if (already) {
      throw new ConflictException({
        code: API_ERROR_CODES.PO_ALREADY_BILLED,
        message: `Purchase order ${po.poNumber} already has bill ${already.billNumber}.`,
      });
    }
    assertBillWithinPo(
      po.poNumber,
      po.items,
      items.map((i) => this.billLineToPieces(i)),
    );
    return po.id;
  }

  /**
   * B285: serialise every writer of ONE bill's receipt (receive, revertToDraft, voidBill). Their
   * guards and plans are computed from a read taken OUTSIDE the transaction, so two concurrent
   * writers both passed them and both posted (a double receive doubled the stock; a revert racing
   * a top-up left stock counted twice). Lock the bill row, then refuse, readably, if the receipt
   * state the caller planned from is no longer the bill's.
   */
  private async lockBillAndAssertReceiptState(
    tx: Prisma.TransactionClient,
    bill: {
      id: string;
      status: string;
      receivedDate: Date | null;
      totalPaid?: unknown;
      totalOwed?: unknown;
      items: { id: string; qtyReceived: Prisma.Decimal | null }[];
    },
    // B288: void, revert and delete pass true — the refusal is the first statement under the lock.
    refuseCashPayments = false,
  ) {
    await lockBillRows(tx, this.prisma.getTenantId(), [bill.id]);
    if (refuseCashPayments) await this.refuseBillWithCash(tx, bill.id);
    const fresh = await tx.vendorBill.findUnique({
      where: { id: bill.id },
      select: {
        status: true,
        receivedDate: true,
        totalPaid: true,
        totalOwed: true,
        items: { select: { id: true, qtyReceived: true } },
      },
    });
    // The fingerprint of everything a bill writer plans from: status, receipt state, the money
    // columns (a void or edit writes totalPaid/totalOwed back from its pre-tx read), and the lines.
    const num = (v: unknown) => String(Number(v ?? 0));
    const state = (b: {
      status: string;
      receivedDate: Date | null;
      totalPaid?: unknown;
      totalOwed?: unknown;
      items: { id: string; qtyReceived: Prisma.Decimal | null }[];
    }) =>
      JSON.stringify([
        b.status,
        b.receivedDate?.getTime() ?? null,
        num(b.totalPaid),
        num(b.totalOwed),
        (b.items ?? [])
          .map((i) => [i.id, i.qtyReceived == null ? null : String(i.qtyReceived)])
          .sort(),
      ]);
    if (!fresh || state(fresh) !== state(bill)) {
      throw new ConflictException({
        code: API_ERROR_CODES.BILL_STATE_CHANGED,
        message:
          "This bill was just changed by someone else (received, reverted, voided, paid or edited) — reload it and try again.",
      });
    }
  }

  /**
   * B288 (SA-814 R5-3): 409 BILL_HAS_PAYMENTS when CASH payments sit on the bill. Read under the bill row
   * lock, so a payment that committed after the caller's pre-tx read still counts. Void, revert-to-draft
   * and delete used to keep (void, revert) or destroy (delete) that money; the way out is
   * movePaymentToSupplierCredit.
   */
  private async refuseBillWithCash(tx: any, billId: string) {
    const payments = await tx.billPayment.findMany({
      where: {
        vendorBillId: billId,
        supplierCreditId: null,
        method: { not: PaymentMethod.CREDIT_NOTE },
      },
      select: { amount: true, method: true, supplierCreditId: true },
    });
    const refusal = billCashPaidRefusal(payments ?? []);
    if (refusal) throw new ConflictException(refusal);
  }

  private productIdsOf(items: { productId: string | null }[]): string[] {
    return items.flatMap((i) => (i.productId ? [i.productId] : []));
  }

  /**
   * B844: the next BILL-YYYY-NNNN, read INSIDE the creating transaction under the per-tenant
   * `vendor-bill-number` lock (transaction-scoped, released at commit), so two concurrent creates take the
   * number one after the other and the second sees the first one's committed bill. Read outside, both read
   * the same last number and the second insert failed on @@unique([tenantId, billNumber]).
   */
  private async nextBillNumber(tx: Prisma.TransactionClient) {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) throw new Error("vendor bill number: no tenant in context");
    await advisoryXactLock(tx, "vendor-bill-number", tenantId);
    const year = await numberYear(tx, tenantId);
    const prefix = `BILL-${year}-`;
    const last = await tx.vendorBill.findFirst({
      where: { billNumber: { startsWith: prefix } },
      orderBy: { billNumber: "desc" },
    });
    const seq = last ? parseInt(last.billNumber.split("-")[2], 10) + 1 : 1;
    return `${prefix}${String(seq).padStart(4, "0")}`;
  }

  /**
   * B1236: every line's productId must be a product of the caller's own catalog. One scoped read for
   * the set of ids; any id it does not return is refused (404 naming them) before a bill row is written.
   */
  private async assertLineProductsInCatalog(items: any[] | undefined | null) {
    if (!Array.isArray(items)) return;
    const ids = [...new Set(items.map((i) => i?.productId).filter(Boolean))] as string[];
    if (ids.length === 0) return;
    const found = await this.prisma.forTenant().product.findMany({
      where: { id: { in: ids } },
      select: { id: true },
    });
    const have = new Set(found.map((p) => p.id));
    const missing = ids.filter((id) => !have.has(id));
    if (missing.length > 0) {
      throw new NotFoundException({
        message: "Product not found",
        missingProductIds: missing,
      });
    }
  }

  /** W-2213: the unit this supplier last billed each product in (received, non-void, non-lot lines). */
  lastBilledUnits(supplierId: string, productIds: string[]) {
    return lastBilledUnits(this.prisma, supplierId, productIds);
  }

  lastBilledPrices(supplierId: string) {
    return lastBilledPrices(this.prisma, supplierId);
  }

  // `notDuplicateOf` is for batch import only: bills a person said this one is not. Passing it (even
  // empty) also frees the row's key once the bill it made is deleted or voided. `lookAround`: where to look
  // for a duplicate, in that order, instead of the bill's day (an undated row).
  async create(
    dto: any,
    performedById?: string,
    idempotencyKey?: string,
    lookAround?: Array<Date | null>,
    notDuplicateOf?: string[],
  ) {
    const billInclude = {
      supplier: { select: { id: true, name: true } },
      items: {
        include: { product: { select: { id: true, name: true, sku: true, unit: true } } },
      },
      purchaseOrder: { select: { id: true, poNumber: true, status: true } },
    };
    // W-3053: the lines at the costs the last prices replaced, when one of them differs.
    const filled = dto.items?.some((i: any) => (i.fillCost ?? i.unitCost) !== i.unitCost);
    const was = filled && dto.items.map((i: any) => ({ ...i, unitCost: i.fillCost ?? i.unitCost }));
    const named = async (bill: any) => {
      if (dto.allowDuplicate || notDuplicateOf || !dto.items?.length) return bill;
      const own = await this.withLookalike(bill);
      return own.looksLike || !was ? own : this.withLookalike(bill, was);
    };
    // W-3004: a replay answers first, before any check the first try's own bill would trip.
    const replay = createReplay({
      prisma: this.prisma,
      idempotency: this.idempotency,
      key: idempotencyKey,
      scope: "vendorBillCreate",
      body: dto,
      stillThere:
        notDuplicateOf &&
        ((tx, id) => tx.vendorBill.count({ where: { id, status: { not: "VOID" } } })),
      conflict: {
        code: API_ERROR_CODES.VENDOR_BILL_KEY_CONFLICT,
        idField: "savedBillId",
        message:
          "Your first try was saved as a supplier bill, so these changes were not saved. Open the saved bill to make them.",
      },
      gone: {
        code: API_ERROR_CODES.VENDOR_BILL_REPLAY_TARGET_REMOVED,
        message:
          "The bill saved from your first try has since been deleted or voided. Start a new bill to enter it again.",
      },
      load: async (id) => {
        const bill = await this.prisma
          .forTenant()
          .vendorBill.findUnique({ where: { id }, include: billInclude });
        return bill && bill.status !== "VOID" ? named(bill) : null;
      },
    });
    const saved = await replay.before();
    if (saved) return saved;

    // #2488: the literal calendar day, refused (400 naming the field) before any read or write.
    const dueDate = dto.dueDate ? calendarFieldStamp(dto.dueDate, "dueDate") : null;
    // supplierId is required when creating manually from the UI, but optional for import-created bills
    if (dto.requireSupplier !== false) {
      if (!dto.supplierId || typeof dto.supplierId !== "string" || dto.supplierId.trim() === "") {
        throw new BadRequestException("Please select a supplier before creating the bill.");
      }
    }
    const supplierId = dto.supplierId && dto.supplierId.trim() ? dto.supplierId.trim() : null;
    await assertRefsInTenant(this.prisma, { supplierIds: [supplierId] });
    await this.assertLineProductsInCatalog(dto.items);
    // M3: the server proves each split group and mints its id; the client sends only an ordinal.
    const identities = await resolveCreateIdentities(this.prisma, dto.items);

    // Calculate totalOwed from line items if provided, otherwise use dto.totalOwed
    let preTaxOwed = dto.totalOwed ?? 0;
    if (dto.items && Array.isArray(dto.items) && dto.items.length > 0) {
      preTaxOwed = billLinesTotal(dto.items);
    }
    const billTaxAmount = Number(dto.taxAmount) || 0;
    // Sales tax on the supplier invoice is owed too (the scan flow passes it as
    // taxAmount — line items only carry the pre-tax unit costs). totalOwed is a
    // monetary write, so round it.
    const totalOwed = roundMoney(preTaxOwed + billTaxAmount);

    // B451 gap 4: VendorBillItemDto.qty/unitCost/unitPrice now carry @Min(0),
    // but this method also accepts an internal caller's raw `dto.totalOwed`/
    // `dto.items` bypassing that DTO (see class comment) — the shared guard
    // covers both paths.
    assertMoneyInvariantsOrThrow({ subtotal: preTaxOwed, tax: billTaxAmount, total: totalOwed });

    // units/PO step 7 — a bill may link to an existing PO OR raise a new draft PO
    // from its own lines (the scan flow), never both. A raised PO needs a supplier
    // and every line mapped to a product: a PO line without a product can't exist.
    const wantsPurchaseOrder = dto.createPurchaseOrder === true;
    if (wantsPurchaseOrder && dto.purchaseOrderId) {
      throw new BadRequestException(
        "Choose an existing purchase order or raise a new one from this bill, not both.",
      );
    }
    if (wantsPurchaseOrder) {
      if (!supplierId) {
        throw new BadRequestException("Select a supplier before raising a purchase order.");
      }
      const lines: any[] = Array.isArray(dto.items) ? dto.items : [];
      if (lines.length === 0 || lines.some((i) => !i.productId)) {
        throw new BadRequestException(
          "Map every line to a product before raising a purchase order from this bill.",
        );
      }
      // B743: the raised PO's qtyOrdered/unitCost are taken DIRECTLY from
      // billLineToPieces's output and become the authoritative stock-mover
      // for this bill (receive() skips a PO-linked bill entirely) — so an
      // ambiguous pack here must be caught before the PO is ever raised,
      // not later at some unrelated PO receive screen.
      const products = await this.prisma.forTenant().product.findMany({
        where: { id: { in: [...new Set(lines.map((i) => i.productId))] } },
        select: {
          id: true,
          name: true,
          unitsPerBox: true,
          units: { select: { factorToBase: true } },
        },
      });
      const productsById = new Map(products.map((p) => [p.id, p]));
      assertPackSizeKnownOrLog(
        this.logger,
        this.prisma.getTenantId(),
        lines.map((item, lineIndex) => ({
          id: null,
          lineIndex,
          description: item.description || item.name || "",
          productId: item.productId,
          packSize: item.packSize,
          unitLabel: identities[lineIndex].unitLabel,
          qty: Number(item.qty ?? 1),
          unitCost: Number(item.unitCost ?? item.unitPrice ?? 0),
          product: productsById.get(item.productId),
        })),
        !!dto.acknowledgePackSizeUnknown,
        { path: "raise-po", billId: null, billNumber: null },
      );
    }

    if (dto.purchaseOrderId && !supplierId) {
      // requireSupplier:false callers (internal imports) skip the supplier check above —
      // linking a PO without knowing the bill's supplier would skip the PO/supplier match.
      throw new BadRequestException("Select the supplier before linking a purchase order.");
    }
    if (dto.purchaseOrderId && (!Array.isArray(dto.items) || dto.items.length === 0)) {
      throw new BadRequestException("A bill linked to a purchase order needs at least one line.");
    }

    const supplierInvoiceNumber = this.resolveSupplierInvoiceNumber(dto);
    const billDate = this.parseDate(dto.billDate);

    // Re-scanning the same supplier invoice must not create a second bill (and
    // a second restock). Only checkable when the document is identifiable —
    // otherwise every plausible bill would be blocked.
    if (!dto.allowDuplicate && (supplierInvoiceNumber || (supplierId && billDate))) {
      let match: VendorBillDuplicateMatch | null = null;
      // W-3478: batch import once left the tax out, so its earlier bill can hold the lines alone.
      for (const total of new Set([totalOwed, notDuplicateOf ? preTaxOwed : totalOwed])) {
        for (const issueDate of lookAround ?? [billDate]) {
          match ??= await this.duplicateMatch.findVendorBillDuplicate({
            supplierId,
            number: supplierInvoiceNumber,
            total,
            linesTotal: notDuplicateOf && preTaxOwed,
            issueDate,
            excludeId: notDuplicateOf,
          });
        }
      }
      // A number match is document identity; a fuzzy match (supplier + date +
      // total, no number) is only a hint for a human — two separate same-day
      // deliveries from one supplier for the same amount are legitimate and must
      // stay enterable. `checkDuplicate` still reports the fuzzy hit so a client
      // can warn before the operator commits.
      if (match?.matchedBy === "number") {
        // A twin with this key may have saved it since `before()`: its bill is the answer.
        const twin = await replay.before();
        if (twin) return twin;
        const duplicate = await this.toDuplicatePayload(match);
        throw new ConflictException({
          code: API_ERROR_CODES.DUPLICATE_VENDOR_BILL,
          message: this.duplicateMessage(supplierInvoiceNumber, match),
          duplicate,
        });
      }
    }

    if (!dto.allowDuplicate) {
      // A batch row is compared without its tax, as before W-3478: a repeat order asks nothing new.
      const compared = notDuplicateOf ? preTaxOwed : totalOwed;
      // W-3053: a filled bill stops only for one of its own day: as sent, then at the costs the last prices replaced.
      const day = was && calendarDateFromIso(billDate);
      const onBill = day ? { billDate: calendarDayRange(day, day) } : undefined;
      await this.assertNoPostedLineMatch(dto, compared, supplierId, notDuplicateOf, onBill);
      if (was) {
        const total = roundMoney(billLinesTotal(was) + billTaxAmount);
        const old = { ...dto, items: was };
        await this.assertNoPostedLineMatch(old, total, supplierId, undefined, onBill, true);
      }
    }

    // Wrapped in a transaction (not the plain forTenant() write this used to
    // be) so a fresh bill can auto-apply the supplier's available on-account
    // credit in the same atomic step — see applySupplierCreditToBill.
    const writeBill = async (tx: Prisma.TransactionClient) => {
      // The linked PO is what MOVES STOCK (send → receive); the bill is money
      // only. Created/validated in this same transaction so the two documents
      // exist together or not at all.
      let purchaseOrderId: string | null = null;
      if (wantsPurchaseOrder) {
        const po = await this.inventory.createDraftPurchaseOrderInTx(tx, {
          supplierId: supplierId!,
          notes: supplierInvoiceNumber && `Supplier invoice #${supplierInvoiceNumber}`,
          lines: (dto.items as any[]).map((i, n) => {
            const l = this.billLineToPieces(i);
            return {
              ...identities[n],
              productId: l.productId!,
              qtyOrdered: new Prisma.Decimal(l.qty),
              unitCost: new Prisma.Decimal(l.unitCost),
              // the bill line's own exact total (cases x case cost), not pieces x the 4 dp per-piece cost.
              // `qty || 1` is the bill's OWN rule for a missing/zero qty (totalOwed above, the stored line
              // and billLineToPieces all read it that way), so the PO line and the bill line agree.
              totalCost: roundMoney(
                new Prisma.Decimal(i.qty || 1)
                  .mul(new Prisma.Decimal(i.unitCost ?? i.unitPrice ?? 0))
                  .toNumber(),
              ),
              sku: l.sku,
              packSize: l.packSize,
            };
          }),
        });
        purchaseOrderId = po.id;
      } else if (dto.purchaseOrderId) {
        purchaseOrderId = await this.linkExistingPurchaseOrder(
          tx,
          dto.purchaseOrderId,
          supplierId,
          Array.isArray(dto.items) ? dto.items : [],
        );
      }

      const billNumber = await this.nextBillNumber(tx);
      const created = await tx.vendorBill.create({
        data: {
          billNumber,
          ...(supplierId ? { supplierId } : {}),
          ...(purchaseOrderId ? { purchaseOrderId } : {}),
          status: "DRAFT",
          totalOwed,
          ...(supplierInvoiceNumber ? { supplierInvoiceNumber } : {}),
          // Kept alongside totalOwed (which already includes the tax) so an edit
          // recomputing totals from line items can no longer silently drop them.
          taxAmount: this.moneyOrNull(dto.taxAmount),
          subtotal: this.moneyOrNull(dto.subtotal),
          billDate,
          dueDate,
          // Persisted verbatim, never recomputed here — bills have no
          // due-date-computation machinery server side (see schema comment).
          termsLabel: dto.termsLabel ?? null,
          notes: dto.notes,
          items:
            dto.items && dto.items.length > 0
              ? {
                  createMany: {
                    data: dto.items.map((item: any, n: number) =>
                      billItemData(item, this.prisma.getTenantId(), identities[n]),
                    ),
                  },
                }
              : undefined,
        },
        include: billInclude,
      });

      // B710: the scan is claimed in THIS transaction, so a second post of one scan is refused
      // (409) and rolls back its bill, PO and credit draws instead of writing a second restock.
      if (dto.scanId) await this.claimScanInTx(tx, dto.scanId, created.id);

      if (!supplierId) return created;
      return this.applySupplierCreditToBill(tx, created, billInclude, staffActor(performedById));
    };
    // The key commits with the bill, its PO, the scan claim and the credit draw.
    const saveBill = (tx: Prisma.TransactionClient) => replay.inTx(tx, () => writeBill(tx));
    // W-2427: a bill linked to an existing PO locks that PO's row, so a held row is retried like the other PO writers
    // (3 attempts, the 15 s budget: Prisma's 5 s default equals the lock timeout). The body touches only `tx`, so a
    // re-run takes a fresh snapshot. A bill with no PO stays one attempt, as before.
    const bill = await (
      dto.purchaseOrderId
        ? retryStockTx(
            "vendorBills.createLinked",
            () => this.prisma.tenantTransaction(saveBill, STOCK_TX_OPTIONS),
            { busyMessage: PO_BUSY_MESSAGE },
          )
        : this.prisma.tenantTransaction(saveBill)
    ).catch((e: unknown) => {
      throw this.translateLinkRace(e, wantsPurchaseOrder || !!dto.purchaseOrderId);
    });

    return "twin" in bill ? replay.replay(bill.twin) : named(bill);
  }

  /** W-3053: a draft entered by hand names the scanned bill whose paper has its (or `was`) numbers. A failed look: none. */
  private async withLookalike<T extends Record<string, any>>(bill: T, was?: any[]): Promise<T> {
    try {
      const total = was ? billLinesTotal(was) + Number(bill.taxAmount ?? 0) : bill.totalOwed;
      const print = lineFingerprint(was ?? bill.items, Number(total));
      if (bill.status !== "DRAFT" || !bill.supplierId || !print) return bill;
      const own = { where: { vendorBillId: bill.id } };
      const ids: string[] = bill.items.map((i: any) => i.productId); // other products: other paper
      const has = (productId: string | null) => ({ items: { some: { productId } } });
      const only = { items: { every: { productId: { in: ids } } } };
      if (await this.prisma.forTenant().invoiceScan.count(own)) return bill;
      const scan = await this.duplicateMatch.findScanDuplicate({
        lineFingerprint: print,
        supplierId: bill.supplierId,
        onBill: ids.every(Boolean) ? { OR: [has(null), { AND: [only, ...ids.map(has)] }] } : {},
      });
      const like = scan && (await this.vendorBillMatchById(scan.vendorBillId!, 0));
      if (!like) return bill;
      const { id, billNumber, billDate, totalOwed } = like;
      return {
        ...bill,
        looksLike: { id, billNumber, billDate, totalOwed, costsDiffer: was && true },
      };
    } catch {
      return bill;
    }
  }

  /**
   * Auto-apply a supplier's available on-account credit (`SupplierCredit`,
   * created by `recordSupplierPayment` when a payment overshoots what was
   * owed) to a bill the moment it's created — and again when a DRAFT bill is
   * edited, after `update()` has handed the previous draws back — oldest credit
   * first, never drawing more than the bill still owes. Each draw is its own
   * `BillPayment`
   * carrying `supplierCreditId` (method CREDIT_NOTE, `reference` tagged
   * `SUPPLIER_CREDIT-<id8>` for humans; the ID column is what code matches on)
   * inside the SAME transaction the bill was created in, so the bill can never
   * be observed with unapplied credit sitting next to it. A bill with no
   * supplier, no owed amount, or a supplier with no credit is returned
   * untouched.
   *
   * Only `totalPaid` moves — the bill STAYS DRAFT. Flipping a never-received
   * bill to PAID/PARTIAL here would lock it out of its whole draft lifecycle:
   * `update()` refuses a non-DRAFT bill, `revertToDraft()` refuses PAID (and
   * refuses PARTIAL with no `receivedDate`), `delete()`/`bulkDelete()` refuse
   * anything but DRAFT/VOID, and `findAll`'s needsMapping queue is scoped to
   * DRAFT — so a mis-scanned bill for a supplier holding any credit would be
   * uneditable, undeletable and invisible to product mapping. Paid-ness is
   * arithmetic (`totalOwed − totalPaid`) everywhere that matters (landmine 1);
   * status is the receipt lifecycle and stays that.
   */
  private async applySupplierCreditToBill(
    tx: any,
    bill: any,
    include: Record<string, unknown>,
    actor: SupplierAuditActor,
  ) {
    // Credit is held per supplier, and `supplierId` is optional on a bill —
    // querying it as null would be a Prisma validation error, not an empty set.
    if (!bill.supplierId) return bill;
    // Arithmetic, never status (landmine 1) — and against what the bill STILL
    // owes, not its gross total: on the edit path the row can already carry
    // payments, and credit must never be drawn past the outstanding balance.
    const alreadyPaid = Number(bill.totalPaid ?? 0);
    const owedRemaining = roundMoney(Number(bill.totalOwed) - alreadyPaid);
    if (!(owedRemaining > 0.001)) return bill;

    // B291: lock the supplier's credits (sorted) BEFORE reading them, so a concurrent bill on the
    // same supplier waits and then reads the balance this one left, not the one it started from.
    await lockSupplierCredits(tx, this.prisma.getTenantId(), { supplierIds: [bill.supplierId] });
    const credits = await tx.supplierCredit.findMany({
      where: { supplierId: bill.supplierId, balance: { gt: 0 } },
      orderBy: { receivedAt: "asc" },
    });
    if (credits.length === 0) return bill;

    let remaining = owedRemaining;
    let applied = 0;
    for (const credit of credits) {
      if (remaining <= 0.001) break;
      const creditBalance = Number(credit.balance);
      const draw = roundMoney(Math.min(creditBalance, remaining));
      if (draw <= 0.001) continue;

      const drawRow = await tx.billPayment.create({
        data: {
          vendorBillId: bill.id,
          amount: draw,
          method: PaymentMethod.CREDIT_NOTE,
          supplierCreditId: credit.id,
          reference: `SUPPLIER_CREDIT-${credit.id.slice(0, 8)}`,
          notes: `Paid ${roundMoney(draw).toFixed(2)} from account credit`,
        },
      });
      await tx.supplierCredit.update({
        where: { id: credit.id },
        // Relative, never the absolute `creditBalance - draw` read above: the draw is applied to
        // whatever the row holds now (B291).
        data: { balance: { decrement: draw } },
      });
      // W-1504 R8: the balance was read under the credit lock above, so before/after are exact.
      await auditSupplierCreditEvent(tx, {
        tenantId: this.prisma.getTenantId(),
        action: "supplier-credit.applied",
        creditId: credit.id,
        actor,
        balanceBefore: creditBalance,
        balanceAfter: roundMoney(creditBalance - draw),
        refs: [
          { type: "VendorBill", id: bill.id, label: bill.billNumber },
          { type: "BillPayment", id: drawRow.id },
        ],
      });

      remaining = roundMoney(remaining - draw);
      applied = roundMoney(applied + draw);
    }

    if (applied <= 0.001) return bill;

    // totalPaid only — status is deliberately untouched (see the note above).
    return tx.vendorBill.update({
      where: { id: bill.id },
      data: { totalPaid: roundMoney(alreadyPaid + applied) },
      include,
    });
  }

  /**
   * Hand back on-account credit a bill drew, when that bill is voided or
   * deleted. A draw is a `BillPayment` carrying `supplierCreditId`; voiding or
   * deleting the bill makes the draw meaningless, and without this the
   * supplier's prepaid money would simply vanish — `getSupplierStatement`
   * excludes VOID bills entirely, so neither the bill, the draw, nor the
   * credit balance would show it any more.
   *
   * Idempotent by construction: each refunded draw row is deleted as it is
   * refunded, so voiding a bill and later deleting it cannot refund twice. A
   * credit is never pushed above the `amount` that created it. Returns the
   * total handed back so the caller can correct the bill's `totalPaid`.
   */
  private async refundDrawnSupplierCredits(
    tx: any,
    vendorBillId: string,
    actor: SupplierAuditActor,
  ): Promise<number> {
    const draws = await tx.billPayment.findMany({
      where: { vendorBillId, supplierCreditId: { not: null } },
    });
    if (!draws || draws.length === 0) return 0;

    // B291: lock every credit these draws came from (sorted) before reading its balance.
    await lockSupplierCredits(tx, this.prisma.getTenantId(), {
      creditIds: draws.map((d: any) => d.supplierCreditId),
    });

    let refunded = 0;
    for (const draw of draws) {
      const credit = await tx.supplierCredit.findUnique({ where: { id: draw.supplierCreditId } });
      if (!credit) continue;
      // Relative write: add back the draw, clamped so the balance never passes the amount that
      // created the credit (the clamp is read under the row lock, so it cannot go stale).
      const give = roundMoney(
        Math.min(Number(draw.amount), Number(credit.amount) - Number(credit.balance)),
      );
      if (give > 0) {
        await tx.supplierCredit.update({
          where: { id: credit.id },
          data: { balance: { increment: give } },
        });
      }
      // W-1504 R8: one row per draw handed back; a clamped give shows as the smaller move.
      await auditSupplierCreditEvent(tx, {
        tenantId: this.prisma.getTenantId(),
        action: "supplier-credit.refunded",
        creditId: credit.id,
        actor,
        balanceBefore: Number(credit.balance),
        balanceAfter: roundMoney(Number(credit.balance) + Math.max(give, 0)),
        refs: [
          { type: "VendorBill", id: vendorBillId },
          { type: "BillPayment", id: draw.id },
        ],
      });
      refunded = roundMoney(refunded + Number(draw.amount));
    }

    await tx.billPayment.deleteMany({ where: { id: { in: draws.map((d: any) => d.id) } } });
    return refunded;
  }

  /** Round every monetary write; absent stays absent rather than becoming 0. */
  private moneyOrNull(value: unknown): Prisma.Decimal | null {
    if (value === null || value === undefined || value === "") return null;
    const n = Number(value);
    return Number.isFinite(n) ? new Prisma.Decimal(roundMoney(n)) : null;
  }

  /**
   * Block a bill whose line numbers exactly repeat a scan that was already
   * posted. This is the layer that covers documents whose printed invoice
   * number was never legible — the number guard above can say nothing about
   * them, and until now nothing else could either.
   *
   * Identity-grade, so it is allowed to block: the same quantities at the same
   * unit costs summing to the same total is the same document. A VOID or
   * deleted bill never blocks — voiding is how an operator undoes a bad post.
   */
  private async assertNoPostedLineMatch(
    dto: any,
    totalOwed: number,
    supplierId: string | null,
    notDuplicateOf?: string[],
    onBill?: Prisma.VendorBillWhereInput,
    costsDiffer?: boolean,
  ): Promise<void> {
    const fingerprint = await this.resolveLineFingerprint(dto, totalOwed);
    if (!fingerprint) return;

    const priorScan = await this.duplicateMatch.findScanDuplicate({
      lineFingerprint: fingerprint,
      supplierId,
      excludeBillIds: notDuplicateOf,
      onBill,
    });
    if (
      !priorScan ||
      priorScan.matchedBy !== "lines" ||
      priorScan.status !== "POSTED" ||
      !priorScan.vendorBillId ||
      priorScan.id === dto.scanId
    ) {
      return;
    }

    const match = await this.vendorBillMatchById(priorScan.vendorBillId, totalOwed);
    if (!match) return;
    if (costsDiffer) match.matchedBy = "quantities";
    throw new ConflictException({
      code: API_ERROR_CODES.DUPLICATE_VENDOR_BILL,
      message: this.duplicateMessage(priorScan.supplierInvoiceNumber, match),
      duplicate: await this.toDuplicatePayload(match),
    });
  }

  /**
   * A scan's own stored fingerprint when the bill came from one, so two scans
   * of the same paper are compared on values computed identically at scan time.
   * Hand-keyed bills fall back to the lines in front of us — best-effort, since
   * a typed total includes tax the scan may have recorded separately.
   */
  private async resolveLineFingerprint(dto: any, totalOwed: number): Promise<string | null> {
    if (dto.scanId) {
      const scan = await this.prisma
        .forTenant()
        .invoiceScan.findFirst({
          where: { id: dto.scanId },
          select: { lineFingerprint: true },
        })
        .catch(() => null);
      if (scan?.lineFingerprint) return scan.lineFingerprint;
    }
    const lines = (dto.items ?? []).map((item: any) => ({
      qty: item.qty ?? 1,
      unitCost: item.unitCost ?? item.unitPrice ?? 0,
    }));
    return lineFingerprint(lines, totalOwed);
  }

  /** The bill behind a posted scan, as the duplicate matcher would report it. */
  private async vendorBillMatchById(
    billId: string,
    total: number,
  ): Promise<VendorBillDuplicateMatch | null> {
    const bill = await this.prisma.forTenant().vendorBill.findFirst({
      where: { id: billId },
      select: {
        id: true,
        billNumber: true,
        status: true,
        totalOwed: true,
        billDate: true,
        receivedDate: true,
        supplierId: true,
        _count: { select: { items: true } },
      },
    });
    if (!bill || bill.status === "VOID") return null;
    const totalOwed = Number(bill.totalOwed);
    return {
      id: bill.id,
      billNumber: bill.billNumber,
      status: bill.status,
      totalOwed,
      billDate: bill.billDate ?? null,
      receivedDate: bill.receivedDate ?? null,
      supplierId: bill.supplierId ?? null,
      itemCount: bill._count.items,
      matchedBy: "lines",
      totalMatches: Math.abs(totalOwed - total) <= 0.005,
    };
  }

  /**
   * B710: close the loop from bill back to the scan it came from, inside the bill's own
   * transaction, as a guarded claim. A scan backs at most one live bill: it is claimable while
   * not yet POSTED, or once the bill it posted was deleted (the link is nulled) or VOIDed, since
   * voiding is how an operator undoes a bad post. Each claim is a conditional `updateMany`, so two
   * concurrent posts serialize on the row and the loser matches nothing: a 409 that rolls its
   * whole transaction back. A bad or foreign scanId still never fails a bill: the tenant-scoped
   * lookup finds nothing and the bill is kept, unlinked.
   */
  private async claimScanInTx(
    tx: Prisma.TransactionClient,
    scanId: string,
    vendorBillId: string,
  ): Promise<void> {
    const data = { status: "POSTED" as const, vendorBillId };
    const fresh = await tx.invoiceScan.updateMany({
      where: { id: scanId, OR: [{ status: { not: "POSTED" } }, { vendorBillId: null }] },
      data,
    });
    if (fresh.count > 0) return;

    const scan = await tx.invoiceScan.findFirst({
      where: { id: scanId },
      select: { vendorBillId: true, vendorBill: { select: { billNumber: true, status: true } } },
    });
    if (!scan) return;
    if (scan.vendorBill?.status === "VOID") {
      // Compare-and-swap on the void bill's id: a concurrent re-post that won first moved it on.
      const repost = await tx.invoiceScan.updateMany({
        where: { id: scanId, status: "POSTED", vendorBillId: scan.vendorBillId },
        data,
      });
      if (repost.count > 0) return;
    }
    const billNumber = scan.vendorBill?.billNumber ?? null;
    throw new ConflictException({
      code: API_ERROR_CODES.SCAN_ALREADY_POSTED,
      message: billNumber
        ? `This scan was already posted as bill ${billNumber}. Void that bill to post the scan again.`
        : "This scan was already posted. Refresh and check its bill before posting again.",
      vendorBillId: scan.vendorBillId ?? null,
      billNumber,
    });
  }

  /**
   * Read-only duplicate probe for clients that want to warn before the operator
   * has finished keying a bill. Same matcher, same payload as the create guard.
   */
  async checkDuplicate(
    dto: CheckVendorBillDuplicateDto,
  ): Promise<{ duplicate: VendorBillDuplicatePayload | null }> {
    const number = this.resolveSupplierInvoiceNumber(dto);
    const supplierId = dto.supplierId?.trim() ? dto.supplierId.trim() : null;
    const billDate = this.parseDate(dto.billDate);
    const total = dto.total != null ? Number(dto.total) : null;

    if (!number && !(supplierId && billDate)) return { duplicate: null };

    const match = await this.duplicateMatch.findVendorBillDuplicate({
      supplierId,
      number,
      total,
      issueDate: billDate,
    });
    return { duplicate: match ? await this.toDuplicatePayload(match) : null };
  }

  /**
   * The supplier's own invoice number, normalized. The `notes` fallback keeps
   * clients that only send the "Supplier invoice #N" phrase (older web/mobile
   * bundles, and every row written before the column existed) inside the guard.
   */
  private resolveSupplierInvoiceNumber(dto: {
    supplierInvoiceNumber?: string | null;
    notes?: string | null;
  }): string | null {
    const raw = dto.supplierInvoiceNumber ?? extractSupplierInvoiceNumber(dto.notes);
    if (!raw) return null;
    const normalized = this.duplicateMatch.normalizeNumber(raw);
    return normalized.length > 0 ? normalized : null;
  }

  /**
   * W-2214 C2: an edit that sets the number or moves the supplier answers the same 409 as create
   * when another live bill of the effective supplier holds the number. The bill itself is excluded
   * (saving its own number again is fine) and `allowDuplicate` is the operator's override.
   */
  private async assertEditKeepsNumberUnique(
    bill: {
      id: string;
      supplierId: string | null;
      supplierInvoiceNumber?: string | null;
      totalOwed: unknown;
      billDate: Date | null;
    },
    dto: { supplierId?: string; supplierInvoiceNumber?: string; allowDuplicate?: boolean },
  ): Promise<void> {
    if (dto.allowDuplicate) return;
    const stored = bill.supplierInvoiceNumber ?? null;
    const next =
      dto.supplierInvoiceNumber !== undefined
        ? this.resolveSupplierInvoiceNumber({ supplierInvoiceNumber: dto.supplierInvoiceNumber })
        : stored;
    const numberChanged = next !== stored;
    const supplierChanged = dto.supplierId !== undefined && dto.supplierId !== bill.supplierId;
    if (!next || !(numberChanged || supplierChanged)) return;
    const match = await this.duplicateMatch.findVendorBillDuplicate({
      supplierId: dto.supplierId ?? bill.supplierId,
      number: next,
      total: Number(bill.totalOwed),
      issueDate: bill.billDate,
      excludeId: bill.id,
    });
    if (match?.matchedBy !== "number") return;
    throw new ConflictException({
      code: API_ERROR_CODES.DUPLICATE_VENDOR_BILL,
      message: this.duplicateMessage(next, match),
      duplicate: await this.toDuplicatePayload(match),
    });
  }

  /**
   * W-2214 C1, W-3628: the only write a RECEIVED, PARTIAL or PAID bill accepts: POSTED_BILL_FIELDS and one
   * audit row. Lines, stock, credits and payments are never read or moved.
   */
  private async updatePostedBillDetails(
    bill: Parameters<VendorBillsService["assertEditKeepsNumberUnique"]>[0],
    dto: UpdateVendorBillDto,
    dueDate: Date | null,
    performedById?: string,
  ) {
    await this.assertEditKeepsNumberUnique(bill, dto);
    const typed: Record<string, string | Date | null> = {
      supplierInvoiceNumber: this.resolveSupplierInvoiceNumber({
        supplierInvoiceNumber: dto.supplierInvoiceNumber,
      }),
      notes: dto.notes?.trim() || null,
      dueDate,
      termsLabel: dto.termsLabel?.trim() || null,
    };
    const plain = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : v || null);
    const saved = await this.prisma.tenantTransaction(async (tx) => {
      await lockBillRows(tx, this.prisma.getTenantId(), [bill.id]);
      const fresh = await tx.vendorBill.findUnique({ where: { id: bill.id } });
      // A void that landed after the read above closes the bill: it takes no edit.
      if (!fresh || fresh.status === "VOID") throw billNotEditable("VOID");
      const changed = POSTED_BILL_FIELDS.filter(
        (k) => dto[k] !== undefined && plain(typed[k]) !== plain(fresh[k]),
      );
      if (changed.length === 0) return null;
      const pick = (from: Record<string, unknown>) =>
        Object.fromEntries(changed.map((k) => [k, plain(from[k])]));
      const updated = await tx.vendorBill.update({
        where: { id: bill.id },
        data: {
          ...Object.fromEntries(changed.map((k) => [k, typed[k]])),
          // An older row keeps its number only in the note: a new note must not lose it.
          ...(changed.includes("notes") &&
            dto.supplierInvoiceNumber === undefined &&
            !fresh.supplierInvoiceNumber && {
              supplierInvoiceNumber: this.resolveSupplierInvoiceNumber({ notes: fresh.notes }),
            }),
        },
        include: BILL_WITH_PAYMENTS_INCLUDE,
      });
      await auditBillEvent(tx, {
        tenantId: this.prisma.getTenantId(),
        action: "supplier-bill.details-edited",
        bill: { id: bill.id, billNumber: fresh.billNumber },
        actor: staffActor(performedById),
        before: fresh,
        after: updated,
        details: { before: pick(fresh), after: pick(typed) },
      });
      return updated;
    });
    return saved ? withSupplierNumber(saved) : this.findOne(bill.id);
  }

  private parseDate(value?: string | Date | null): Date | null {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value);
    return isNaN(date.getTime()) ? null : date;
  }

  private async toDuplicatePayload(
    match: VendorBillDuplicateMatch,
  ): Promise<VendorBillDuplicatePayload> {
    const supplier = match.supplierId
      ? await this.prisma
          .forTenant()
          .supplier.findFirst({ where: { id: match.supplierId }, select: { name: true } })
      : null;
    return {
      billId: match.id,
      billNumber: match.billNumber,
      status: match.status,
      resumable: match.status === "DRAFT",
      totalOwed: match.totalOwed,
      billDate: match.billDate,
      receivedDate: match.receivedDate,
      supplierName: supplier?.name ?? null,
      itemCount: match.itemCount,
      matchedBy: match.matchedBy,
      totalMatches: match.totalMatches,
    };
  }

  /**
   * Clients that predate the structured `duplicate` payload surface
   * `response.data.message` verbatim, so the sentence has to stand alone.
   */
  private duplicateMessage(number: string | null, match: VendorBillDuplicateMatch): string {
    const document =
      match.matchedBy === "quantities"
        ? "An invoice with the same quantities"
        : number
          ? `Supplier invoice ${number}`
          : match.matchedBy === "lines"
            ? "An invoice with identical quantities and unit costs"
            : "This supplier invoice";
    return match.status === "DRAFT"
      ? `${document} is already saved as draft bill ${match.billNumber} — open it to finish receiving instead of creating a second bill.`
      : `${document} was already recorded as bill ${match.billNumber} — creating it again would double stock and amounts owed.`;
  }

  async update(id: string, dto: any, performedById?: string) {
    const actor = staffActor(performedById);
    // #2488: 400 (naming the field) before any read or write.
    const dueDate = dto.dueDate ? calendarFieldStamp(dto.dueDate, "dueDate") : null;
    // B292: `items: []` would delete every line and recreate none. Absent items = no change; an
    // empty list is never an edit, for any bill (a header-only bill is created, never edited into).
    if (Array.isArray(dto.items) && dto.items.length === 0) {
      throw new BadRequestException({
        code: API_ERROR_CODES.BILL_NEEDS_A_LINE,
        message: "A bill needs at least one line. Void or delete it instead.",
      });
    }
    const bill = await this.prisma.forTenant().vendorBill.findUnique({
      where: { id },
      include: {
        items: {
          select: {
            id: true,
            qtyReceived: true,
            qty: true,
            unitCost: true,
            productId: true,
            packSize: true,
            unitLabel: true,
            familyProductId: true,
            familyGroupId: true,
            description: true,
            sku: true,
            lineTotal: true,
          },
        },
      },
    });
    if (!bill) throw new NotFoundException("Bill not found");
    if (bill.status !== "DRAFT") {
      const other = Object.keys(dto).some(
        (k) => dto[k] !== undefined && ![...POSTED_BILL_FIELDS, "allowDuplicate"].includes(k),
      );
      if (bill.status === "VOID" || other) throw billNotEditable(bill.status);
      return this.updatePostedBillDetails(bill, dto, dueDate, performedById);
    }
    if (
      bill.purchaseOrderId &&
      dto.supplierId !== undefined &&
      dto.supplierId !== bill.supplierId
    ) {
      throw new BadRequestException({
        code: API_ERROR_CODES.BILL_PO_SUPPLIER_LOCKED,
        message: "This bill is linked to a purchase order — its supplier can't be changed.",
      });
    }

    // R5-5: a changed supplier must be this tenant's before anything is written (it also moves credit draws).
    if (dto.supplierId) await assertRefsInTenant(this.prisma, { supplierIds: [dto.supplierId] });
    await this.assertEditKeepsNumberUnique(bill, dto);
    if (Array.isArray(dto.items)) await this.assertLineProductsInCatalog(dto.items);
    // S2b spec 6: rows pair with the stored lines by id; label and family come from the STORED row.
    const identities: StoredBillItemIdentity[] = Array.isArray(dto.items)
      ? await resolveEditIdentities(this.prisma, bill.items ?? [], dto.items)
      : [];

    // Recalculate total if items are provided. Mirror create(): fold the
    // bill's tax back in and round — the old recompute dropped taxAmount on
    // the FIRST edit (the G4 "tax lost on edit" bug the taxAmount column was
    // added to make recoverable) and skipped roundMoney.
    let totalOwed: number | undefined;
    // Row 594: a typed tax (null counts as not typed, row 591) is SAVED, rounded, and every
    // later total uses the saved value.
    const newTax = dto.taxAmount != null ? roundMoney(Number(dto.taxAmount) || 0) : undefined;
    if (dto.items && Array.isArray(dto.items)) {
      const itemsTotal = billLinesTotal(dto.items);
      const tax = newTax ?? Number(bill.taxAmount ?? 0);
      totalOwed = roundMoney(itemsTotal + tax);

      // B451 gap 4: same guard as create() — a negative qty/unitCost line
      // (or a negative taxAmount) must not persist a negative totalOwed here
      // either.
      assertMoneyInvariantsOrThrow({ subtotal: itemsTotal, tax, total: totalOwed });
    } else if (newTax !== undefined) {
      if (bill.taxAmount != null) {
        // A tax-only edit moves the total by exactly the change in tax.
        totalOwed = roundMoney(Number(bill.totalOwed) - Number(bill.taxAmount) + newTax);
      } else if ((bill.items ?? []).length > 0) {
        // A NULL stored tax is "unknown": a legacy bill may already carry its tax inside totalOwed,
        // and adding the new tax to that would count it twice. Rebuild the total from the lines
        // (the same sum an items edit uses), so the tax is replaced, never added.
        const lines = billLinesTotal(bill.items);
        totalOwed = roundMoney(lines + newTax);
        assertMoneyInvariantsOrThrow({ subtotal: lines, tax: newTax, total: totalOwed });
      } else {
        // No lines to rebuild from and no recorded tax: what the total already holds can't be known.
        throw new ConflictException({
          code: API_ERROR_CODES.BILL_TAX_UNKNOWN,
          message:
            "This bill's tax was not recorded separately, so it can't be changed on its own.",
        });
      }
    }

    const billInclude = BILL_WITH_PAYMENTS_INCLUDE;

    return this.prisma.tenantTransaction(async (tx) => {
      // B285: the DRAFT check above ran outside this tx. Lock the bill first (the order receive,
      // revert and void use) and refuse if it changed since we read it.
      await this.lockBillAndAssertReceiptState(tx, bill);
      // W-1483 P4a-2 (SA-1208 D2): the edit may not take the amount before tax below the live charges the bill backs.
      if (totalOwed !== undefined || newTax !== undefined) {
        const afterTax = newTax ?? Number(bill.taxAmount ?? 0);
        const beforeTax = roundMoney((totalOwed ?? Number(bill.totalOwed)) - afterTax);
        await assertBillCoversCharges(
          tx,
          this.prisma.getTenantId() as string,
          id,
          toCents(Math.max(0, beforeTax)),
        );
      }
      // A bill linked to a purchase order can't be edited past what the PO
      // authorised (checked before anything is deleted).
      if (bill.purchaseOrderId && Array.isArray(dto.items)) {
        const linkedPo = await tx.purchaseOrder.findUnique({
          where: { id: bill.purchaseOrderId },
          include: { items: true },
        });
        // Fail CLOSED: a link to a PO that no longer resolves can't be checked.
        if (!linkedPo) {
          throw new ConflictException({
            code: API_ERROR_CODES.PO_LINK_BROKEN,
            message: "The purchase order this bill is linked to could not be found.",
          });
        }
        assertBillWithinPo(
          linkedPo.poNumber,
          linkedPo.items,
          dto.items.map((i: any) => this.billLineToPieces(i)),
        );
      }

      // Delete existing items and recreate if items provided
      if (dto.items !== undefined) {
        // Parent-scoped, not `tx.vendorBillItem.deleteMany`: lines created nested by create() carry
        // a NULL tenantId, so the tenant-scoped child delete cannot see them and the old line
        // stayed beside the new one. The bill's own tenant scope makes this nested delete safe.
        await tx.vendorBill.update({ where: { id }, data: { items: { deleteMany: {} } } });
      }

      // A DRAFT bill can already be carrying auto-applied supplier credit —
      // applySupplierCreditToBill leaves the bill DRAFT precisely so it stays
      // editable — and an edit moves both of the things that draw was sized and
      // addressed by. Hand every draw back BEFORE the write, then re-apply
      // against the edited bill. Without this, correcting the total downwards
      // strands the difference on a bill that no longer owes it (the supplier
      // statement's `outstanding` goes negative), and re-pointing `supplierId`
      // pays the new supplier's bill out of the old supplier's account.
      // B291: lock the credits of the old AND the new supplier once, sorted, before the refund
      // and the re-draw touch either (one lock order for the whole edit, so a concurrent create
      // on the same supplier cannot deadlock against the refund-then-draw sequence).
      await lockSupplierCredits(tx, this.prisma.getTenantId(), {
        supplierIds: [bill.supplierId, dto.supplierId],
      });
      const refunded = await this.refundDrawnSupplierCredits(tx, id, actor);

      const updated = await tx.vendorBill.update({
        where: { id },
        data: {
          ...this.totalPaidAfterRefund(bill, refunded),
          ...(dto.supplierId !== undefined && { supplierId: dto.supplierId }),
          ...(dto.billDate !== undefined && {
            billDate: dto.billDate ? new Date(dto.billDate) : null,
          }),
          ...(dto.dueDate !== undefined && { dueDate }),
          ...(dto.termsLabel !== undefined && { termsLabel: dto.termsLabel }),
          ...(dto.notes !== undefined && { notes: dto.notes || null }),
          // As on a posted bill: a number that stands only in the old note is not lost with it.
          ...(dto.notes !== undefined &&
            !bill.supplierInvoiceNumber && {
              supplierInvoiceNumber: this.resolveSupplierInvoiceNumber({ notes: bill.notes }),
            }),
          ...(dto.supplierInvoiceNumber !== undefined && {
            supplierInvoiceNumber: this.resolveSupplierInvoiceNumber({
              supplierInvoiceNumber: dto.supplierInvoiceNumber,
            }),
          }),
          ...(totalOwed !== undefined && { totalOwed }),
          ...(newTax !== undefined && { taxAmount: newTax }),
          ...(dto.items !== undefined && dto.items.length > 0
            ? {
                items: {
                  createMany: {
                    // Carry the scan-captured fields through the recreate —
                    // an edit used to silently drop sku/packSize/lineTotal,
                    // losing the case-size the receive conversion depends on.
                    data: dto.items.map((item: any, n: number) =>
                      billItemData(item, this.prisma.getTenantId(), identities[n] ?? NO_IDENTITY),
                    ),
                  },
                },
              }
            : {}),
        },
        include: billInclude,
      });

      return this.applySupplierCreditToBill(tx, updated, billInclude, actor);
    });
  }

  /** W-2018: with an Idempotency-Key, a delivery sent again is booked once and answered as the first was. */
  // `stockMoment` is for internal callers only (the controller passes undefined): when the stock moved.
  async receive(
    id: string,
    dto?: ReceiveVendorBillDto,
    performedById?: string,
    stockMoment?: Date,
    idempotencyKey?: string,
  ) {
    type Kept = { receivedAt?: string; gapsDetected: any[]; landedCostUnplaceable: any[] };
    const conflict = {
      code: API_ERROR_CODES.VENDOR_BILL_RECEIVE_KEY_CONFLICT,
      message:
        "Your first try was saved, so nothing was added this time. Check what is received, then enter only what is missing.",
    };
    const replay = createReplay({
      prisma: this.prisma,
      idempotency: this.idempotency,
      key: idempotencyKey,
      scope: "vendorBillReceive",
      // Bill and lines only: the two "anyway" flags answer a question, they don't change which goods.
      body: { billId: id, items: dto?.items },
      conflict: { ...conflict, idField: "savedBillId" },
      gone: {
        code: API_ERROR_CODES.VENDOR_BILL_RECEIVE_REPLAY_TARGET_REMOVED,
        message:
          "The delivery saved from your first try has since been undone. Check the bill before you receive it again.",
      },
      // A bill reverted or voided since no longer holds this receipt: 410.
      load: async (billId, more) => {
        const { receivedAt, ...gaps } = more as Kept;
        const bill = await this.prisma.forTenant().vendorBill.findUnique({
          where: { id: billId },
          include: RECEIVED_BILL_VIEW,
        });
        if (!bill || bill.status === "VOID" || !bill.receivedDate) return null;
        // Received anew since: a 410 would have the page book these goods on top of that receipt.
        if (bill.receivedDate.toISOString() !== receivedAt)
          throw new ConflictException({ ...conflict, savedBillId: billId });
        return { ...bill, ...gaps };
      },
    });
    const saved = await replay.before();
    if (saved) return saved;
    try {
      return await this.receiveUnlessReplayed(replay, id, dto, performedById, stockMoment);
    } catch (error) {
      // A twin with this key may have received it since `before()`: its receipt is the answer, not the refusal.
      const twin = await replay.before();
      if (twin) return twin;
      throw error;
    }
  }

  private async receiveUnlessReplayed(
    replay: ReturnType<typeof createReplay<any>>,
    id: string,
    dto?: ReceiveVendorBillDto,
    performedById?: string,
    stockMoment?: Date,
  ) {
    const bill = await this.prisma.forTenant().vendorBill.findUnique({
      where: { id },
      include: {
        // `units` (B743): the units_v1 selling ladder is a second signal (alongside
        // `unitsPerBox`) that a product is known to be boxed — see pack-size-gate.ts.
        items: { include: { product: { include: { units: { select: { factorToBase: true } } } } } },
        supplier: { select: { id: true, name: true } },
      },
    });
    if (!bill) throw new NotFoundException("Bill not found");
    // A voided bill is closed: receiving it would silently un-void it and post its stock.
    if (bill.status === "VOID") {
      throw new ConflictException({
        code: API_ERROR_CODES.BILL_VOID,
        message: "This bill is void and cannot be received.",
      });
    }
    // RF-084: idempotency guard — prevent double-receive doubling stock.
    // Guarded on receivedDate + per-line qtyReceived, NOT status: recordPayment
    // overwrites status to PAID/PARTIAL, so a status-only check let a paid bill
    // be received a second time (stock incremented twice, average cost blended
    // twice). A received bill may be received AGAIN only while per-line
    // tracking shows quantity still outstanding (partial-receipt top-up).
    const linked = bill.items.filter((i) => i.productId && i.product);
    const remainingOf = (item: (typeof bill.items)[number]) => {
      const remaining = new Prisma.Decimal(item.qty).sub(lineReceivedQty(bill, item));
      return remaining.gt(0) ? remaining : new Prisma.Decimal(0);
    };
    if (bill.receivedDate != null) {
      if (!linked.some((i) => remainingOf(i).gt(0))) {
        throw alreadyReceived();
      }
    } else if (bill.status === "RECEIVED") {
      // Legacy rows: status defaulted to RECEIVED without a receivedDate.
      throw alreadyReceived();
    }

    // Cost-integrity guard: unmapped lines don't update inventory or costs.
    // Warn-and-confirm rather than hard block — bills legitimately carry
    // non-inventory lines (freight, deposits). Clients catch code
    // UNLINKED_ITEMS, show the skipped lines, and retry acknowledged. First
    // receive event only — a top-up was already acknowledged once.
    const unlinkedItems = bill.items.filter((i) => !i.productId);
    if (
      bill.receivedDate == null &&
      // A PO-linked bill moves no stock at all (guard e), so "these lines won't
      // update inventory" would be a warning about nothing.
      bill.purchaseOrderId == null &&
      !dto?.acknowledgeUnlinked &&
      (bill.items.length === 0 || unlinkedItems.length > 0)
    ) {
      throw new ConflictException({
        code: API_ERROR_CODES.UNLINKED_ITEMS,
        message:
          bill.items.length === 0
            ? "This bill has no line items, so receiving it will not update any inventory or costs."
            : "Some line items are not linked to a product and will not update inventory or costs.",
        unlinkedItems: unlinkedItems.map((i) => ({
          id: i.id,
          description: i.description,
          qty: Number(i.qty),
          unitCost: Number(i.unitCost),
        })),
      });
    }

    // The receive plan: explicit per-line quantities (partial receive), or the
    // full remaining quantity on every linked line when none were given.
    let plan: { item: (typeof bill.items)[number]; receiveQty: Prisma.Decimal }[];
    if (dto?.items) {
      if (dto.items.length === 0) throw new BadRequestException("No quantities to receive.");
      const seen = new Set<string>();
      plan = dto.items.map((req) => {
        const item = bill.items.find((i) => i.id === req.itemId);
        if (!item) throw new BadRequestException("A requested line is not on this bill.");
        if (seen.has(item.id)) {
          throw new BadRequestException(`"${item.description}" appears twice in the request.`);
        }
        seen.add(item.id);
        if (!item.productId || !item.product) {
          throw new BadRequestException(
            `"${item.description}" is not linked to a product — link it before receiving it.`,
          );
        }
        const receiveQty = new Prisma.Decimal(String(req.qty));
        const remaining = remainingOf(item);
        if (receiveQty.gt(remaining)) {
          // Structured fields so a client builds its own sentence (product + quantities) without
          // parsing the message.
          throw new BadRequestException({
            code: API_ERROR_CODES.RECEIVE_EXCEEDS_OUTSTANDING,
            message: `"${item.description}": receiving ${receiveQty.toString()} exceeds the ${remaining.toString()} still outstanding.`,
            productName: item.product?.name ?? item.description,
            requested: receiveQty.toString(),
            outstanding: remaining.toString(),
          });
        }
        return { item, receiveQty };
      });
    } else {
      plan = linked
        .map((item) => ({ item, receiveQty: remainingOf(item) }))
        .filter((p) => p.receiveQty.gt(0));
    }
    // S2b spec 8 / SA-1223 M2: a lot is received whole, on every plan.
    for (const p of plan) assertWholeLotReceive(p.item, p.receiveQty);

    // B743: a bill line billed in the supplier's own denomination (cases when
    // packSize > 1) but with no pack stated silently posts as pieces at the
    // case price once it moves stock below — refuse (once enforced) or log
    // (while dark). Guard (e) already means a PO-linked bill posts no stock
    // here at all, so this only applies to bills receiving directly. First
    // receipt only per line — a partial top-up keeps the basis it was
    // already posted at, never re-asking.
    if (bill.purchaseOrderId == null) {
      assertPackSizeKnownOrLog(
        this.logger,
        this.prisma.getTenantId(),
        plan
          .filter(({ item }) => item.productId && lineReceivedQty(bill, item).lte(0))
          .map(({ item }) => ({
            id: item.id,
            // Opus review (B743 PR A, finding 3): this array is FILTERED
            // (see .filter above) — indexing it directly gave the position
            // in the filtered plan, not the line's real position on the
            // bill. Every line here already carries a real `item.id`
            // (unlike create()'s raise-PO path, where lineIndex is the only
            // identifier for a not-yet-persisted line) — findIndex against
            // the bill's own full item list is the line's true position.
            lineIndex: bill.items.findIndex((i) => i.id === item.id),
            description: item.description,
            productId: item.productId!,
            packSize: item.packSize,
            unitLabel: item.unitLabel,
            qty: Number(item.qty),
            unitCost: Number(item.unitCost),
            product: item.product,
          })),
        !!dto?.acknowledgePackSizeUnknown,
        { path: "receive", billId: bill.id, billNumber: bill.billNumber },
      );
    }

    // Fully received once every linked line's cumulative receipt covers its
    // qty. Status stays a lossy display blend (recordPayment overwrites it);
    // receipt truth lives in receivedDate + per-line qtyReceived.
    const fullyReceived = linked.every((item) => {
      const adding = plan.find((p) => p.item.id === item.id)?.receiveQty ?? new Prisma.Decimal(0);
      return lineReceivedQty(bill, item).add(adding).gte(new Prisma.Decimal(item.qty));
    });

    // SA-767 L-1: re-run the whole tx on a 40P01 / 40001 / P2034. Every local the body fills
    // (restockedIds, gapsDetected) is declared inside it, the plan was computed before it, and the
    // alerts below fire after the commit, so a rolled-back attempt leaves nothing behind.
    const runBody = async (tx: any) => {
      await setStockLockTimeout(tx); // SA-767 R6: bound the bill row lock wait too
      await this.lockBillAndAssertReceiptState(tx, bill);
      // Sync inventory for each line in the plan. The whole block works in
      // INVENTORY denomination: lineInventoryDelta converts a case-priced line
      // (packSize > 1) to pieces + per-piece cost so Product.averageCost keeps
      // its per-PIECE contract (margins previously inflated by unitsPerBox²).
      const restockedIds: string[] = [];
      // B285: row-lock the products BEFORE the per-line read below. currentStock is written as
      // an increment, but averageCost and the movement's stockAfter are derived from that read,
      // so without the lock a concurrent PO receive (which takes the same locks, sorted) is a
      // lost update on the average. Sorted ids inside lockProducts keep two writers deadlock-free.
      await this.inventory.lockProducts(
        tx,
        plan.flatMap((p) => (p.item.productId ? [p.item.productId] : [])),
      );
      // Read after the lock. Ahead of now in this UTC month: book now. A later month stays (W-3087).
      const now = new Date();
      const dated = stockMoment ?? bill.billDate ?? now;
      const effectiveDate =
        dated > now && periodBucketOf(dated) === periodBucketOf(now) ? now : dated;
      // B846 / SA-808: a regulated product whose bill month is already filed books at `now`, never
      // back into the filed period (a re-receive would otherwise add Q' to a month that was filed on Q).
      const stockDates =
        bill.purchaseOrderId == null
          ? await documentStockDate(tx, {
              tenantId: this.prisma.getTenantId(),
              productIds: plan.flatMap((p) => (p.item.productId ? [p.item.productId] : [])),
              documentDate: effectiveDate,
              now: new Date(),
            })
          : new Map<string, { effectiveAt: Date }>();
      // B562 follow-up: a bill is received in ONE transaction across every
      // line. If one product's ledger has a gap (see recomputeProductInTx),
      // that must not abort lines that are perfectly fine — receiving stock
      // is never the dangerous part, only recomputing the average is. Each
      // gapped line still gets its quantity + immediate weighted-average
      // update below (same as recordPurchase); only the backdated ledger
      // replay/backfill is skipped for it, and it's reported here — same
      // shape as recomputeCosts's `gapsDetected` — so the caller can flag it.
      const gapsDetected: { productId: string; name: string; stockDrift: number }[] = [];
      // W-1483: lines whose landed-cost charge has no stock or cost to sit on; not a ledger gap.
      const landedCostUnplaceable: { productId: string; name: string }[] = [];
      for (const { item, receiveQty } of plan) {
        if (!item.productId || !item.product) continue;
        // Guard (e): a bill linked to a purchase order NEVER touches stock — the
        // PO's own receive is the stock mover, and posting here too would count a
        // scanned delivery twice. The bill's receipt state below still advances.
        if (bill.purchaseOrderId != null) continue;

        const { qty, unitCost } = this.lineInventoryDelta({
          qty: receiveQty,
          unitCost: item.unitCost,
          packSize: item.packSize,
        });
        const rowDate = stockDates.get(item.productId)?.effectiveAt ?? effectiveDate;

        // Fresh existence/shape read (no counter): the helper below reads the counter, average and
        // costing method under the product lock, so multi-line bills of one product compound correctly.
        const product = await tx.product.findFirst({
          where: { id: item.productId },
          select: { name: true, kind: true },
        });
        if (!product) continue;
        assertSellableLines([{ id: item.productId, ...product }]); // WS8: a FAMILY is never stocked

        // StockLot keeps FIFO/LIFO parity with manual purchases and PO receive
        await tx.stockLot.create({
          data: {
            productId: item.productId,
            purchaseDate: rowDate,
            qty,
            remainingQty: qty,
            unitCost,
            reference: bill.billNumber,
          },
        });

        // SA-927: AVCO receipt through the one writer. STANDARD keeps its operator-set cost (G7) — the
        // helper's {receive} leaves a STANDARD average alone. Stamped at the BILL date, matching the lot
        // (B562: effectiveAt is the accounting date; createdAt stays write-once).
        await applyStockMovements(
          tx,
          this.prisma.getTenantId() as string,
          [
            {
              productId: item.productId,
              type: MovementType.PURCHASE,
              quantity: qty,
              unitCost,
              average: { receive: unitCost },
              supplierId: bill.supplierId,
              reference: bill.billNumber,
              notes: billReceiptNote(bill.billNumber),
              performedById: performedById ?? null,
              effectiveAt: rowDate,
            },
          ],
          { productIds: [item.productId] },
        );

        // Backdated bill: the average later rows imply may have moved — replay the
        // product like recordPurchase (a dated COST_BASIS correction, SA-136 §4).
        // `throwOnGap: false` — a gap here must flag this ONE line, never
        // abort the whole bill (see the comment above the loop).
        const newer = await tx.stockMovement.count({
          where: { productId: item.productId, effectiveAt: { gt: rowDate } },
        });
        if (newer > 0) {
          const replay = await this.inventory.recomputeProductInTx(tx, item.productId, {
            throwOnGap: false,
            trigger: `BILL:${id}`,
            performedById: performedById ?? null,
          });
          if (replay?.gapDetected) {
            gapsDetected.push({
              productId: item.productId,
              name: item.product.name,
              stockDrift: replay.stockDrift,
            });
          } else if (replay?.landedCostUnplaceable) {
            landedCostUnplaceable.push({ productId: item.productId, name: item.product.name });
          }
        }

        restockedIds.push(item.productId);
      }

      // Bill update LAST so the response's items carry the fresh qtyReceived.
      // Per-line receipt progress goes through the PARENT as nested updates:
      // items are created nested, so their tenantId is null and a direct
      // (tenant-scoped) vendorBillItem.update can't see them — the bill's own
      // tenant scope makes the nested write tenant-safe by construction.
      // receivedDate keeps the FIRST receipt's date across top-ups.
      const updatedBill = await tx.vendorBill.update({
        where: { id },
        data: {
          status: fullyReceived ? "RECEIVED" : "PARTIAL",
          receivedDate: bill.receivedDate ?? new Date(),
          items: {
            update: plan.map(({ item, receiveQty }) => ({
              where: { id: item.id },
              data: { qtyReceived: lineReceivedQty(bill, item).add(receiveQty) },
            })),
          },
        },
        include: RECEIVED_BILL_VIEW,
      });

      const receivedAt = updatedBill?.receivedDate?.toISOString();
      const more = { receivedAt, gapsDetected, landedCostUnplaceable };
      return { id, more, updatedBill, restockedIds, gapsDetected, landedCostUnplaceable };
    };
    // The key commits with the stock, the lots and the received counts.
    const updated = await retryStockTx("vendorBills.receive", () =>
      this.prisma.tenantTransaction((tx) => replay.inTx(tx, () => runBody(tx)), STOCK_TX_OPTIONS),
    );
    if ("twin" in updated) return replay.replay(updated.twin);

    // Bill receive is the main restock path — fire the same low-stock-cleared
    // alerts a manual purchase does (it never did).
    if (updated.restockedIds.length > 0) {
      this.inventory.fireStockAlerts([...new Set(updated.restockedIds)]);
    }

    // gapsDetected is additive — every line was still received; these are
    // just the ones whose cost history couldn't be safely recomputed (B562).
    return {
      ...updated.updatedBill,
      gapsDetected: updated.gapsDetected,
      landedCostUnplaceable: updated.landedCostUnplaceable,
    };
  }

  /**
   * B846 / SA-808 + SA-808b: the receipt rows `receive()` wrote for this bill that no reversal row has
   * paired yet, per PRODUCT (oldest first). Found structurally: type PURCHASE, the bill's product,
   * reference = bill number AND the exact system receive note (a person's purchase never carries it),
   * quantity > 0 — never by the free-text reference alone.
   *
   * Only the product TOTAL is checked (never a per-line split: one receive's rows share effectiveAt,
   * while createdAt is set per create call and may tie and fall to the uuid, so row order never
   * names the line). Found above what was received: refused (ambiguous which rows belong). Found
   * below: a revert refuses (L-207); a void reports the shortfall so the caller can adjust it instead
   * of stranding the bill.
   */
  private async loadLiveBillReceipts(
    tx: Prisma.TransactionClient,
    bill: { billNumber: string },
    lines: { productId: string; name: string; qty: Prisma.Decimal }[],
    action: BillReversalAction,
  ) {
    const out = new Map<string, ProductReceipts>();
    for (const productId of new Set(lines.map((l) => l.productId))) {
      const mine = lines.filter((l) => l.productId === productId);
      const name = mine[0].name;
      const want = mine.reduce((t, l) => t.add(l.qty), new Prisma.Decimal(0));
      const paired = new Set(await pairedReceiptIds(tx, productId));
      const receipts = (await tx.stockMovement.findMany({
        where: {
          productId,
          type: MovementType.PURCHASE,
          reference: bill.billNumber,
          notes: billReceiptNote(bill.billNumber),
          quantity: { gt: 0 },
        },
        orderBy: [{ effectiveAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
        select: {
          id: true,
          quantity: true,
          unitCost: true,
          effectiveAt: true,
          createdAt: true,
          supplierId: true,
        },
      })) as LiveBillReceipt[];
      const rows = receipts.filter((r) => !paired.has(r.id));
      const posted = rows.reduce((t, r) => t.add(r.quantity), new Prisma.Decimal(0));
      // SA-808b item 3: only the PRODUCT total is checked — row order never names the line (see
      // above). Above what was received is refused for both modes; below is refused for a revert
      // only (item 2), a void adjusts the shortfall instead (item 1).
      const drift = Number(posted.sub(want));
      const detail = `its stock records for bill ${bill.billNumber} (${posted.toString()}) do not match what the bill says was received (${want.toString()}).`;
      if (posted.gt(want)) {
        throw ledgerGap(productId, name, detail, drift, action, { posted, received: want });
      }
      if (action === "reverted to draft" && posted.lt(want)) {
        throw ledgerGap(productId, name, detail, drift, action);
      }
      out.set(productId, { rows, shortfall: want.sub(posted) });
    }
    return out;
  }

  /**
   * B846 / SA-808 (+ the voidBill sibling, §5): undo a received bill's stock without deleting any
   * ledger row. The ONE body behind revertToDraft and voidBill: counter and average reversed, one
   * signed PURCHASE row per live receipt row (dated by documentStockDate), the product replayed when
   * newer rows exist, the bill's lots removed. The caller holds the bill and product locks.
   */
  private async appendBillReversals(
    tx: any,
    bill: {
      id: string;
      billNumber: string;
      billDate: Date | null;
      receivedDate: Date | null;
      purchaseOrderId: string | null;
      supplierId?: string | null;
      items: any[];
    },
    performedById: string | undefined,
    action: BillReversalAction,
    /** W-2212 (revert only): filled with the products whose lines the caller stamps with `factor` AFTER this reversal. */
    packStamps: { productId: string; factor: number }[] = [],
  ) {
    // Guard (e): a PO-linked bill never posted stock (receive skips it), so there is nothing to
    // reverse — the PO owns its own movements and lots.
    const movesStock = bill.purchaseOrderId == null;
    // Reverse inventory for each product-linked item — in the SAME
    // inventory denomination receive() applied (case lines converted to
    // pieces + per-piece cost), and only the quantity ACTUALLY received
    // (partial receipts reverse partially), or the reversal stops matching
    // the receipt.
    // B846: nothing deletes a StockMovement (B562 / SA-136). Each receipt row this bill wrote is
    // answered by one signed PURCHASE row of the opposite sign; find the live ones up front and
    // refuse (L-207) if they do not add up to what the lines say was received.
    const plan: {
      item: (typeof bill.items)[number];
      name: string;
      qty: Prisma.Decimal;
      unitCost: Prisma.Decimal;
    }[] = [];
    for (const item of movesStock ? bill.items : []) {
      if (!item.productId) continue;
      const receivedQty = lineReceivedQty(bill, item);
      if (receivedQty.lte(0)) continue;
      const { qty, unitCost } = this.lineInventoryDelta({
        qty: receivedQty,
        unitCost: item.unitCost,
        packSize: item.packSize,
      });
      plan.push({
        item,
        name: item.product?.name ?? item.description ?? item.productId,
        qty,
        unitCost,
      });
    }
    const receiptsByProduct = await this.loadLiveBillReceipts(
      tx,
      bill,
      plan.map((p) => ({ productId: p.item.productId as string, name: p.name, qty: p.qty })),
      action,
    );
    // SA-1093: one read of each product's Boxes answers. W-2212: a revert of a receipt older than one goes through at the
    // receipt's own factor when its lines are plain (the caller stamps it after this reversal); else refused before any write.
    const introsOf = new Map<string, BoxIntro[]>();
    for (const productId of new Set(plan.map((p) => p.item.productId as string))) {
      const intros = await boxIntrosOf(tx, productId);
      introsOf.set(productId, intros);
      if (action !== "reverted to draft") continue;
      const rows = receiptsByProduct.get(productId)?.rows ?? [];
      const pack = revertPackOf(
        rows.map((r) => packFactor(introsAfter(intros, r.createdAt as Date))),
        bill.items.filter((i) => i.productId === productId),
      );
      if (!pack) throw receivedBeforePackError("bill");
      if (pack.factor > 1) packStamps.push({ productId, factor: pack.factor });
    }
    const now = new Date();
    const tenantId = this.prisma.getTenantId();
    const reversedReceipts: (LiveBillReceipt & { productId: string; name: string })[] = [];
    const earliestReversal = new Map<string, Date>();
    const gapsDetected: {
      productId: string;
      name: string;
      stockDrift: number;
      /** SA-808b: pieces a void adjusted today because no receipt record existed for them. */
      noReceiptQty?: number;
      /** SA-808b (void): pieces still on bill lots the void could not identify and left standing. */
      lotsLeft?: number;
    }[] = [];
    const landedCostUnplaceable: { productId: string; name: string }[] = [];
    // SA-808b (void only): products with a shortfall, and their plan lines (the lot shapes).
    const shortfalls = new Map<string, { name: string; lines: typeof plan; intros: BoxIntro[] }>();
    // One filed-period decision per (product, distinct date), not one per row.
    const dateMemo = new Map<string, DocumentStockDate>();
    const stockDateOf = async (productId: string, documentDate: Date) => {
      const key = `${productId}|${documentDate.getTime()}`;
      if (!dateMemo.has(key)) {
        const got = await documentStockDate(tx, {
          tenantId,
          productIds: [productId],
          documentDate,
          now,
        });
        dateMemo.set(key, got.get(productId) as DocumentStockDate);
      }
      return dateMemo.get(key) as DocumentStockDate;
    };

    // The product's rows are written once, after its LAST line (SA-808b item 3: which row belongs to
    // which line is not knowable, and per-line money does not need it).
    const lastLineOf = new Map<string, number>();
    for (const [lineNo, p] of plan.entries()) lastLineOf.set(p.item.productId as string, lineNo);
    const linesOfProduct = new Map<string, { qty: Prisma.Decimal; unitCost: Prisma.Decimal }[]>();

    for (const [lineNo, { item, name, qty, unitCost }] of plan.entries()) {
      const productId = item.productId as string;
      const seen = linesOfProduct.get(productId) ?? [];
      seen.push({ qty, unitCost });
      linesOfProduct.set(productId, seen);
      const isLast = lastLineOf.get(productId) === lineNo;
      if (!isLast) continue;
      const found = receiptsByProduct.get(productId);
      const mine = found?.rows ?? [];
      const shortfall = found?.shortfall ?? new Prisma.Decimal(0);

      const exists = await tx.product.findFirst({ where: { id: productId }, select: { id: true } });
      if (!exists) continue;

      // SA-1093 Rule 2: a receipt older than a Boxes answer comes out in today's pieces. A line with no receipt row is
      // legacy, so older than every answer. All factors 1 writes what a void always wrote, and nothing more.
      const intros = introsOf.get(productId) as BoxIntro[];
      const shortfallFactor = shortfall.gt(0) ? packFactor(intros) : 1;
      const factorOf = (r: LiveBillReceipt) => packFactor(introsAfter(intros, r.createdAt as Date));
      const afterPack = shortfallFactor > 1 || mine.some((r) => factorOf(r) > 1);

      // SA-808 §3 (A): each row dated at the receipt's own instant so every period nets, UNLESS that
      // instant is in a filed period for this product — then dated now, and the note says so.
      const dated: { original: (typeof mine)[number]; when: DocumentStockDate }[] = [];
      for (const original of mine) {
        const when = await stockDateOf(productId, original.effectiveAt);
        reversedReceipts.push({
          ...original,
          productId,
          name,
          intros: introsAfter(intros, original.createdAt as Date),
        });
        const prior = earliestReversal.get(productId);
        if (!prior || when.effectiveAt < prior) earliestReversal.set(productId, when.effectiveAt);
        dated.push({ original, when });
      }
      const shortfallWhen = shortfall.gt(0) || afterPack ? await stockDateOf(productId, now) : null;
      const productLines = linesOfProduct.get(productId) ?? [];

      // SA-927: ONE call per product. The plan function replays each LINE's AVCO reversal against the
      // locked counter/average (exact reverseAverageCost; null ⇒ keep the previous average; STANDARD
      // keeps its operator-set cost - row 647), then the product's rows walk the counter down. Every
      // row of the product carries that final average ("one instant": the replay recomputes later rows).
      await applyStockMovements(
        tx,
        tenantId as string,
        (locked) => {
          const lk = locked.get(productId) as LockedStock;
          let stock = lk.currentStock;
          let avg = lk.averageCost;
          for (const l of productLines) {
            const reversedAvg =
              avg != null && lk.costingMethod !== "STANDARD"
                ? reverseAverageCost(stock, avg, l.qty, l.unitCost)
                : null;
            if (reversedAvg !== null) avg = reversedAvg;
            stock = stock.sub(l.qty);
          }
          const average: StockAverage =
            !afterPack && avg != null && (lk.averageCost == null || !avg.eq(lk.averageCost))
              ? { set: avg }
              : "keep";
          const rows: StockMovementRow[] = dated.map(({ original, when }, i) => ({
            productId,
            type: MovementType.PURCHASE,
            quantity: new Prisma.Decimal(original.quantity).negated(),
            unitCost: original.unitCost,
            average: i === 0 ? average : "keep",
            supplierId: original.supplierId,
            reference: bill.billNumber,
            notes: billReversalNote(original.id, when.movedFromPeriod),
            performedById: performedById ?? null,
            effectiveAt: when.effectiveAt,
          }));
          // SA-808b: a void never strands on a missing receipt. The part with no PURCHASE record gets
          // ONE ADJUSTMENT per product dated now (no purchase was ever counted for it, so purchases
          // stay as filed; now is open or documentStockDate refuses, so no closed ending moves).
          const parts = dated.map(({ original: r }) =>
            inTodaysPieces(r.quantity, r.unitCost, factorOf(r)),
          );
          if (shortfall.gt(0) && shortfallWhen) {
            const totalQty = productLines.reduce((t, l) => t.add(l.qty), new Prisma.Decimal(0));
            const lineCost = costDecimal(
              productLines
                .reduce((t, l) => t.add(l.qty.mul(l.unitCost)), new Prisma.Decimal(0))
                .div(totalQty),
            );
            rows.push({
              productId,
              type: MovementType.ADJUSTMENT,
              quantity: shortfall.mul(shortfallFactor).negated(),
              unitCost: costDecimal(lineCost.div(shortfallFactor)),
              average: rows.length === 0 ? average : "keep",
              supplierId: bill.supplierId ?? null,
              reference: bill.billNumber,
              notes: `${BILL_VOID_SHORTFALL_NOTE}${bill.billNumber}: ${shortfall.toString()} had no receipt record`,
              performedById: performedById ?? null,
              effectiveAt: shortfallWhen.effectiveAt,
            });
            parts.push(inTodaysPieces(shortfall, lineCost, shortfallFactor));
          }
          if (afterPack && shortfallWhen) {
            rows.push(
              ...packVoidClosingRows(lk, {
                productId,
                parts,
                receipts: dated.map(({ original }) => original),
                reference: bill.billNumber,
                notes: `${BILL_VOID_SHORTFALL_NOTE}${bill.billNumber}: in today's pieces`,
                performedById: performedById ?? null,
                effectiveAt: shortfallWhen.effectiveAt,
              }),
            );
          }
          return rows;
        },
        { productIds: [productId] },
      );

      if (shortfall.gt(0)) {
        gapsDetected.push({
          productId,
          name,
          stockDrift: shortfall.mul(shortfallFactor).toNumber(),
          noReceiptQty: shortfall.mul(shortfallFactor).toNumber(),
        });
        shortfalls.set(productId, {
          name,
          lines: plan.filter((p) => p.item.productId === productId),
          intros,
        });
      }
    }

    // Like receive(): rows newer than a (backdated) reversal can move the average they imply —
    // replay the product (a dated COST_BASIS correction, SA-136 §4). A gap never aborts a revert.
    for (const [productId, at] of earliestReversal) {
      const newer = await tx.stockMovement.count({
        where: { productId, effectiveAt: { gt: at } },
      });
      if (newer > 0) {
        const replay = await this.inventory.recomputeProductInTx(tx, productId, {
          throwOnGap: false,
          trigger: `BILL:${bill.id}`,
          performedById: performedById ?? null,
        });
        if (replay?.gapDetected) {
          const name = plan.find((p) => p.item.productId === productId)?.name ?? productId;
          gapsDetected.push({ productId, name, stockDrift: replay.stockDrift });
        } else if (replay?.landedCostUnplaceable) {
          const name = plan.find((p) => p.item.productId === productId)?.name ?? productId;
          landedCostUnplaceable.push({ productId, name });
        }
      }
    }

    // Reverse the lots this bill created (one per received line). A void leaves a lot it cannot
    // identify standing and reports it (SA-808b: the void is the AP exit and must not strand).
    const { left: lotsLeft, unmatched: lotsUnmatched } = movesStock
      ? await this.reverseBillLots(
          tx,
          bill.billNumber,
          reversedReceipts,
          bill.billDate,
          action,
          shortfalls,
        )
      : { left: [], unmatched: [] };
    for (const left of lotsLeft) {
      gapsDetected.push({
        productId: left.productId,
        name: left.name,
        stockDrift: 0,
        lotsLeft: Number(left.remainingQty),
      });
    }

    // One audit row per bill when a void had to degrade: the receipt rows it found, the shortfall it
    // adjusted, the lots it left standing, and receipt rows that now sit on a DIFFERENT product
    // (moved by a merge or a family writer — they count as shortfall and are never reassigned).
    if (shortfalls.size > 0 || lotsLeft.length > 0 || lotsUnmatched.length > 0) {
      const planned = new Set(plan.map((p) => p.item.productId as string));
      const moved = (await tx.stockMovement.findMany({
        where: {
          type: MovementType.PURCHASE,
          reference: bill.billNumber,
          notes: billReceiptNote(bill.billNumber),
          quantity: { gt: 0 },
          productId: { notIn: [...planned] },
        },
        select: { id: true, productId: true, quantity: true },
      })) as { id: string; productId: string; quantity: Prisma.Decimal }[];
      // A row moved together with its reversal is not live: drop paired originals.
      const pairedElsewhere = new Set<string>();
      for (const pid of new Set((moved ?? []).map((r) => r.productId)))
        for (const pairedId of await pairedReceiptIds(tx, pid)) pairedElsewhere.add(pairedId);
      const elsewhere = (moved ?? []).filter((r) => !pairedElsewhere.has(r.id));
      // W-1504 R8 / SA-Q3: the row keeps its stored action and gains the v1 envelope; its old keys move to `extra`.
      await auditBillEvent(tx, {
        tenantId,
        action: "vendor-bill.void-without-receipt",
        bill,
        actor: staffActor(performedById),
        before: null,
        after: null,
        extra: {
          billNumber: bill.billNumber,
          products: [...receiptsByProduct].map(([productId, r]) => ({
            productId,
            found: r.rows.map((x) => x.id),
            noReceiptQty: r.shortfall.toString(),
          })),
          lotsLeft,
          // SA-808c S1: census/review only. NEVER fed to the zero-by-id repair (lotsLeft is).
          lotsUnmatched,
          receiptRowsOnOtherProducts: elsewhere.map((r) => ({
            id: r.id,
            productId: r.productId,
            quantity: String(r.quantity),
          })),
        },
      });
    }
    return { gapsDetected, landedCostUnplaceable };
  }

  /**
   * SA-1540 A3 D4: a bill on a PO with a posted landed charge may not be reverted or voided (409 PO_HAS_POSTED_CHARGES).
   * Call after the bill lock: the guard takes the PO lock, so the order stays VendorBill -> PurchaseOrder -> products.
   */
  private async assertBillPoHasNoPostedCharges(tx: any, bill: { purchaseOrderId: string | null }) {
    if (!bill.purchaseOrderId) return;
    await assertPoHasNoPostedCharges(tx, this.prisma.getTenantId() as string, bill.purchaseOrderId);
  }

  async revertToDraft(id: string, performedById?: string) {
    const bill = await this.prisma.forTenant().vendorBill.findUnique({
      where: { id },
      include: {
        items: { include: { product: true } },
      },
    });
    if (!bill) throw new NotFoundException("Bill not found");
    const allowedStatuses = ["RECEIVED", "PARTIAL"] as const;
    if (!(allowedStatuses as readonly string[]).includes(bill.status)) {
      throw new BadRequestException(
        `Only RECEIVED or PARTIAL bills can be reverted to DRAFT. Current status: ${bill.status}`,
      );
    }
    // A PARTIAL status can mean "partially PAID, never received" (recordPayment
    // overwrites status). Reversing a receipt that never happened would drain
    // real stock and corrupt the average — the receipt marker is receivedDate.
    if (bill.receivedDate == null) {
      throw new BadRequestException({
        code: API_ERROR_CODES.BILL_NEVER_RECEIVED,
        message:
          "This bill was never received — there is no stock or cost to revert. Its payments keep it out of DRAFT.",
      });
    }

    // SA-767 L-1: the whole reversal tx re-runs on a 40P01 / 40001 / P2034 (nothing leaves the tx).
    const runBody = async (tx: any) => {
      await setStockLockTimeout(tx); // SA-767 R6: bound the bill row lock wait too
      await this.lockBillAndAssertReceiptState(tx, bill, true);
      await this.assertBillPoHasNoPostedCharges(tx, bill);
      // B285: the reversal below read-modify-writes the product's average — lock it first.
      await this.inventory.lockProducts(tx, this.productIdsOf(bill.items));
      const packStamps: { productId: string; factor: number }[] = [];
      const rev = await this.appendBillReversals(
        tx,
        bill,
        performedById,
        "reverted to draft",
        packStamps,
      );

      // Revert bill status to DRAFT and clear per-line receipt progress — the
      // bill is back to never-received. Nested updateMany, not a direct
      // vendorBillItem call: nested-created items have null tenantId, so the
      // tenant-scoped model method can't see them; the parent's scope can.
      // W-2212: AFTER the reversal (it reads `packSize`), the lines of a product received before its Boxes answer take
      // that pack, so Receive posts qty x factor again. qty, unitCost and lineTotal never move.
      const updatedBill = await tx.vendorBill.update({
        where: { id },
        data: {
          status: "DRAFT",
          receivedDate: null,
          items: {
            updateMany:
              packStamps.length === 0
                ? { where: {}, data: { qtyReceived: null } }
                : [
                    { where: {}, data: { qtyReceived: null } },
                    ...packStamps.map((s) => ({
                      where: { productId: s.productId, OR: [{ packSize: null }, { packSize: 1 }] },
                      data: { packSize: s.factor },
                    })),
                  ],
          },
        },
        include: {
          supplier: { select: { id: true, name: true } },
          items: {
            include: { product: { select: { id: true, name: true, sku: true, unit: true } } },
          },
          payments: { orderBy: { createdAt: "desc" } },
        },
      });
      // W-1504 R8: `bill` is the pre-read the lock above just proved unchanged, so it is the in-tx before.
      await auditBillEvent(tx, {
        tenantId: this.prisma.getTenantId(),
        action: "supplier-bill.reverted",
        bill,
        actor: staffActor(performedById),
        before: bill,
        after: updatedBill,
        ...(packStamps.length > 0 && {
          extra: {
            packStamped: packStamps.map((s) => ({
              ...s,
              lines: bill.items.filter((i) => i.productId === s.productId).length,
            })),
          },
        }),
      });
      return { updatedBill, ...rev };
    };
    const out = await retryStockTx("vendorBills.revertToDraft", () =>
      this.prisma.tenantTransaction(runBody, STOCK_TX_OPTIONS),
    ).catch((err: unknown) => this.flagLedgerExcess(err, bill, "reverted to draft", performedById));
    // gapsDetected is additive (as in receive): lines whose cost history could not be recomputed.
    return {
      ...out.updatedBill,
      gapsDetected: out.gapsDetected,
      landedCostUnplaceable: out.landedCostUnplaceable,
    };
  }

  /**
   * Remove the StockLots a bill's receive created. Untouched lots are deleted outright;
   * partially-consumed lots can only surrender what remains, so they are zeroed and annotated.
   *
   * Shared by revertToDraft and voidBill (B846 / SA-808): each reversed receipt row's lot is
   * matched by its FULL tuple (product, purchaseDate = effectiveAt, qty, unit cost, reference),
   * never by reference alone, so a manual purchase's lot that shares the number survives. Bills received
   * before 2026-08-12 stamped the lot and the movement at different instants, so a tuple miss falls
   * back to (product, reference, qty, unit cost) and reverses ONLY a single candidate; several are
   * refused (INVENTORY_LEDGER_GAP) rather than guess, and none means no lot was ever made.
   *
   * SA-808b (void only): a shortfall's lots are found by its plan lines' shape through the same
   * fallback; an ambiguous lot is left standing, untouched, and returned for the audit row. A revert
   * still refuses (it has an exit: void).
   */
  private async reverseBillLots(
    tx: Prisma.TransactionClient,
    billNumber: string,
    receipts: (LiveBillReceipt & { productId: string; name: string })[],
    billDate: Date | null,
    action: BillReversalAction,
    /** SA-808b (void only): products with a shortfall, and their plan lines. */
    shortfalls: Map<
      string,
      {
        name: string;
        lines: { qty: Prisma.Decimal; unitCost: Prisma.Decimal }[];
        intros?: BoxIntro[];
      }
    > = new Map(),
  ): Promise<{
    /** Ambiguous lots a void left standing: the ONLY ids the zero-by-id repair may touch. */
    left: BillLotGroup[];
    /** SA-808c S1: lots of a shortfall product that carry the bill number but match no plan line. Review only. */
    unmatched: BillLotGroup[];
  }> {
    const lots: Awaited<ReturnType<typeof tx.stockLot.findMany>> = [];
    const left: BillLotGroup[] = [];
    const leave = (productId: string, name: string, standing: typeof lots) => {
      left.push({
        productId,
        name,
        lotIds: standing.map((l) => l.id),
        remainingQty: standing
          .reduce((t, l) => t.add(l.remainingQty), new Prisma.Decimal(0))
          .toString(),
      });
    };
    const shape = (r: (typeof receipts)[number]) => ({
      productId: r.productId,
      reference: billNumber,
      ...lotShapeWhere(r.quantity, r.unitCost, r.intros),
    });
    const free = async (r: (typeof receipts)[number], extra: object) =>
      ((await tx.stockLot.findMany({ where: { ...shape(r), ...extra } })) ?? []).filter(
        (l) => !(l.notes ?? "").includes("(bill reversed;") && !lots.some((x) => x.id === l.id),
      );
    // Pass 1: every receipt's EXACT tuple first, so a legacy receipt never sees an exact one's lot.
    const unmatched: typeof receipts = [];
    for (const r of receipts) {
      const exact = await free(r, { purchaseDate: r.effectiveAt });
      if (exact.length > 0) lots.push(exact[0]);
      else unmatched.push(r);
    }
    // SA-808b: stock with no receipt row has no tuple of its own, so each plan line of a shortfall
    // product not already answered (by a lot taken above or an unmatched receipt of its shape)
    // joins pass 2 as a synthetic receipt — matched by (product, reference, qty, cost, bill date),
    // never by reference alone (SA-808 §2).
    const dec = (v: unknown) =>
      v == null ? "null" : new Prisma.Decimal(v as Prisma.Decimal).toString();
    const shapeKey = (productId: string, qty: unknown, cost: unknown) =>
      `${productId}|${dec(qty)}|${dec(cost)}`;
    const answered = new Map<string, number>();
    const bump = (k: string) => answered.set(k, (answered.get(k) ?? 0) + 1);
    for (const l of lots) bump(shapeKey(l.productId, l.qty, l.unitCost));
    for (const r of unmatched) bump(shapeKey(r.productId, r.quantity, r.unitCost));
    // No bill date ⇒ no exact match is possible: the shortfall's lots stay untouched.
    for (const [productId, { name, lines, intros }] of shortfalls) {
      if (!billDate) break;
      for (const line of lines) {
        // SA-1093: a lot already taken may carry the Boxes answers' shape.
        const scaled = convertedLotShape(line.qty, line.unitCost, intros ?? []);
        const k = [
          shapeKey(productId, line.qty, line.unitCost),
          shapeKey(productId, scaled.qty, scaled.unitCost),
        ].find((key) => (answered.get(key) ?? 0) > 0);
        if (k) {
          answered.set(k, (answered.get(k) ?? 0) - 1); // this line's lot is already accounted for
          continue;
        }
        unmatched.push({
          id: "",
          supplierId: null,
          effectiveAt: billDate, // unused: pass 2 matches the bill date
          productId,
          name,
          quantity: line.qty,
          unitCost: line.unitCost,
          intros,
        });
      }
    }
    // Pass 2 (legacy lots were stamped with the bill date): receipts that share a shape share
    // their candidates, so accept when there are no more candidates than receipts of that shape.
    const groups = new Map<string, typeof receipts>();
    for (const r of unmatched) {
      const key = `${r.productId}|${String(r.quantity)}|${String(r.unitCost)}|${packFactor(r.intros ?? [])}`;
      groups.set(key, [...(groups.get(key) ?? []), r]);
    }
    for (const group of groups.values()) {
      const found = await free(group[0], billDate ? { purchaseDate: billDate } : {});
      if (found.length > group.length) {
        if (action !== "voided") {
          throw ledgerGap(
            group[0].productId,
            group[0].name,
            `its stock lot for bill ${billNumber} cannot be identified.`,
            0,
            action,
          );
        }
        // Never guess which lot is the bill's: none is touched, and the audit row names them all.
        leave(group[0].productId, group[0].name, found);
        continue;
      }
      lots.push(...found); // none ⇒ no lot was ever made for these receipts: nothing to reverse
    }
    // SA-808c S1 (void only): a shortfall product's lot that carries the bill number but matches NO plan
    // line's shape (two partial receipt lots, an edited bill date, a legacy qty denomination) is left
    // alone, as before, but no longer silently: it is recorded for review. It stays OUT of `left`, the
    // zero-by-id repair list, because a manual lot sharing the number looks exactly the same.
    const strays: BillLotGroup[] = [];
    for (const [productId, { name }] of shortfalls) {
      const taken = new Set(lots.map((l) => l.id));
      for (const g of left) for (const id of g.lotIds) taken.add(id);
      const rest = (
        ((await tx.stockLot.findMany({ where: { productId, reference: billNumber } })) ??
          []) as typeof lots
      ).filter((l) => !(l.notes ?? "").includes("(bill reversed;") && !taken.has(l.id));
      if (rest.length > 0) {
        strays.push({
          productId,
          name,
          lotIds: rest.map((l) => l.id),
          remainingQty: rest
            .reduce((t, l) => t.add(l.remainingQty), new Prisma.Decimal(0))
            .toString(),
        });
      }
    }
    // Row 645 follow-up: since #3487 a sale never lowers a lot, so `qty - remainingQty` is always 0.
    // The ledger still moves: the units that left each product after the bill's receipt are shared
    // across that product's lots (oldest first, capped at the lot's size) for the note.
    const ledgerLeft = await qtyUsedSinceReceipt(
      tx,
      receipts.map((r) => ({
        productId: r.productId,
        effectiveAt: r.effectiveAt,
        createdAt: r.createdAt ?? r.effectiveAt,
      })),
    );
    const byAge = [...lots].sort(
      (a, b) => Number(a.purchaseDate ?? 0) - Number(b.purchaseDate ?? 0),
    );
    for (const lot of byAge) {
      const remaining = new Prisma.Decimal(lot.remainingQty);
      const lotQty = new Prisma.Decimal(lot.qty);
      const budget = ledgerLeft.get(lot.productId) ?? new Prisma.Decimal(0);
      const fromLedger = Prisma.Decimal.min(budget, lotQty);
      const lotSays = lotQty.sub(remaining);
      const consumed = Prisma.Decimal.max(lotSays, fromLedger);
      ledgerLeft.set(
        lot.productId,
        Prisma.Decimal.max(budget.sub(consumed), new Prisma.Decimal(0)),
      );
      if (consumed.lte(0)) {
        await tx.stockLot.delete({ where: { id: lot.id } });
      } else {
        await tx.stockLot.update({
          where: { id: lot.id },
          data: {
            remainingQty: 0,
            notes: `${lot.notes ? `${lot.notes} ` : ""}(bill reversed; up to ${consumed.toString()} already consumed)`,
          },
        });
      }
    }
    return { left, unmatched: strays };
  }

  /** The void itself, shared by both voidBill branches: refund drawn supplier credits, mark the bill VOID, release its PO. */
  private async markBillVoid(tx: any, bill: any, actor: ReturnType<typeof staffActor>) {
    const refunded = await this.refundDrawnSupplierCredits(tx, bill.id, actor);
    return tx.vendorBill.update({
      where: { id: bill.id },
      data: {
        status: "VOID" as any,
        ...this.totalPaidAfterRefund(bill, refunded),
        ...(await this.unlinkPurchaseOrderOnVoid(tx, bill)),
      },
    });
  }

  async voidBill(id: string, performedById?: string, reason?: string | null) {
    const bill = await this.prisma.forTenant().vendorBill.findUnique({
      where: { id },
      include: { items: { include: { product: true } } },
    });
    if (!bill) throw new NotFoundException("Bill not found");
    const actor = staffActor(performedById);
    // W-1504 R8: every void writes its row (not only a degraded one). `bill` is the pre-read the lock proves
    // unchanged, so it is the in-tx before; a released purchase order is a ref.
    const auditVoid = (
      tx: any,
      voided: { status: string; totalOwed: unknown; totalPaid: unknown },
    ) =>
      auditBillEvent(tx, {
        tenantId: this.prisma.getTenantId(),
        action: "supplier-bill.voided",
        bill,
        actor,
        before: bill,
        after: voided,
        reason,
        refs: bill.purchaseOrderId ? [{ type: "PurchaseOrder", id: bill.purchaseOrderId }] : [],
      });

    // RF-085: reverse stock movements when voiding a bill that was actually
    // RECEIVED. Status alone can't tell — recordPayment overwrites it to
    // PAID/PARTIAL, so a paid-but-never-received bill used to get a phantom
    // reversal (negative adjustment draining stock that was never added).
    // receivedDate is the receipt marker.
    // Guard (e): a PO-linked bill posted no stock, so a void has none to reverse.
    const needsReversal =
      (bill.status === "RECEIVED" || bill.status === "PARTIAL" || bill.status === "PAID") &&
      bill.receivedDate != null &&
      bill.purchaseOrderId == null;
    if (needsReversal) {
      // SA-767 L-1: the whole reversal tx re-runs on a 40P01 / 40001 / P2034 (nothing leaves the tx).
      const runBody = async (tx: any) => {
        await setStockLockTimeout(tx); // SA-767 R6: bound the bill row lock wait too
        await this.lockBillAndAssertReceiptState(tx, bill, true);
        await assertBillHasNoLiveCharges(tx, this.prisma.getTenantId() as string, id); // W-1483 P4a-2
        await this.assertBillPoHasNoPostedCharges(tx, bill); // PO-less today (needsReversal); kept if that changes
        await this.inventory.lockProducts(tx, this.productIdsOf(bill.items));
        // B846 sibling (SA-808 §5): the same append-only reversal revertToDraft writes — one signed
        // PURCHASE row per live receipt row, dated by documentStockDate (the tobacco filing sums
        // PURCHASE rows, so an ADJUSTMENT left the voided purchase counted), lots by full tuple.
        const rev = await this.appendBillReversals(tx, bill, performedById, "voided");

        const voided = await this.markBillVoid(tx, bill, actor);
        await auditVoid(tx, voided);
        return { voided, ...rev };
      };
      const out = await retryStockTx("vendorBills.voidBill", () =>
        this.prisma.tenantTransaction(runBody, STOCK_TX_OPTIONS),
      ).catch((err: unknown) => this.flagLedgerExcess(err, bill, "voided", performedById));
      // gapsDetected is additive (as in receive / revert): products whose cost history could not be
      // recomputed after a backdated reversal.
      return {
        ...out.voided,
        gapsDetected: out.gapsDetected,
        landedCostUnplaceable: out.landedCostUnplaceable,
      };
    }

    // Transactional (it used to be a bare update) so the credit refund and the
    // void land together — a void that took the credit back but failed to void
    // would be worse than either alone.
    return this.prisma.tenantTransaction(async (tx) => {
      // B285: a first receive committing between our pre-read and this write would leave its
      // stock on a VOID bill (nothing here reverses it) — lock and re-check like the branch above.
      await this.lockBillAndAssertReceiptState(tx, bill, true);
      await assertBillHasNoLiveCharges(tx, this.prisma.getTenantId() as string, id); // W-1483 P4a-2
      await this.assertBillPoHasNoPostedCharges(tx, bill);
      const voided = await this.markBillVoid(tx, bill, actor);
      await auditVoid(tx, voided);
      return voided;
    });
  }

  /**
   * SA-808c: an excess refusal is flagged for the repair census: one `vendor-bill.ledger-excess`
   * audit row (bill, product, posted, received), written AFTER the reversal tx rolled back so it
   * survives the refusal. A failed audit write never replaces the 409. Always rethrows `err`.
   */
  private async flagLedgerExcess(
    err: unknown,
    bill: { id: string; billNumber: string },
    action: BillReversalAction,
    performedById?: string,
  ): Promise<never> {
    const body = err instanceof ConflictException ? (err.getResponse() as any) : null;
    if (body?.ledgerExcess) {
      try {
        await this.prisma.auditLog.create({
          data: {
            tenantId: this.prisma.getTenantId() ?? null,
            userId: performedById ?? null,
            action: AUDIT_ACTIONS.VENDOR_BILL_LEDGER_EXCESS,
            entityType: "VendorBill",
            entityId: bill.id,
            meta: {
              billNumber: bill.billNumber,
              productId: body.productId,
              posted: body.ledgerExcess.posted,
              received: body.ledgerExcess.received,
              action,
            },
          },
        });
      } catch (auditErr) {
        this.logger.error(
          `ledger-excess flag for bill ${bill.id} not written: ${(auditErr as Error)?.message}`,
        );
      }
    }
    throw err;
  }

  /**
   * A voided bill lets go of its purchase order. The link is unique (one bill per PO),
   * so a VOID bill that kept it would leave the PO permanently unbillable — and the
   * operator's only way to bill the delivery again would be an UNLINKED bill, which
   * posts stock of its own on top of what the PO already received (a double count).
   * The old link is kept in the bill's notes so the audit trail isn't lost.
   */
  private async unlinkPurchaseOrderOnVoid(
    tx: Prisma.TransactionClient,
    bill: { purchaseOrderId: string | null; notes: string | null },
  ): Promise<{ purchaseOrderId?: null; notes?: string }> {
    if (!bill.purchaseOrderId) return {};
    const po = await tx.purchaseOrder.findUnique({
      where: { id: bill.purchaseOrderId },
      select: { poNumber: true },
    });
    const note = `Voided — unlinked from purchase order ${po?.poNumber ?? bill.purchaseOrderId}.`;
    return { purchaseOrderId: null, notes: bill.notes ? `${bill.notes}\n${note}` : note };
  }

  /** Keep the denormalised `totalPaid` in step with draws handed back to credit. */
  private totalPaidAfterRefund(bill: { totalPaid: unknown }, refunded: number) {
    if (refunded <= 0.001) return {};
    return { totalPaid: Math.max(0, roundMoney(Number(bill.totalPaid ?? 0) - refunded)) };
  }

  async findAll(
    supplierId?: string,
    status?: string,
    dateFrom?: string,
    dateTo?: string,
    search?: string,
    page = 1,
    limit = 20,
    needsMapping?: boolean,
  ) {
    const skip = (page - 1) * limit;
    // A DRAFT bill "needs mapping" when it has no line items at all (imported
    // bills) or any line not linked to a product — receiving it would skip
    // inventory/cost updates.
    const needsMappingOr = [{ items: { none: {} } }, { items: { some: { productId: null } } }];
    const where: any = {};
    if (supplierId) where.supplierId = supplierId;
    if (status && !needsMapping) {
      // W-3323: supplier credit pays a bill without moving its stored status, so Paid is judged by the amounts.
      const { totalOwed } = this.prisma.vendorBill.fields;
      const settled = {
        status: { in: ["RECEIVED", "PARTIAL"] },
        totalPaid: { gt: 0, gte: totalOwed },
      };
      where.AND = [status === "PAID" ? { OR: [{ status }, settled] } : { status, NOT: settled }];
    }
    if (dateFrom || dateTo) {
      where.billDate = {};
      if (dateFrom) where.billDate.gte = new Date(dateFrom);
      if (dateTo) where.billDate.lte = new Date(dateTo + "T23:59:59.999Z");
    }
    if (search) {
      // W-2214: the supplier's number is stored normalized (uppercase, no spaces), so "inv 1001" finds INV1001.
      const numberTerm = this.duplicateMatch.normalizeNumber(search);
      where.OR = [
        ...(numberTerm ? [{ supplierInvoiceNumber: { contains: numberTerm } }] : []),
        { billNumber: { contains: search, mode: "insensitive" } },
        { supplier: { name: { contains: search, mode: "insensitive" } } },
        { notes: { contains: search, mode: "insensitive" } },
      ];
    }
    if (needsMapping) {
      where.status = "DRAFT";
      where.AND = [...(where.AND ?? []), { OR: needsMappingOr }];
    }
    const [data, total, needsMappingCount] = await Promise.all([
      this.prisma.forTenant().vendorBill.findMany({
        where,
        include: {
          supplier: { select: { id: true, name: true } },
          purchaseOrder: { select: { id: true, poNumber: true } },
          payments: { orderBy: { createdAt: "desc" }, take: 1 },
          items: {
            include: { product: { select: { id: true, name: true, sku: true, unit: true } } },
          },
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip,
        take: limit,
      }),
      this.prisma.forTenant().vendorBill.count({ where }),
      this.prisma.forTenant().vendorBill.count({ where: { status: "DRAFT", OR: needsMappingOr } }),
    ]);
    const out = await takenOutOfStock(this.prisma, data);
    return {
      data: data.map((b) => markTakenOut(withSupplierNumber(b), out)),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit), needsMappingCount },
    };
  }

  async findOne(id: string) {
    const bill = await this.prisma.forTenant().vendorBill.findUnique({
      where: { id },
      include: {
        supplier: true,
        purchaseOrder: { select: { id: true, poNumber: true, status: true } },
        payments: { orderBy: { createdAt: "desc" } },
        items: {
          include: {
            // Widened ONLY here (not the list endpoint, not other write
            // sites) so the bill detail page can tell whether a mapped
            // product has variants and show a "Generic — split into
            // variants?" affordance. Additive fields only — response shape
            // stays backward-compatible for every other consumer.
            product: {
              select: {
                id: true,
                name: true,
                variantName: true,
                nameIsWhole: true,
                sku: true,
                unit: true,
                parentProductId: true,
                parent: { select: { name: true, tenantId: true } },
                // ACTIVE children only: the badge invites a split, and stock
                // can only ever be assigned to an active variant — counting
                // deactivated ones would offer the affordance on a generic
                // whose only variant is deleted.
                _count: { select: { variants: { where: { isActive: true } } } },
              },
            },
          },
        },
      },
    });
    if (!bill) throw new NotFoundException("Vendor bill not found");
    // B1211: another business's family never lends its name.
    const tenantId = this.prisma.getTenantId();
    for (const { product } of bill.items ?? [])
      if (product)
        (product as { parent: unknown }).parent = tenantSafeParentView(product.parent, tenantId);
    const shared = await sharedPaymentGroups(this.prisma.forTenant(), bill.payments ?? []);
    for (const p of bill.payments ?? [])
      (p as { correctable?: boolean }).correctable =
        isCashBillPayment(p) && !shared.has(p.paymentGroupId ?? "");
    const named = await this.withLookalike(withSupplierNumber(bill));
    return markTakenOut(named, await takenOutOfStock(this.prisma, [bill]));
  }

  // ─── Product Mapping Memory ───────────────────────────────────────────────────

  /**
   * `ProductMapping`'s compound key (`@@unique([supplierName, rawDescription])`)
   * has NO tenantId — it is a GLOBAL key. An `upsert` on that key can hit
   * another tenant's row: tenant B correcting the same (supplier,
   * description) pair as tenant A either 500s on the collision or silently
   * overwrites A's mapping. Go tenant-scoped instead: look up this tenant's
   * own row first, update it by id if found, otherwise attempt a create and
   * swallow ONLY a P2002 on that create (another tenant already holds the
   * global key) — log it and return gracefully rather than 500 the
   * operator's correction. Any other error still rethrows.
   */
  async saveProductMapping(supplierName: string, rawDescription: string, productId: string | null) {
    // Prisma DROPS `undefined` filter keys, so a missing supplierName or
    // rawDescription would turn the lookup below into "this tenant's FIRST
    // mapping" and then repoint an unrelated raw description at the wrong
    // product. The controller's `SaveProductMappingDto` rejects that at the
    // HTTP boundary; this keeps every other caller honest too.
    if (typeof supplierName !== "string" || typeof rawDescription !== "string") {
      throw new BadRequestException("supplierName and rawDescription are required");
    }
    // 681 site 8: a non-null productId must be this tenant's own product (null clears the mapping).
    if (productId) await assertRefsInTenant(this.prisma, { productIds: [productId] });
    const existing = await this.prisma.forTenant().productMapping.findFirst({
      where: { supplierName, rawDescription },
    });
    let mapping: any;
    if (existing) {
      mapping = await this.prisma.forTenant().productMapping.update({
        where: { id: existing.id },
        data: { productId },
      });
    } else {
      const data: SaveProductMappingDto = { supplierName, rawDescription, productId };
      try {
        mapping = await this.prisma.forTenant().productMapping.create({ data });
      } catch (e) {
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
          this.logger.debug(
            `saveProductMapping: P2002 on create for (${supplierName}, ${rawDescription}) — another tenant already holds this global mapping key`,
          );
          mapping = null;
        } else {
          throw e;
        }
      }
    }

    // Dual-write into ProductAlias — tenant-scoped and normalized, the
    // eventual replacement for the legacy global-keyed table above — but
    // ONLY when the supplier name actually resolves to a real Supplier. The
    // scan flow must NEVER learn under the "" any-supplier scope: that scope
    // is reserved for batch-import's own any-supplier aliases, and writing
    // there from an unresolved-supplier correction would let it wrongly
    // answer for every other supplier too. Clearing a match (productId null)
    // unlearns instead of learning null.
    const supplierId = await this.resolveSupplierId(supplierName);
    if (supplierId) {
      if (productId) {
        await this.productAlias.learn(supplierId, rawDescription, { productId });
      } else {
        await this.productAlias.unlearn(supplierId, rawDescription);
      }
    }

    return mapping;
  }

  async getProductMappings(supplierName: string) {
    return this.prisma.forTenant().productMapping.findMany({
      where: { supplierName },
      include: { product: { select: { id: true, name: true, sku: true, unit: true } } },
    });
  }

  /** Resolve a supplier's raw scanned name to a real Supplier via the shared scorer. */
  private async resolveSupplierId(supplierRaw: string | null | undefined): Promise<string | null> {
    if (!supplierRaw) return null;
    const suppliers = await this.prisma.forTenant().supplier.findMany({
      where: { isActive: true },
      select: { id: true, name: true },
    });
    return matchSupplier(supplierRaw, suppliers)?.id ?? null;
  }

  /**
   * Phase-2 server-side matching: resolve the supplier's raw name to a real
   * Supplier, then match every line against three tiers in priority order —
   * a learned `ProductAlias` (this supplier, falling back to the ""
   * any-supplier scope), the legacy `ProductMapping` table, then the fuzzy
   * composed-name matcher. Runs on BOTH the fresh-scan path and a re-scanned
   * cache hit (see `rematchPriorScan`) so a just-taught alias applies on the
   * very next scan of the same document.
   */
  private async matchItems(
    supplierRaw: string | null | undefined,
    items: any[],
  ): Promise<{ supplierId: string | null; items: any[] }> {
    const supplierId = await this.resolveSupplierId(supplierRaw);

    const [catalogRows, mappingRows, aliasMap] = await Promise.all([
      this.prisma.forTenant().product.findMany({
        select: {
          id: true,
          name: true,
          sku: true,
          barcode: true,
          unitSku: true,
          kind: true,
          isActive: true,
          variantName: true,
          nameIsWhole: true,
          parentProductId: true,
          // tenantId only for the cross-tenant check below (B1211).
          parent: { select: { name: true, tenantId: true } },
        },
      }),
      this.prisma.forTenant().productMapping.findMany({
        include: {
          product: {
            select: {
              id: true,
              name: true,
              sku: true,
              barcode: true,
              variantName: true,
              nameIsWhole: true,
              parentProductId: true,
              parent: { select: { name: true, tenantId: true } },
            },
          },
        },
      }),
      this.productAlias.resolveMany(
        supplierId,
        items.map((item) => item.extractedName ?? ""),
      ),
    ]);

    // B1211: a parent that belongs to another tenant never lends its name to a composed product name.
    const tenantId = this.prisma.getTenantId();
    const products = catalogRows.map((p) => ({
      ...p,
      parent: tenantSafeParentView(p.parent, tenantId),
    }));
    const allMappings = mappingRows.map((m) => ({
      ...m,
      product: m.product
        ? { ...m.product, parent: tenantSafeParentView(m.product.parent, tenantId) }
        : m.product,
    }));

    // Build mapping index keyed by supplierName → rawDescription (lowercase)
    const mappingIndex: Record<
      string,
      Record<string, { productId: string | null; productName: string | null }>
    > = {};
    for (const m of allMappings) {
      if (!mappingIndex[m.supplierName]) mappingIndex[m.supplierName] = {};
      mappingIndex[m.supplierName][m.rawDescription.toLowerCase()] = {
        productId: m.productId,
        productName: m.product ? composedProductName(m.product) : null,
      };
    }

    const supplierName = supplierRaw ?? "";
    const supplierMappings = supplierName ? (mappingIndex[supplierName] ?? {}) : {};

    // Rarity-weighted token weights over the composed catalog names — computed
    // once for the whole scan, reused per line.
    const weights = buildTokenWeights(products);

    const matched = items.map((item) => {
      const raw: string = item.extractedName ?? "";
      const rawLower = raw.toLowerCase();

      // 0. Learned alias — tenant-scoped and normalized, takes priority over
      //    the legacy mapping tier below. Supplier-specific beats the ""
      //    any-supplier fallback (resolveMany already applied that order).
      const aliasTarget: AliasTarget | undefined = aliasMap.get(raw);
      if (aliasTarget?.productId) {
        const product = products.find((p) => p.id === aliasTarget.productId);
        return {
          ...item,
          matchedProductId: aliasTarget.productId,
          matchedProductName: product ? composedProductName(product) : null,
          confidence: "high",
          matchSource: "alias",
        };
      }

      // 1. Exact mapping hit (learned from previous corrections) — learned
      //    mappings stay authoritative, no candidates.
      if (supplierMappings[rawLower]?.productId) {
        const m = supplierMappings[rawLower];
        return {
          ...item,
          matchedProductId: m.productId,
          matchedProductName: m.productName,
          confidence: "high",
          matchSource: "memory",
        };
      }

      // 2-3. Composed-name / rarity-weighted fuzzy matching against the catalog.
      const match = matchLine(raw, item.sku ?? null, products, weights);
      return { ...item, ...match };
    });

    return { supplierId, items: matched };
  }

  /**
   * Extract a supplier invoice, and keep every part of it: the document, the
   * verbatim model output, and the keys that identify it. The scan was
   * previously stateless — abandoning a review lost the extraction and the
   * spend, and nothing recorded that a document had been seen at all.
   *
   * Re-uploading bytes already scanned returns the stored payload WITHOUT
   * calling the model: instant, free, and the strongest duplicate signal there
   * is. Neither persistence nor storage may fail the scan — by the time either
   * runs the operator's document has already been read, and that is the part
   * worth keeping.
   */
  async scanInvoice(files: ScanInvoiceFile[], scannedById?: string) {
    // SA-1102 A-4 M3: tenant first. A tenantless call is refused before any read, so a request id is never looked up
    // in another business and a 404 cannot tell the caller whether it exists anywhere.
    this.platformConfig.requireAiTenant();
    const fileHash = hashFile(files.map((f) => f.buffer));
    const prior = await this.findScanByHash(fileHash);
    if (prior) return this.rematchPriorScan(prior);

    // SA-1102: the business's own key is used for a bill scan ONLY (and only when set); every other scan runs on
    // RouteFlow's key. A business key Anthropic refuses fails the scan; it is not retried on RouteFlow's key.
    const businessKey = await this.systemConfig.get("anthropic.apiKey");
    // SA-1035: the model is read ONCE per scan and used for the call, both usage records and the stored scan row, so
    // the row says what was actually called even if the setting changes mid-scan.
    const {
      key: apiKey,
      model,
      source,
    } = await this.platformConfig.prepareAiCall("bill_scan", businessKey);
    // F-1102-T: no key at all is not something the business can set up; it reads as "not available right now".
    if (!apiKey || apiKey.length === 0) throw aiNotAvailableException();

    // ── Phase 0: Normalise inputs ─────────────────────────────────────────────
    // Multi-page invoices arrive as N images (HEIC from iPhone, JPEG, PNG, etc.)
    // or one PDF. HEIC isn't a Claude vision media type, so convert it to JPEG
    // server-side with sharp before sending. PDFs go through as-is via the
    // `document` content block.
    const fileContentBlocks: any[] = [];
    const skippedPages: number[] = [];
    for (let pageNo = 0; pageNo < files.length; pageNo++) {
      const f = files[pageNo];
      const isPdf = f.mimeType === "application/pdf";
      if (isPdf) {
        fileContentBlocks.push({
          type: "document",
          source: {
            type: "base64",
            media_type: "application/pdf",
            data: f.buffer.toString("base64"),
          },
        });
        continue;
      }
      // HEIC / HEIF → JPEG via sharp (libvips). Strip orientation metadata via
      // .rotate() so iPhone photos show right-side up to Claude.
      const isHeic = f.mimeType === "image/heic" || f.mimeType === "image/heif";
      let buf = f.buffer;
      let mediaType: "image/jpeg" | "image/png" | "image/gif" | "image/webp" = f.mimeType as any;
      if (isHeic) {
        try {
          buf = await sharp(f.buffer).rotate().jpeg({ quality: 85 }).toBuffer();
          mediaType = "image/jpeg";
        } catch (e) {
          // One unreadable page must not discard the readable ones — skip it
          // and disclose the gap in the result notes.
          this.logger.error(`scanInvoice: HEIC→JPEG conversion failed: ${(e as Error).message}`);
          skippedPages.push(pageNo + 1);
          continue;
        }
      }
      fileContentBlocks.push({
        type: "image",
        source: {
          type: "base64",
          media_type: mediaType,
          data: buf.toString("base64"),
        },
      });
    }
    if (fileContentBlocks.length === 0) {
      throw new BadRequestException(
        "Couldn't read any of the uploaded images. Try exporting them as JPEG and re-uploading.",
      );
    }

    // Phase 1 uses Haiku — cheap OCR, no catalog reasoning required at this step.
    // maxRetries:0 — the SDK's default retry (2, each getting its own fresh
    // 110s window) would let a single scan run ~3x past the timeout below,
    // well past the client's 120s abandon point. The UI already has an
    // explicit per-invoice Retry button; that's the intended retry path.
    const anthropic = new Anthropic({ apiKey, maxRetries: 0 });

    const promptText = `Extract data from this supplier invoice and return JSON only (no markdown, no explanation).

The invoice may span MULTIPLE pages — each input image/PDF is one page of the same invoice. Combine all line items across all pages into one items[] array. Use the supplier/invoice#/date/totals from whichever page they appear on (usually page 1 for header, last page for totals).

Return exactly this structure:
{
  "supplier": string or null,
  "invoiceNumber": string or null,
  "invoiceDate": "YYYY-MM-DD" or null,
  "expenseDescription": one-line summary or null,
  "expenseCategory": one of: "Food & Beverage", "Supplies", "Utilities", "Transport", "Marketing", "Equipment", "Maintenance", "Professional Services", "Other",
  "items": [
    {
      "extractedName": "exact product name as written on invoice",
      "sku": "item code / SKU / product number printed on the line, exactly as written, or null if none",
      "packSize": units per box/case/pack as a number ONLY when the line explicitly shows one (e.g. "12x330ml" -> 12, "24 CT" -> 24, "1X6X4OZ" -> 6), else null — NEVER guess or infer,
      "qty": quantity as a number (REQUIRED — read directly from invoice; default 1 only if completely absent),
      "unitCost": unit price as a number (if not shown, calculate lineTotal / qty),
      "lineTotal": line total as a number or null
    }
  ],
  "subtotal": number or null,
  "tax": number or null,
  "total": number or null,
  "notes": any issues or null
}

IMPORTANT: Always read the actual quantity from each line item. Do not default to 1 unless the invoice truly shows no quantity. Return ONLY the JSON object.`;

    // Phase 1 uses Haiku — cheap OCR, no catalog reasoning required at this step.
    // Typed failures instead of opaque 500s: the client switches on `code`.
    // Per-request timeout stays under the client's 120s so the server doesn't
    // keep paying for a scan the browser already abandoned (the SDK retries
    // 429/5xx internally before we map the error).
    let message: Anthropic.Message;
    const startedAt = Date.now();
    try {
      message = await anthropic.messages.create(
        {
          model,
          max_tokens: AI_SCAN_MAX_TOKENS,
          // Bill scanning is extraction, not reasoning: low effort keeps Haiku 5.5's adaptive thinking short and cheap.
          output_config: { effort: "low" },
          messages: [
            {
              role: "user",
              content: [...fileContentBlocks, { type: "text", text: promptText }],
            },
          ],
        },
        { timeout: 110_000 },
      );
    } catch (err) {
      const status = (err as { status?: number })?.status;
      this.logger.error(`scanInvoice: Anthropic call failed (status ${status}): ${String(err)}`);
      await this.platformConfig.recordAiUsage({
        tenantId: this.prisma.getTenantId(),
        feature: "ocr.vendor_bill",
        model,
        success: false,
      });
      // F-1102-T: only the business's OWN key is the business's to fix; RouteFlow's refused key reads as unavailable.
      if (status === 401 || status === 403) throw aiKeyRefusedException(source);
      // Non-transient 4xx (bad/oversized/corrupt image, malformed request) —
      // retrying the SAME file will fail identically, unlike a real outage
      // or rate-limit (429/5xx), so don't tell the user to "try again".
      if (status !== undefined && status >= 400 && status < 500 && status !== 429) {
        throw new BadRequestException({
          message:
            "The scanner couldn't process this file. Try a clearer photo or re-export as JPEG.",
          code: API_ERROR_CODES.AI_SCAN_REJECTED,
        });
      }
      throw new ServiceUnavailableException({
        message: "The AI scanner is temporarily unavailable. Try again in a minute.",
        code: API_ERROR_CODES.AI_UNAVAILABLE,
      });
    }
    const scanDurationMs = Date.now() - startedAt;

    // The call succeeded, so the spend is real — record it even if parsing
    // the response fails below.
    await this.platformConfig.recordAiUsage({
      tenantId: this.prisma.getTenantId(),
      feature: "ocr.vendor_bill",
      model,
      inputTokens: message.usage?.input_tokens ?? 0,
      outputTokens: message.usage?.output_tokens ?? 0,
    });

    const rawText = firstText(message.content);
    if (rawText === null) {
      throw new UnprocessableEntityException({
        message: "The AI scanner returned an unexpected response. Try again.",
        code: API_ERROR_CODES.AI_PARSE_FAILED,
      });
    }

    let parsed: Record<string, unknown>;
    try {
      let text = rawText.trim();
      text = text
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```\s*$/i, "")
        .trim();
      if (!text.startsWith("{")) {
        const match = text.match(/\{[\s\S]*\}/);
        if (match) text = match[0];
      }
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch (_e) {
      this.logger.error(`scanInvoice: failed to parse AI response. Raw output:\n${rawText}`);
      throw new UnprocessableEntityException({
        message: "Couldn't read the scan result. Try again — a retry usually works.",
        code: API_ERROR_CODES.AI_PARSE_FAILED,
      });
    }
    // Disclose pages that were skipped (unreadable HEIC) in the result notes.
    if (skippedPages.length > 0) {
      const skipNote = `Page${skippedPages.length === 1 ? "" : "s"} ${skippedPages.join(", ")} couldn't be read (HEIC conversion failed) and ${skippedPages.length === 1 ? "was" : "were"} skipped — re-export as JPEG if lines are missing.`;
      const priorNotes = typeof parsed.notes === "string" ? parsed.notes.trim() : "";
      parsed.notes = priorNotes ? `${priorNotes} ${skipNote}` : skipNote;
    }

    // ── Phase 2: Server-side supplier + product matching (free, instant) ──
    const { supplierId, items } = await this.matchItems(
      typeof parsed.supplier === "string" ? parsed.supplier : null,
      (parsed.items as any[]) ?? [],
    );

    const result = { ...parsed, items, supplierId };
    const scan = await this.persistScan({
      files,
      fileHash,
      parsed,
      items,
      result,
      scanDurationMs,
      model,
      scannedById,
      supplierId,
    });
    return { ...result, scanId: scan?.id ?? null };
  }

  /**
   * W-3070: per supplier, the newest bill posted from an EARLIER scan with this scan's lines, whose saved total is
   * the paper's. For the scan window's warning only, so only the scan route asks (the batch import keeps nothing).
   * Saving keeps its own lookup (`assertNoPostedLineMatch`). Rejects when it fails or runs out of time (the database
   * ends a slow query); the route turns that into no warning.
   */
  async sameLinesBills(scanId: string | null): Promise<SameLinesBill[]> {
    if (!scanId) return [];
    return await this.prisma.tenantTransaction(
      async (tx) => {
        await tx.$executeRaw`SET LOCAL statement_timeout = '2s'`;
        const own = await tx.invoiceScan.findFirst({
          where: { id: scanId },
          select: { tenantId: true, lineFingerprint: true, total: true },
        });
        if (!own?.lineFingerprint || own.total === null) return [];
        const bills = await tx.vendorBill.findMany({
          where: {
            status: { not: "VOID" },
            totalOwed: own.total,
            scans: {
              some: {
                // With the fingerprint, this reaches the (tenantId, lineFingerprint) index.
                tenantId: own.tenantId,
                id: { not: scanId },
                status: "POSTED",
                lineFingerprint: own.lineFingerprint,
              },
            },
          },
          select: {
            id: true,
            billNumber: true,
            billDate: true,
            totalOwed: true,
            supplierId: true,
          },
          orderBy: { createdAt: "desc" },
          distinct: ["supplierId"],
        });
        return bills.map((bill: any) => ({
          billId: bill.id,
          number: bill.billNumber,
          date: bill.billDate,
          total: roundMoney(Number(bill.totalOwed)),
          supplierId: bill.supplierId,
        }));
      },
      // No free connection within 2 s is the same answer: no warning.
      { maxWait: SAME_LINES_TIMEOUT_MS },
    );
  }

  /**
   * The stored payload for bytes already scanned, shaped exactly like a fresh
   * scan so existing clients see no difference beyond the extra `priorScan`
   * block. A read failure here is not worth failing on — the caller simply pays
   * for a re-scan.
   */
  private async findScanByHash(fileHash: string) {
    let scan;
    try {
      scan = await this.prisma.forTenant().invoiceScan.findFirst({
        where: { fileHash, status: { not: "DISCARDED" } },
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          createdAt: true,
          status: true,
          vendorBillId: true,
          supplierInvoiceNumber: true,
          total: true,
          extractedPayload: true,
          vendorBill: { select: { billNumber: true } },
        },
      });
    } catch (e) {
      this.logger.error(`scanInvoice: prior-scan lookup failed: ${(e as Error).message}`);
      return null;
    }
    const payload = scan?.extractedPayload;
    if (!scan || typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      return null;
    }

    const priorScan: PriorScanSummary = {
      scanId: scan.id,
      scannedAt: scan.createdAt,
      status: scan.status,
      vendorBillId: scan.vendorBillId ?? null,
      billNumber: scan.vendorBill?.billNumber ?? null,
      supplierInvoiceNumber: scan.supplierInvoiceNumber ?? null,
      total: scan.total == null ? null : Number(scan.total),
    };
    return { ...(payload as Record<string, unknown>), scanId: scan.id, priorScan } as Record<
      string,
      any
    >;
  }

  /**
   * A cached scan's payload was matched (or not) against whatever aliases and
   * mappings existed at scan time. A rescan is exactly the moment an operator
   * expects a just-taught correction to apply, so strip the stale match
   * fields and re-run `matchItems` in memory before returning — the stored
   * `extractedPayload` (fingerprints, scan history) is never rewritten.
   */
  private async rematchPriorScan(prior: Record<string, any>): Promise<Record<string, any>> {
    const rawItems: any[] = Array.isArray(prior.items) ? prior.items : [];
    const strippedItems = rawItems.map((item: any) => {
      const { matchedProductId, matchedProductName, confidence, candidates, matchSource, ...rest } =
        item ?? {};
      return rest;
    });
    const supplierRaw = typeof prior.supplier === "string" ? prior.supplier : null;
    const { supplierId, items } = await this.matchItems(supplierRaw, strippedItems);
    return { ...prior, items, supplierId };
  }

  /** Record the scan and file it under all three duplicate keys. Never throws. */
  private async persistScan(args: {
    files: ScanInvoiceFile[];
    fileHash: string;
    parsed: Record<string, unknown>;
    items: any[];
    result: Record<string, unknown>;
    scanDurationMs: number;
    /** The model the scan actually called (required: the stored row never guesses it). */
    model: string;
    scannedById?: string;
    supplierId?: string | null;
  }): Promise<{ id: string } | null> {
    const { files, fileHash, parsed, items, result } = args;
    try {
      const invoiceNumber = normalizeInvoiceNumber(
        typeof parsed.invoiceNumber === "string" ? parsed.invoiceNumber : null,
      );
      const scan = await this.prisma.forTenant().invoiceScan.create({
        data: {
          fileName: files[0]?.fileName ?? null,
          mimeType: files[0]?.mimeType ?? null,
          byteSize: files.reduce((sum, f) => sum + f.buffer.length, 0),
          pageCount: files.length,
          fileHash,
          extractedPayload: result as unknown as Prisma.InputJsonValue,
          model: args.model,
          scanDurationMs: args.scanDurationMs,
          supplierNameRaw: typeof parsed.supplier === "string" ? parsed.supplier : null,
          supplierId: args.supplierId ?? null,
          supplierInvoiceNumber: invoiceNumber || null,
          invoiceDate: this.parseDate(parsed.invoiceDate as string | null),
          subtotal: this.moneyOrNull(parsed.subtotal),
          tax: this.moneyOrNull(parsed.tax),
          total: this.moneyOrNull(parsed.total),
          lineCount: items.length,
          lineFingerprint: lineFingerprint(items, parsed.total as number | null),
          scannedById: args.scannedById ?? null,
        },
        select: { id: true },
      });

      const fileKey = await this.storeScanFiles(scan.id, files);
      if (fileKey) {
        await this.prisma
          .forTenant()
          .invoiceScan.update({ where: { id: scan.id }, data: { fileKey } });
      }
      return scan;
    } catch (e) {
      this.logger.error(`scanInvoice: failed to persist scan: ${(e as Error).message}`);
      return null;
    }
  }

  /**
   * Store the pages as received (not the sharp-converted copies) and return the
   * FIRST page's key — `fileKey` is singular, so the remaining pages live
   * alongside it under the same `invoice-scans/<scanId>/` prefix and are found
   * by `pageCount`. Returns null on any failure: the extraction is what the
   * operator is waiting for, the file is a convenience.
   */
  private async storeScanFiles(scanId: string, files: ScanInvoiceFile[]): Promise<string | null> {
    try {
      const keys = await Promise.all(
        files.map((f, i) => {
          const ext = SCAN_FILE_EXTENSIONS[f.mimeType] ?? "bin";
          const key = `invoice-scans/${scanId}/${i + 1}.${ext}`;
          return this.storage.upload(key, f.buffer, f.mimeType);
        }),
      );
      return keys[0] ?? null;
    } catch (e) {
      this.logger.error(
        `scanInvoice: failed to store scan ${scanId} files: ${(e as Error).message}`,
      );
      return null;
    }
  }

  /** Every document ever read, newest first — including the reviews nobody finished. */
  async listScans(status?: string, page = 1, limit = 20) {
    if (
      status &&
      !INVOICE_SCAN_STATUSES.includes(status as (typeof INVOICE_SCAN_STATUSES)[number])
    ) {
      throw new BadRequestException(
        `Unknown scan status "${status}" — expected one of ${INVOICE_SCAN_STATUSES.join(", ")}.`,
      );
    }
    const where = status ? { status: status as any } : {};
    const [data, total] = await Promise.all([
      this.prisma.forTenant().invoiceScan.findMany({
        where,
        select: INVOICE_SCAN_LIST_SELECT,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.forTenant().invoiceScan.count({ where }),
    ]);
    return { data, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  async getScan(id: string) {
    const scan = await this.prisma.forTenant().invoiceScan.findUnique({
      where: { id },
      include: {
        supplier: { select: { id: true, name: true } },
        vendorBill: { select: { id: true, billNumber: true, status: true } },
      },
    });
    if (!scan) throw new NotFoundException("Invoice scan not found");
    // A missing or unreachable file must not hide the extraction behind it.
    const fileUrl = scan.fileKey
      ? await this.storage.presignedUrl(scan.fileKey).catch(() => null)
      : null;
    return { ...scan, fileUrl };
  }

  async recordPayment(
    id: string,
    dto: { amount: number; method: string; reference?: string; notes?: string },
    performedById?: string,
    idempotencyKey?: string,
  ) {
    // F10-004: reject non-positive amounts. A negative/zero payment would reduce
    // totalPaid and could flip the bill's status, corrupting AP balances. The
    // controller DTO (@IsPositive) covers HTTP; this guards direct callers too.
    if (!(roundMoney(Number(dto.amount)) > 0)) {
      throw new BadRequestException({
        code: API_ERROR_CODES.SUPPLIER_PAYMENT_NOT_POSITIVE,
        message: "Payment amount must be greater than zero.",
      });
    }
    const billInclude = {
      supplier: { select: { id: true, name: true } },
      payments: { orderBy: { createdAt: "desc" as const } },
      items: {
        include: { product: { select: { id: true, name: true, sku: true, unit: true } } },
      },
    };
    // W-3005: the saved id is the payment's, so a payment since moved off the bill answers 410.
    const replay = createReplay({
      ...this.paymentReplay(idempotencyKey),
      scope: "vendorBillPayment",
      body: { billId: id, ...dto },
      load: async (paymentId) => {
        const bill = await this.prisma.forTenant().vendorBill.findFirst({
          where: { payments: { some: { id: paymentId } } },
          include: billInclude,
        });
        return bill;
      },
    });
    const saved = await replay.before();
    if (saved) return saved;
    const write = async (tx: any) => {
      // B285: lock the bill BEFORE reading its payments — two concurrent payments both read the
      // same alreadyPaid, both passed the remaining-balance check, and one overwrote totalPaid;
      // a void racing a payment un-voided the bill. Everything below reads fresh under the lock.
      await lockBillRows(tx, this.prisma.getTenantId(), [id]);
      const bill = await tx.vendorBill.findUnique({ where: { id }, include: { payments: true } });
      if (!bill) throw new NotFoundException("Bill not found");
      if (bill.status === "VOID") {
        throw new ConflictException({
          code: API_ERROR_CODES.BILL_VOID,
          message: "This bill is void and can't take a payment.",
        });
      }
      const alreadyPaid = roundMoney(bill.payments.reduce((s, p) => s + Number(p.amount), 0));
      const remaining = roundMoney(Number(bill.totalOwed) - alreadyPaid);
      // `billId` is a REQUEST ECHO (SA-634 exception): the path id the caller sent, read from no row.
      if (remaining <= 0) {
        throw new BadRequestException({
          code: API_ERROR_CODES.SUPPLIER_PAYMENT_FULLY_PAID,
          message: "Bill already fully paid",
          billId: id,
        });
      }
      const amount = roundMoney(Number(dto.amount));
      if (amount > remaining + 0.001) {
        throw new BadRequestException({
          code: API_ERROR_CODES.SUPPLIER_PAYMENT_OVER_BALANCE,
          message: `Payment amount exceeds the remaining balance of ${roundMoney(remaining).toFixed(2)}.`,
          remaining,
        });
      }
      const payment = await tx.billPayment.create({
        data: {
          vendorBillId: id,
          amount,
          method: dto.method as any,
          reference: dto.reference,
          // Was silently discarded here — the DTO accepted it but this create()
          // never read it back off dto, so every note an operator typed vanished.
          notes: dto.notes ?? null,
        },
      });
      const newPaid = roundMoney(alreadyPaid + amount);
      const newStatus = newPaid >= Number(bill.totalOwed) - 0.001 ? "PAID" : "PARTIAL";
      const updated = await tx.vendorBill.update({
        where: { id },
        data: { totalPaid: newPaid, status: newStatus as any },
        include: billInclude,
      });
      // W-1504 R8: `bill` was read under the row lock above.
      await auditBillEvent(tx, {
        tenantId: this.prisma.getTenantId(),
        action: "supplier-bill.payment-recorded",
        bill,
        actor: staffActor(performedById),
        before: bill,
        after: updated,
        refs: [{ type: "BillPayment", id: payment.id }],
      });
      return { id: payment.id, updated };
    };
    const done = await this.prisma.tenantTransaction((tx) => replay.inTx(tx, () => write(tx)));
    return "twin" in done ? replay.replay(done.twin) : done.updated;
  }

  /** W-3005: what both supplier-payment routes answer to a repeated Idempotency-Key. */
  private paymentReplay(key?: string) {
    return {
      prisma: this.prisma,
      idempotency: this.idempotency,
      key,
      conflict: {
        code: API_ERROR_CODES.SUPPLIER_PAYMENT_KEY_CONFLICT,
        idField: "savedPaymentId",
        message:
          "Your first try was saved, so nothing was recorded this time. Check the saved payment, then record only what is missing.",
      },
      gone: {
        code: API_ERROR_CODES.SUPPLIER_PAYMENT_REPLAY_TARGET_REMOVED,
        message:
          "The payment from your first try has since been removed or moved to supplier credit, so nothing was recorded this time. Check the bill and the supplier's credit before you pay again.",
      },
    };
  }

  /**
   * B288 (SA-814 R5-3): the exit that void / revert / delete send an operator to when a bill carries
   * CASH (409 BILL_HAS_PAYMENTS) — take one payment off the bill and hold it as on-account supplier
   * credit, so the money is neither kept on a dead bill nor destroyed.
   *
   * ONE transaction under the bill row lock: one `SupplierCredit` equal to the payment (same method and
   * reference), dated (`receivedAt`) at the ORIGINAL payment's `paidAt` (SA-814n: the supplier
   * statement counts a credit at `receivedAt`, so the cash stays on the day it left), then the payment
   * row is removed. The bill's `totalPaid` and status are recomputed from its remaining payments, by the
   * same arithmetic as recordPayment (never from the old column): at or past the total → PAID, some →
   * PARTIAL, none → back to the receipt lifecycle (DRAFT never received, else RECEIVED / PARTIAL by
   * line receipts; VOID stays VOID). The new credit is a fresh row, so no existing credit is read or
   * written here. Credit DRAWS are not movable (void / delete hand them back to their credit).
   */
  async movePaymentToSupplierCredit(billId: string, paymentId: string, performedById?: string) {
    return this.prisma.tenantTransaction(async (tx) => {
      await lockBillRows(tx, this.prisma.getTenantId(), [billId]);
      const { bill, payment } = await loadCashPayment(tx, billId, paymentId);
      if (!bill.supplierId) {
        throw new ConflictException({
          code: API_ERROR_CODES.BILL_PAYMENT_NO_SUPPLIER,
          message: "This bill has no supplier, so there is no account to hold the credit.",
        });
      }
      const amount = roundMoney(Number(payment.amount));
      const credit = await tx.supplierCredit.create({
        data: {
          supplierId: bill.supplierId,
          amount,
          balance: amount,
          method: payment.method,
          reference: payment.reference ?? null,
          notes: `Moved from bill ${bill.billNumber}${payment.notes ? ` — ${payment.notes}` : ""}`,
          receivedAt: payment.paidAt,
        },
      });
      // Money is conserved only if BOTH writes land: a delete that matched nothing rolls the credit back.
      const removed = await tx.billPayment.deleteMany({
        where: { id: payment.id, vendorBillId: billId },
      });
      if (removed.count !== 1) {
        throw new ConflictException({
          code: API_ERROR_CODES.BILL_STATE_CHANGED,
          message:
            "This bill was just changed by someone else (received, reverted, voided, paid or edited) — reload it and try again.",
        });
      }
      const remaining = bill.payments.filter((p) => p.id !== payment.id);
      const updated = await settleBill(tx, bill, remaining, {
        supplier: { select: { id: true, name: true } },
        payments: { orderBy: { createdAt: "desc" } },
        items: {
          include: { product: { select: { id: true, name: true, sku: true, unit: true } } },
        },
      });
      // W-1504 R8 / SA-Q3: the row keeps its stored action and gains the v1 envelope; its old keys move to `extra`.
      await auditBillEvent(tx, {
        tenantId: this.prisma.getTenantId(),
        action: "vendor-bill.payment-moved-to-credit",
        bill,
        actor: staffActor(performedById),
        before: bill,
        after: updated,
        refs: [
          { type: "BillPayment", id: payment.id },
          { type: "SupplierCredit", id: credit.id },
        ],
        extra: {
          billNumber: bill.billNumber,
          paymentId: payment.id,
          supplierCreditId: credit.id,
          amount,
          paidAt: payment.paidAt,
          method: payment.method,
          statusBefore: bill.status,
          statusAfter: updated.status,
        },
      });
      return { bill: updated, supplierCredit: credit };
    });
  }

  billPaymentImpact(billId: string, paymentId: string, amount?: number) {
    return billPaymentImpact(this.prisma, billId, paymentId, amount);
  }

  /** W-3629: a payment typed wrong is changed, or removed when `dto` is null. */
  correctBillPayment(
    billId: string,
    paymentId: string,
    dto: CorrectBillPaymentDto | null,
    performedById?: string,
  ) {
    return correctBillPayment(this.prisma, billId, paymentId, dto, performedById);
  }

  /**
   * The AP mirror of `InvoicesService.recordStandalonePayment`: one lump-sum
   * supplier payment allocated across N of that supplier's bills, all sharing
   * one `paymentGroupId` so the group reads as a single event. Any amount left
   * unallocated becomes a `SupplierCredit` rather than a rejection — the
   * operator paid what they paid.
   *
   * Landmine 1: eligibility per bill is `totalOwed − totalPaid > 0.001`,
   * ALWAYS arithmetic against the ledger (this bill's own `BillPayment` rows),
   * never `VendorBillStatus` — PARTIAL is written both for a short receipt and
   * for a part payment, so it cannot tell you what's actually owed.
   *
   * Everything happens in one transaction: an allocation to a bill belonging
   * to a different supplier, or exceeding what a bill can still take, or the
   * allocations summing past `totalAmount`, throws and rolls back the whole
   * group — nothing is half-written.
   */
  async recordSupplierPayment(
    dto: RecordSupplierPaymentDto,
    performedById?: string,
    idempotencyKey?: string,
  ) {
    // Resolve the supplier through the tenant-scoped client first, exactly as
    // getSupplierStatement does. Without it an unknown id surfaces as a raw
    // Prisma FK error (500) from the SupplierCredit write below, and another
    // tenant's id would mint a credit row nobody can ever see or spend.
    const supplier = await this.prisma.forTenant().supplier.findUnique({
      where: { id: dto.supplierId },
    });
    if (!supplier) throw new NotFoundException("Supplier not found");

    const requestedTotal = roundMoney(dto.allocations.reduce((s, a) => s + Number(a.amount), 0));
    if (requestedTotal > dto.totalAmount + 0.001) {
      // SA-634: `allocatedTotal` is THIS pre-transaction `requestedTotal` (not the in-transaction accumulator of the same name
      // further down), and `totalAmount` is the request's UNROUNDED value, so a half-cent overage stays visible.
      throw new BadRequestException({
        code: API_ERROR_CODES.SUPPLIER_ALLOCATIONS_EXCEED_PAYMENT,
        message: `Allocations total ${roundMoney(requestedTotal).toFixed(2)} exceed the payment amount of ${roundMoney(Number(dto.totalAmount)).toFixed(2)}.`,
        allocatedTotal: requestedTotal,
        totalAmount: Number(dto.totalAmount),
      });
    }

    const replay = createReplay({
      ...this.paymentReplay(idempotencyKey),
      scope: "supplierPayment",
      body: dto,
      load: (groupId) => this.loadSupplierPayment(groupId, dto),
    });
    const saved = await replay.before();
    if (saved) return saved;

    const paymentGroupId = randomUUID();
    const paidAt = paidInstantOf(dto.paidAt, await tenantTimeZone(this.prisma)); // SA-943: tenant-local day, today = now

    const write = async (tx: any) => {
      // B285: lock EVERY allocated bill (sorted) before reading any payments, so a recordPayment /
      // voidBill racing this apply can't leave a stale alreadyPaid or a payment on a void bill.
      await lockBillRows(
        tx,
        this.prisma.getTenantId(),
        dto.allocations.map((a) => a.vendorBillId),
      );
      const payments: any[] = [];
      const bills: { id: string; status: string; totalPaid: number }[] = [];
      const refs: AuditRef[] = [];
      let allocatedTotal = 0;

      for (const alloc of dto.allocations) {
        const amount = roundMoney(Number(alloc.amount));
        if (amount <= 0.001) continue;

        const bill = await tx.vendorBill.findUnique({
          where: { id: alloc.vendorBillId },
          include: { payments: true },
        });
        if (!bill) throw new NotFoundException(`Bill ${alloc.vendorBillId} not found`);
        // Highest-risk guard in this method: money must never land on another
        // supplier's bill. Checked per allocation, not once for the group.
        if (bill.supplierId !== dto.supplierId) {
          throw new BadRequestException({
            code: API_ERROR_CODES.SUPPLIER_ALLOCATION_WRONG_SUPPLIER,
            message: `Bill ${bill.billNumber} does not belong to the selected supplier.`,
            billId: bill.id,
            billNumber: bill.billNumber,
          });
        }
        // The ONE status comparison this method makes, and the only one it may:
        // VOID is unambiguous. A voided bill keeps its totalOwed and gets no
        // offsetting payment rows, so the arithmetic below still reports a
        // balance — and the update further down would overwrite VOID with
        // PAID/PARTIAL, resurrecting a cancelled bill (whose stock was already
        // reversed) into AP with real cash on it. Reachable as a race: another
        // operator voids the bill between the modal loading it and submitting.
        // Mirrors bookkeeping.payBillFully and invoices' recordStandalonePayment.
        if (bill.status === "VOID") {
          throw new BadRequestException({
            code: API_ERROR_CODES.SUPPLIER_ALLOCATION_BILL_VOID,
            message: `Bill ${bill.billNumber} is void and cannot be paid.`,
            billId: bill.id,
            billNumber: bill.billNumber,
          });
        }

        // The ledger, exactly as recordPayment does — never the denormalised
        // totalPaid column, and never bill.status (landmine 1).
        const alreadyPaid = roundMoney(
          bill.payments.reduce((s: number, p: any) => s + Number(p.amount), 0),
        );
        const remaining = roundMoney(Number(bill.totalOwed) - alreadyPaid);
        if (amount > remaining + 0.001) {
          throw new BadRequestException({
            code: API_ERROR_CODES.SUPPLIER_ALLOCATION_OVER_BALANCE,
            message: `Allocation of ${roundMoney(amount).toFixed(2)} to bill ${bill.billNumber} exceeds its remaining balance of ${roundMoney(remaining).toFixed(2)}.`,
            billId: bill.id,
            billNumber: bill.billNumber,
            amount,
            remaining,
          });
        }

        const payment = await tx.billPayment.create({
          data: {
            vendorBillId: bill.id,
            amount,
            method: dto.method,
            paidAt,
            reference: dto.reference ?? null,
            notes: dto.notes ?? null,
            paymentGroupId,
          },
        });
        payments.push(payment);
        refs.push(
          { type: "VendorBill", id: bill.id, label: bill.billNumber },
          { type: "BillPayment", id: payment.id },
        );
        allocatedTotal = roundMoney(allocatedTotal + amount);

        const newPaid = roundMoney(alreadyPaid + amount);
        // Same rule as recordPayment — arithmetic, never a status precondition.
        const newStatus = newPaid >= Number(bill.totalOwed) - 0.001 ? "PAID" : "PARTIAL";
        const updated = await tx.vendorBill.update({
          where: { id: bill.id },
          data: { totalPaid: newPaid, status: newStatus as any },
        });
        bills.push({
          id: updated.id,
          status: updated.status,
          totalPaid: Number(updated.totalPaid),
        });
      }

      // Overpayment is on-account credit, not a rejection: the operator paid
      // what they paid. Mirrors recordStandalonePayment's excess -> AdvancePayment.
      const excess = roundMoney(dto.totalAmount - allocatedTotal);
      if (excess > 0.001) {
        const credit = await tx.supplierCredit.create({
          data: {
            // W-3005: kept wholly as credit, the group's id is all a repeat can look up.
            ...(payments.length ? {} : { id: paymentGroupId }),
            supplierId: dto.supplierId,
            amount: excess,
            balance: excess,
            method: dto.method,
            reference: dto.reference ?? null,
            notes: dto.notes ?? null,
            receivedAt: paidAt,
          },
        });
        refs.push({ type: "SupplierCredit", id: credit.id });
      }
      // W-1504 R8: one row on the supplier for the whole group; each bill, payment and the excess credit is a ref.
      await auditSupplierPayment(tx, {
        tenantId: this.prisma.getTenantId(),
        supplierId: dto.supplierId,
        actor: staffActor(performedById),
        amount: roundMoney(Number(dto.totalAmount)),
        allocated: allocatedTotal,
        refs,
        extra: { paymentGroupId },
      });

      return { id: paymentGroupId, payments, excess: Math.max(0, excess), bills };
    };
    const done = await this.prisma.tenantTransaction((tx) => replay.inTx(tx, () => write(tx)));
    if ("twin" in done) return replay.replay(done.twin);
    const { id: _id, ...result } = done;
    return { paymentGroupId, ...result };
  }

  /**
   * The answer of a saved lump-sum payment, read back by its group. "Removed" is judged from saved rows only,
   * never from `dto` (it may be a changed body): no payment rows and no credit with the group's id.
   */
  private async loadSupplierPayment(paymentGroupId: string, dto: RecordSupplierPaymentDto) {
    const applied = dto.allocations
      .map((a) => roundMoney(Number(a.amount)))
      .filter((amount) => amount > 0.001);
    const rows = await this.prisma.forTenant().vendorBill.findMany({
      where: { payments: { some: { paymentGroupId } } },
      select: { id: true, status: true, totalPaid: true, payments: { where: { paymentGroupId } } },
    });
    const payments = rows.flatMap((b) => b.payments);
    const db = this.prisma.forTenant();
    if (!payments.length && !(await db.supplierCredit.count({ where: { id: paymentGroupId } })))
      return null;
    const excess = roundMoney(dto.totalAmount - applied.reduce((s, a) => roundMoney(s + a), 0));
    return {
      paymentGroupId,
      payments,
      excess: excess > 0.001 ? excess : 0,
      bills: rows.map(({ id, status, totalPaid }) => ({
        id,
        status,
        totalPaid: Number(totalPaid),
      })),
    };
  }

  /**
   * Pure read: a running-balance timeline for one supplier — bills (up) and
   * real cash movements (down) merged and sorted by date. `outstanding` is
   * `Σ(totalOwed − totalPaid)` over non-VOID bills — arithmetic, never status
   * (landmine 1); VOID itself is unambiguous so it's the one status this file
   * ever filters on.
   *
   * A `SupplierCredit`'s ORIGINAL amount is counted as a "down" movement the
   * moment it is created (that cash genuinely left the operator's hand then).
   * When it is later drawn against a bill (auto-apply), the resulting
   * `BillPayment` carries `supplierCreditId` and is deliberately EXCLUDED from
   * the timeline's payment rows — it is not new money, just the same dollars
   * already counted being matched to a bill, and counting both would
   * double-subtract it. The test is the FK, never the `reference` text: that
   * field is operator-typed on both money paths, so matching a
   * `"SUPPLIER_CREDIT-"` prefix would let a real cash payment disappear from
   * the timeline while still counting toward `totalPaid`. The bill's own
   * `totalPaid` still reflects the draw (via the normal per-bill payments
   * relation), so `outstanding` stays correct either way.
   */
  getPoReconciliation(poId: string) {
    return loadPoReconciliation(this.prisma, poId);
  }

  async getSupplierStatement(supplierId: string) {
    const supplier = await this.prisma.forTenant().supplier.findUnique({
      where: { id: supplierId },
    });
    if (!supplier) throw new NotFoundException("Supplier not found");

    const [bills, credits] = await Promise.all([
      this.prisma.forTenant().vendorBill.findMany({
        where: { supplierId, status: { not: "VOID" as any } },
        include: { payments: true },
        orderBy: [{ billDate: "asc" }, { createdAt: "asc" }],
      }),
      this.prisma.forTenant().supplierCredit.findMany({
        where: { supplierId },
        orderBy: { receivedAt: "asc" },
      }),
    ]);

    type Row = {
      id: string;
      date: Date;
      type: "BILL" | "PAYMENT" | "CREDIT";
      description: string;
      amount: number; // signed: bills +, payments/credits -
      billId?: string;
      billNumber?: string;
      paymentGroupId?: string | null;
    };
    const rows: Row[] = [];

    let totalOwed = 0;
    let totalPaid = 0;
    for (const b of bills) {
      const owed = Number(b.totalOwed);
      const paid = roundMoney(b.payments.reduce((s: number, p: any) => s + Number(p.amount), 0));
      totalOwed = roundMoney(totalOwed + owed);
      totalPaid = roundMoney(totalPaid + paid);

      rows.push({
        id: b.id,
        date: b.billDate ?? b.createdAt,
        type: "BILL",
        description: `Bill ${b.billNumber}`,
        amount: owed,
        billId: b.id,
        billNumber: b.billNumber,
      });

      for (const payment of b.payments as any[]) {
        if (payment.supplierCreditId) continue;
        rows.push({
          id: payment.id,
          date: payment.paidAt,
          type: "PAYMENT",
          description: `Payment on ${b.billNumber}`,
          amount: -Number(payment.amount),
          billId: b.id,
          billNumber: b.billNumber,
          paymentGroupId: payment.paymentGroupId ?? null,
        });
      }
    }

    let creditBalance = 0;
    for (const credit of credits) {
      if (Number(credit.amount) === 0) continue; // W-3629: made by a payment typed wrong, since corrected
      creditBalance = roundMoney(creditBalance + Number(credit.balance));
      rows.push({
        id: credit.id,
        date: credit.receivedAt,
        type: "CREDIT",
        description: credit.notes || "Overpayment held as account credit",
        amount: -Number(credit.amount),
      });
    }

    rows.sort((a, b) => a.date.getTime() - b.date.getTime());

    let running = 0;
    const timeline = rows.map((row) => {
      running = roundMoney(running + row.amount);
      return { ...row, balance: running };
    });

    return {
      supplierId,
      timeline,
      totalOwed,
      totalPaid,
      outstanding: roundMoney(totalOwed - totalPaid),
      creditBalance,
    };
  }

  async delete(id: string, performedById?: string) {
    const bill = await this.prisma.forTenant().vendorBill.findUnique({
      where: { id },
      include: { items: { select: { id: true, qtyReceived: true } } },
    });
    if (!bill) throw new NotFoundException("Bill not found");
    const actor = staffActor(performedById);
    await this.prisma.tenantTransaction(async (tx) => {
      // B285: same lock + re-check as receive — a receive committing after our DRAFT check would
      // otherwise leave its stock behind a deleted bill.
      // B288: the lock's FIRST statement refuses cash payments (409 BILL_HAS_PAYMENTS). The status
      // refusal follows it, so a part-paid PARTIAL/PAID bill gets the 409 that says how to proceed.
      await this.lockBillAndAssertReceiptState(tx, bill, true);
      await assertBillHasNoChargeRows(tx, this.prisma.getTenantId() as string, id); // W-1483 P4a-2: any charge row
      if (isPostedBill(bill)) {
        throw new ConflictException({
          code: API_ERROR_CODES.BILL_POSTED_USE_VOID,
          message: billPostedUseVoidMessage(bill.status),
        });
      }
      // A DRAFT bill can legitimately carry auto-applied credit draws — give
      // that money back before its payment rows are destroyed with the bill.
      await this.refundDrawnSupplierCredits(tx, id, actor);
      await tx.billPayment.deleteMany({ where: { vendorBillId: id } });
      // Parent-scoped like update() (consistency, and defensive: the FK already cascades, but a
      // child-scoped delete would miss NULL-tenant legacy lines).
      await tx.vendorBill.update({ where: { id }, data: { items: { deleteMany: {} } } });
      await tx.vendorBill.delete({ where: { id } });
      // W-1504 R8: `bill` is the pre-read the lock above proved unchanged.
      await auditBillEvent(tx, {
        tenantId: this.prisma.getTenantId(),
        action: "supplier-bill.deleted",
        bill,
        actor,
        before: bill,
        after: null,
      });
    });
    return { success: true };
  }

  async bulkDelete(ids: string[], performedById?: string) {
    if (!ids || ids.length === 0) throw new BadRequestException("No IDs provided");
    const actor = staffActor(performedById);
    // Only DRAFT or VOID bills go. B285: decided INSIDE the tx, behind the bill row locks — a
    // receive committing after a pre-tx status read would otherwise leave its stock behind a
    // deleted bill.
    return this.prisma.tenantTransaction(async (tx) => {
      await lockBillRows(tx, this.prisma.getTenantId(), ids);
      const bills = await tx.vendorBill.findMany({
        where: { id: { in: ids } },
        select: {
          id: true,
          status: true,
          billNumber: true,
          totalOwed: true,
          totalPaid: true,
          receivedDate: true,
        },
      });
      // W-1504 PR-6 R15: posted bills (received, part-paid, paid, or voided after a receipt) are skipped and named.
      const byStatus = bills.filter((b) => !isPostedBill(b));
      const skipped: {
        id: string;
        billNumber: string;
        reason: string;
        code?: string;
        amount?: number;
        status?: string;
      }[] = bills
        .filter((b) => !byStatus.includes(b))
        .map((b) => ({
          id: b.id,
          billNumber: b.billNumber,
          reason: billPostedUseVoidMessage(b.status),
          code: API_ERROR_CODES.BILL_POSTED_USE_VOID,
          status: b.status,
        }));
      // B288: per-bill outcome, as for status — a bill carrying CASH payments is skipped (BILL_HAS_PAYMENTS +
      // amount), the rest of the batch still goes. Decided under the row locks, before any write.
      const cashRows = byStatus.length
        ? await tx.billPayment.findMany({
            where: {
              vendorBillId: { in: byStatus.map((b) => b.id) },
              supplierCreditId: null,
              method: { not: PaymentMethod.CREDIT_NOTE },
            },
            select: { vendorBillId: true, amount: true, method: true, supplierCreditId: true },
          })
        : [];
      // W-1483 P4a-2: a bill any PO charge row references (the FK is RESTRICT) is skipped, the rest of the batch goes.
      const charged = byStatus.length
        ? await billsWithChargeRows(
            tx,
            this.prisma.getTenantId() as string,
            byStatus.map((b) => b.id),
          )
        : new Map<string, boolean>();
      const deletable = byStatus.filter((b) => {
        if (charged.has(b.id)) {
          skipped.push({
            id: b.id,
            billNumber: b.billNumber,
            reason: billHasPoChargesMessage(charged.get(b.id) === true),
            code: API_ERROR_CODES.BILL_HAS_PO_CHARGES,
          });
          return false;
        }
        const refusal = billCashPaidRefusal(
          (cashRows ?? []).filter((p: any) => p.vendorBillId === b.id && isCashBillPayment(p)),
        );
        if (!refusal) return true;
        skipped.push({
          id: b.id,
          billNumber: b.billNumber,
          reason: refusal.message,
          code: refusal.code,
          amount: refusal.amount,
        });
        return false;
      });
      if (deletable.length > 0) {
        const deletableIds = deletable.map((b) => b.id);
        // B291: take ONE sorted lock over every credit any of these bills drew from, BEFORE the
        // per-bill refunds. Locking per bill takes credits in bill order, which can invert against a
        // concurrent create that locks the same credits in (receivedAt, id) order (40P01).
        const allDraws = await tx.billPayment.findMany({
          where: { vendorBillId: { in: deletableIds }, supplierCreditId: { not: null } },
          select: { supplierCreditId: true },
        });
        await lockSupplierCredits(tx, this.prisma.getTenantId(), {
          creditIds: (allDraws ?? []).map((d: any) => d.supplierCreditId),
        });
        // Same reason as delete(): auto-applied credit goes back before the
        // draw rows are destroyed. Already-VOID bills refunded nothing left.
        for (const billId of deletableIds) {
          await this.refundDrawnSupplierCredits(tx, billId, actor);
        }
        await tx.billPayment.deleteMany({ where: { vendorBillId: { in: deletableIds } } });
        for (const billId of deletableIds) {
          await tx.vendorBill.update({
            where: { id: billId },
            data: { items: { deleteMany: {} } },
          });
        }
        await tx.vendorBill.deleteMany({ where: { id: { in: deletableIds } } });
        // W-1504 R8: one row per deleted bill, each `before` read under the row locks above.
        for (const b of deletable) {
          await auditBillEvent(tx, {
            tenantId: this.prisma.getTenantId(),
            action: "supplier-bill.deleted",
            bill: b,
            actor,
            before: b,
            after: null,
          });
        }
      }
      return {
        deleted: deletable.length,
        skipped,
      };
    });
  }
}
