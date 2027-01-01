import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { ImportFileStatus, type ImportQueueItem, type VendorBill } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import { PrismaService } from "../prisma/prisma.service";
import { billLinesTotal } from "../vendor-bills/bill-lines-total";
import { VendorBillsService } from "../vendor-bills/vendor-bills.service";
import {
  DuplicateMatchService,
  formatSupplierInvoiceNote,
  normalizeInvoiceNumber,
} from "./duplicate-match.service";
import { matchSupplier } from "./supplier-match";
import type { UpdateBatchItemDto } from "./dto/update-batch-item.dto";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { requireTenantContext } from "../common/require-tenant-context";
import { startOfCalendarDay, undatedDay } from "../common/calendar-date";
import { tenantTimeZone } from "../common/tenant-time-zone";

/** The actual shape vendor-bills.scanInvoice returns (see its prompt schema + line matcher). */
type ScanConfidence = "high" | "medium" | "low" | "none";
interface ScanLine {
  extractedName?: string;
  qty?: number;
  unitCost?: number;
  lineTotal?: number | null;
  matchedProductId?: string | null;
  matchedProductName?: string | null;
  confidence?: ScanConfidence;
  /** Set once the operator has explicitly mapped or dismissed this line in the review UI. */
  reviewed?: boolean;
  sku?: string | null;
  packSize?: number | null;
  /** Ranked weak-match suggestions when the scanner didn't auto-assign (see product-matcher.ts). */
  candidates?: Array<{ productId: string; name: string; sku: string | null; score: number }>;
}
interface ExtractedInvoice {
  supplier?: string | null;
  invoiceNumber?: string | null;
  invoiceDate?: string | null;
  subtotal?: number | null;
  tax?: number | null;
  total?: number | null;
  items?: ScanLine[];
  notes?: string | null;
  /** Bills a person said this invoice is not (W-3087). */
  notDuplicateOf?: string[];
}

type HeldBill = Pick<VendorBill, "id" | "billNumber" | "supplierInvoiceNumber" | "taxAmount">;
type HeldRow = Pick<ImportQueueItem, "invoiceNumber" | "supplierMatchId" | "duplicateOfInvoiceId">;

/** The bills that held rows point at. */
async function heldBills(prisma: PrismaService, ids: Array<string | null | undefined>) {
  const rows: HeldBill[] = await prisma.forTenant().vendorBill.findMany({
    where: { id: { in: ids.filter((id): id is string => !!id) } },
    select: { id: true, billNumber: true, supplierInvoiceNumber: true, taxAmount: true },
  });
  return new Map(rows.map((b) => [b.id, b]));
}

/**
 * A duplicate match is closed only when the row's number is STORED on that bill. Without a number it
 * is a guess, and a number read out of a bill's notes is a reading: a person can overrule both.
 */
function canDismiss(invoiceNumber: string | null, bill: HeldBill | undefined): boolean {
  if (!invoiceNumber) return true;
  const number = normalizeInvoiceNumber(invoiceNumber);
  return !!bill && normalizeInvoiceNumber(bill.supplierInvoiceNumber) !== number;
}

/** W-3478: with no supplier, number and total matched. A bill that now holds its tax newly matches: one press frees it. */
function canFree(row: HeldRow, bill: HeldBill | undefined): boolean {
  const newlyHeld = bill ? Number(bill.taxAmount) > 0 : !!row.duplicateOfInvoiceId;
  return canDismiss(row.invoiceNumber, bill) || (!row.supplierMatchId && newlyHeld);
}

/**
 * B666: `{ packSize }` for a scanned line that printed a whole units-per-case above 1; `{}` otherwise (no
 * pack, 1, or a value that is not a whole number is NOT guessed at: the line keeps today's pieces path).
 */
export function packSizeOf(raw: unknown): { packSize?: number } {
  const n = Number(raw);
  return raw != null && Number.isInteger(n) && n > 1 ? { packSize: n } : {};
}

/**
 * W-3478: the read tax that is owed on top of the lines, else 0. The printed total decides: the tax counts when it
 * brings the bill nearer to that total, and above it only by rounding (a cent per line, at least 0.05). Without a
 * total, the printed subtotal must equal the lines.
 */
function taxOnTop(
  tax: number,
  lines: number,
  total: number,
  subtotal: number,
  lineCount: number,
): number {
  const over = roundMoney(lines + tax - total);
  const fits = total
    ? over <= Math.max(5, lineCount) / 100 && Math.abs(over) < Math.abs(roundMoney(total - lines))
    : subtotal === lines && tax <= lines;
  return tax > 0 && fits ? tax : 0;
}

/** The date the scan read, or null when it read none or an unreadable one. */
function invoiceDateOf(raw: string | null | undefined): Date | null {
  const date = raw ? new Date(raw) : null;
  return date && !isNaN(date.getTime()) ? date : null;
}

/**
 * W-2016: the one rule for "this line still waits for a person": not reviewed AND (no product, or the
 * product is only the scanner's guess, i.e. confidence is not "high" or missing). An operator pick
 * sets high + reviewed; Keep custom sets reviewed.
 */
function lineNeedsReview(l: ScanLine): boolean {
  return !l.reviewed && (!l.matchedProductId || l.confidence !== "high");
}

/** Numeric confidence per line, to store a representative (worst-case) value. */
const CONF_SCORE: Record<ScanConfidence, number> = { high: 1, medium: 0.66, low: 0.33, none: 0 };

/**
 * The `duplicate` payload VendorBillsService.create attaches to its 409.
 * `matchedBy`/`billNumber` are optional because the parse is defensive over a
 * plain 409 body; a payload without `matchedBy` is treated as NOT identity.
 */
interface DuplicateVendorBill {
  billId: string;
  billNumber?: string;
  billDate?: Date | null;
  resumable: boolean;
  matchedBy?: "number" | "fuzzy" | "own";
}

function duplicateVendorBillConflict(err: unknown): DuplicateVendorBill | null {
  if (!(err instanceof ConflictException)) return null;
  const response = err.getResponse() as {
    code?: string;
    duplicate?: DuplicateVendorBill;
    savedBillId?: string;
  };
  // The row's key already made a bill (from a body that has since changed): that bill is the row's.
  if (response?.code === API_ERROR_CODES.VENDOR_BILL_KEY_CONFLICT && response.savedBillId)
    return { billId: response.savedBillId, resumable: true, matchedBy: "own" };
  if (response?.code !== API_ERROR_CODES.DUPLICATE_VENDOR_BILL || !response.duplicate?.billId)
    return null;
  return response.duplicate;
}

/** receive()'s own idempotency guard — exactly what a resumed bill can race into. */
function isAlreadyReceived(err: unknown): boolean {
  if (!(err instanceof ConflictException)) return false;
  const response = err.getResponse();
  const message =
    typeof response === "string" ? response : (response as { message?: unknown })?.message;
  return typeof message === "string" && message.toLowerCase().includes("already received");
}

const BILL_GONE_MESSAGE =
  "This row's bill was voided or deleted while it was being posted. Post it again to make a new one.";

/** receive()'s answer for a bill voided, or deleted, since this post made or found it. */
function isBillGone(err: unknown): boolean {
  if (err instanceof NotFoundException) return err.message === "Bill not found";
  const response = err instanceof ConflictException && (err.getResponse() as { code?: string });
  return !!response && response.code === API_ERROR_CODES.BILL_VOID;
}

/**
 * Batch invoice import (spec §4): upload many files, process them into a queue
 * with per-file status (CLEAN / NEEDS_REVIEW / DUPLICATE), then "Finish: post N
 * bills" — which creates a vendor bill per resolved item and RECEIVES it (stock +
 * costing come for free from the existing vendor-bill path). The AI extraction is
 * the existing vendor-bills.scanInvoice (reused, never edited); duplicate
 * detection reuses Phase 2's secondary match. A true background worker (Bull) is
 * a follow-up — the queue persists per-file status so processing is resumable.
 */
@Injectable()
export class BatchImportService {
  private readonly logger = new Logger(BatchImportService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly vendorBills: VendorBillsService,
    private readonly dupMatch: DuplicateMatchService,
  ) {}

  /** Open a new batch. */
  async createBatch(dto: { kind?: string; createdById?: string }) {
    const tenantId = requireTenantContext(this.prisma);
    return this.prisma.forTenant().importBatch.create({
      data: {
        tenantId,
        kind: dto.kind ?? "BATCH_BILLS",
        status: "PROCESSING",
        createdById: dto.createdById ?? null,
      },
    });
  }

  /**
   * Scan one uploaded file into the batch queue and classify it. The client
   * uploads N files (each call scans one); the user can leave and review the
   * queue when done.
   */
  async scanAndRecord(
    batchId: string,
    files: Array<{ buffer: Buffer; mimeType: string }>,
    filename?: string,
  ) {
    const tenantId = requireTenantContext(this.prisma);
    await this.getBatchOrThrow(batchId, tenantId);
    const item = await this.prisma.forTenant().importQueueItem.create({
      data: {
        tenantId,
        batchId,
        filename: filename ?? null,
        mimeType: files[0]?.mimeType ?? null,
        status: "PROCESSING",
      },
    });

    try {
      const extracted = (await this.vendorBills.scanInvoice(files)) as ExtractedInvoice;
      return await this.classifyAndPersist(item.id, batchId, extracted);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Extraction failed";
      await this.prisma.forTenant().importQueueItem.update({
        where: { id: item.id },
        data: { status: "FAILED", errorMessage: message },
      });
      await this.recomputeBatch(batchId);
      throw new BadRequestException(message);
    }
  }

  /**
   * Derive the queue status from what's still outstanding. A dup always wins;
   * otherwise CLEAN requires every line matched, no low-confidence matches
   * left unconfirmed, AND — when the scan actually detected a supplier name —
   * that name resolved to exactly one Supplier record. A detected-but-unlinked
   * supplier is exactly as blocking as an unmatched line: posting silently
   * with no supplier is the defect this replaces.
   */
  private deriveStatus(params: {
    unmatchedLines: number;
    supplierUnresolved: boolean;
    lowConfidence?: boolean;
    dupId?: string | null;
  }): ImportFileStatus {
    if (params.dupId) return "DUPLICATE";
    if (params.unmatchedLines > 0 || params.supplierUnresolved || params.lowConfidence) {
      return "NEEDS_REVIEW";
    }
    return "CLEAN";
  }

  /** Classify an extracted scan into CLEAN / NEEDS_REVIEW / DUPLICATE and persist. */
  private async classifyAndPersist(itemId: string, batchId: string, extracted: ExtractedInvoice) {
    const invoiceNumber = extracted.invoiceNumber ?? null;
    const total = Number(extracted.total ?? 0);
    const issueDate =
      invoiceDateOf(extracted.invoiceDate) ??
      undatedDay(startOfCalendarDay(new Date(), await tenantTimeZone(this.prisma)));
    const lines = extracted.items ?? [];

    // A line is unmatched if the scanner found no product for it (confidence "none").
    const unmatched = lines.filter((l) => !l.matchedProductId).length;
    const matched = lines.filter((l) => l.matchedProductId);
    const lowConfidence = lines.some(lineNeedsReview);
    const overallConfidence = matched.length
      ? Math.min(...matched.map((l) => CONF_SCORE[l.confidence ?? "none"]))
      : null;

    // Resolve the extracted supplier name to a real Supplier so postBatch can
    // actually link the bill (previously this was never written — every
    // batch-imported bill posted with no supplier at all).
    const suppliers = await this.prisma.forTenant().supplier.findMany({
      where: { isActive: true },
      select: { id: true, name: true },
    });
    const matchedSupplier = extracted.supplier
      ? matchSupplier(extracted.supplier, suppliers)
      : null;
    const supplierUnresolved = !!extracted.supplier && !matchedSupplier;

    // Supplier invoices must be checked against OUR vendor bills, never the
    // customer Invoice table (money owed BY us vs TO us — see
    // duplicate-match.service.ts's class doc for why the two must not cross).
    const dup = await this.dupMatch.findVendorBillDuplicate({
      supplierId: matchedSupplier?.id ?? null,
      number: invoiceNumber,
      total,
      issueDate,
    });

    const status = this.deriveStatus({
      unmatchedLines: unmatched,
      supplierUnresolved,
      lowConfidence,
      dupId: dup?.id ?? null,
    });

    const item = await this.prisma.forTenant().importQueueItem.update({
      where: { id: itemId },
      data: {
        status,
        extractedPayload: extracted as object,
        supplierName: extracted.supplier ?? null,
        supplierMatchId: matchedSupplier?.id ?? null,
        invoiceNumber,
        total: roundMoney(total).toFixed(2),
        unmatchedLines: unmatched,
        confidence: overallConfidence != null ? overallConfidence.toFixed(4) : null,
        // Denormalized pointer, no FK (see the model's schema comment) — now
        // points at the matched VendorBill, not a customer Invoice.
        duplicateOfInvoiceId: dup?.id ?? null,
      },
    });
    // Each processed file counts against the AI-scan meter (cap check is a
    // billing-owned follow-up; the queue never loses files at the cap).
    await this.prisma.forTenant().importBatch.update({
      where: { id: batchId },
      data: { meteredScans: { increment: 1 } },
    });
    await this.recomputeBatch(batchId);
    return item;
  }

  /** Compute the client-facing "what's still pending" fields without persisting them. */
  private annotateItem<T extends { extractedPayload: unknown; supplierMatchId: string | null }>(
    item: T,
  ) {
    const payload = (item.extractedPayload ?? {}) as ExtractedInvoice;
    const lines = payload.items ?? [];
    const unreviewedLines = lines.filter(lineNeedsReview).length;
    const supplierUnresolved = !!payload.supplier && !item.supplierMatchId;
    return { ...item, unreviewedLines, supplierUnresolved };
  }

  /** Batch + its queue items (for the review UI). */
  async getBatch(id: string) {
    const tenantId = requireTenantContext(this.prisma);
    const batch = await this.getBatchOrThrow(id, tenantId);
    const items = await this.prisma.forTenant().importQueueItem.findMany({
      where: { batchId: id, tenantId },
      orderBy: { createdAt: "asc" },
    });
    const isHeld = (i: { status: string }) => i.status === "DUPLICATE";
    const bills = await heldBills(
      this.prisma,
      items.filter(isHeld).map((i) => i.duplicateOfInvoiceId),
    );
    return {
      batch,
      items: items.map((item) => {
        const bill = bills.get(item.duplicateOfInvoiceId!);
        return {
          ...this.annotateItem(item),
          duplicateBillNumber: bill?.billNumber,
          canDismiss: isHeld(item) && canFree(item, bill),
        };
      }),
    };
  }

  /** Recent batches, most-active first (restores the operator's place after a page refresh). */
  async listBatches() {
    const tenantId = requireTenantContext(this.prisma);
    return this.prisma.forTenant().importBatch.findMany({
      where: { tenantId },
      orderBy: { createdAt: "desc" },
      take: 20,
    });
  }

  /**
   * Apply the operator's per-line and per-item decisions from the review UI:
   * map a line to a product, explicitly keep it as a custom (non-stock) line,
   * and/or link the supplier. Recomputes status from what's still pending —
   * this is the ONLY way an unmatched line stops counting against readiness,
   * replacing the old blind "flip to CLEAN" resolve.
   */
  async updateItemLines(itemId: string, dto: UpdateBatchItemDto) {
    const { tenantId, item, payload } = await this.openItem(itemId);
    const lines: ScanLine[] = (payload.items ?? []).map((l) => ({ ...l }));

    if (dto.lines?.length) {
      const productIds = dto.lines.map((l) => l.productId).filter((id): id is string => !!id);
      const products = productIds.length
        ? await this.prisma.forTenant().product.findMany({
            where: { id: { in: productIds }, tenantId },
            select: { id: true, name: true },
          })
        : [];
      const productNameById = new Map(products.map((p) => [p.id, p.name]));

      for (const patch of dto.lines) {
        const line = lines[patch.index];
        if (!line) continue;
        if (patch.productId) {
          const name = productNameById.get(patch.productId);
          if (!name) throw new BadRequestException(`Product ${patch.productId} not found`);
          line.matchedProductId = patch.productId;
          line.matchedProductName = name;
          line.confidence = "high"; // operator-confirmed
          line.reviewed = true;
          // Teach the matcher: an operator pick on a batch-review line is exactly
          // as strong a signal as the web scanner's inline mapping-save — without
          // this, batch-review corrections taught the matcher nothing.
          const supplierName = payload.supplier?.trim();
          const rawDescription = line.extractedName?.trim();
          if (supplierName && rawDescription) {
            await this.vendorBills.saveProductMapping(
              supplierName,
              rawDescription,
              patch.productId,
            );
          }
        } else if (patch.keepCustom) {
          line.matchedProductId = null;
          line.matchedProductName = null;
          line.reviewed = true;
        }
      }
    }

    let supplierMatchId = item.supplierMatchId;
    if (dto.supplierId !== undefined) {
      if (dto.supplierId) {
        const supplier = await this.prisma
          .forTenant()
          .supplier.findFirst({ where: { id: dto.supplierId, tenantId } });
        if (!supplier) throw new BadRequestException("Supplier not found");
        supplierMatchId = dto.supplierId;
      } else {
        supplierMatchId = null;
      }
    }

    const unmatchedLines = lines.filter((l) => !l.matchedProductId).length;
    const supplierUnresolved = !!payload.supplier && !supplierMatchId;
    const status = this.deriveStatus({
      unmatchedLines,
      supplierUnresolved,
      lowConfidence: lines.some(lineNeedsReview),
      dupId: item.duplicateOfInvoiceId,
    });

    const updated = await this.prisma.forTenant().importQueueItem.update({
      where: { id: itemId },
      data: {
        extractedPayload: { ...payload, items: lines } as object,
        supplierMatchId,
        unmatchedLines,
        status,
      },
    });
    await this.recomputeBatch(item.batchId);
    return this.annotateItem(updated);
  }

  /**
   * Mark a NEEDS_REVIEW item resolved once every line has actually been
   * looked at (matched to a product OR explicitly kept custom via
   * `updateItemLines`) and, if the scan detected a supplier name, it's
   * linked. This is a real gate now, not a rubber stamp: a line that was
   * never touched in the review UI blocks resolution outright — there is no
   * "acknowledge and skip" bypass here (that already happened, per line, in
   * the review step; the old version let bills post with unreviewed lines
   * silently skipping stock/cost updates).
   */
  async resolveItem(itemId: string) {
    const { item, payload } = await this.openItem(itemId);
    const lines = payload.items ?? [];
    const unmatchedLines = lines.filter((l) => !l.matchedProductId).length;
    if (item.status === "DUPLICATE") {
      const bills = await heldBills(this.prisma, [item.duplicateOfInvoiceId]);
      if (!canFree(item, bills.get(item.duplicateOfInvoiceId!))) {
        throw new BadRequestException(
          "This item matches an existing vendor bill — resolve the duplicate first.",
        );
      }
      // W-3087 "Not a duplicate": the row remembers each bill it is not; posting leaves out only those.
      const notDuplicateOf = [...(payload.notDuplicateOf ?? []), item.duplicateOfInvoiceId!];
      const status = this.deriveStatus({
        unmatchedLines,
        supplierUnresolved: !!payload.supplier && !item.supplierMatchId,
        lowConfidence: lines.some(lineNeedsReview),
      });
      const freed = await this.prisma.forTenant().importQueueItem.update({
        where: { id: itemId },
        data: {
          status,
          duplicateOfInvoiceId: null,
          errorMessage: null,
          extractedPayload: { ...payload, notDuplicateOf } as object,
        },
      });
      await this.recomputeBatch(item.batchId);
      return freed;
    }

    const unreviewed = lines.filter(lineNeedsReview).length;
    if (unreviewed > 0) {
      throw new BadRequestException(
        `${unreviewed} line${unreviewed === 1 ? "" : "s"} still need${unreviewed === 1 ? "s" : ""} review — open Review to map or dismiss them.`,
      );
    }
    if (payload.supplier && !item.supplierMatchId) {
      throw new BadRequestException("Pick a supplier for this invoice before resolving.");
    }

    const updated = await this.prisma.forTenant().importQueueItem.update({
      where: { id: itemId },
      data: { status: "CLEAN", unmatchedLines },
    });
    await this.recomputeBatch(item.batchId);
    return updated;
  }

  /**
   * "Finish: post N bills" — post every CLEAN item: create a vendor bill and
   * receive it (stock + costing via the existing path). Non-product lines are
   * acknowledged (acknowledgeUnlinked) once mapped. Idempotent per item (skips
   * already-POSTED ones).
   *
   * `posted` counts bills this run actually created; `adopted` counts items
   * resolved onto a bill that already existed, and `duplicates` counts items
   * handed back for a human decision. They are reported separately so the
   * client never claims to have posted a bill it did not write.
   *
   * W-3478: a row that throws stays CLEAN with its reason, is counted in `failed`, and the others
   * go on. When nothing else came of the run, its error is still the answer.
   */
  async postBatch(id: string, performedById?: string) {
    const tenantId = requireTenantContext(this.prisma);
    await this.getBatchOrThrow(id, tenantId);
    const clean = await this.prisma.forTenant().importQueueItem.findMany({
      where: { batchId: id, tenantId, status: "CLEAN" },
      orderBy: { createdAt: "asc" },
    });

    let posted = 0;
    let adopted = 0;
    let duplicates = 0;
    let backToReview = 0;
    let failed = 0;
    let refusal: Error | undefined;
    const zone = await tenantTimeZone(this.prisma);
    const postRow = async (item: (typeof clean)[number]) => {
      const payload = (item.extractedPayload ?? {}) as ExtractedInvoice;
      // W-2016: items made CLEAN before this rule (or by any path that skipped it) are re-checked here.
      if ((payload.items ?? []).some(lineNeedsReview)) {
        // Conditional on CLEAN: a row another run just POSTED stays POSTED and is not counted.
        const { count } = await this.prisma.forTenant().importQueueItem.updateMany({
          where: { id: item.id, tenantId, status: "CLEAN" },
          data: { status: "NEEDS_REVIEW" },
        });
        backToReview += count;
        return;
      }
      // Map scan lines to the vendor-bill item shape: the scanner emits the
      // resolved product under `matchedProductId`, which create() expects as
      // `productId` (so receive() updates stock + costing).
      const billItems = (payload.items ?? []).map((l) => ({
        productId: l.matchedProductId ?? null,
        name: l.extractedName,
        description: l.extractedName,
        qty: l.qty,
        unitCost: l.unitCost,
        // B666: the units-per-case the invoice printed. Without it vendor-bills' lineInventoryDelta reads
        // the line as PIECES (5 cases of 12 = +5 pieces at the case price), skewing stock and averageCost
        // by the pack. The line's OWN packSize only, never the live product's.
        ...packSizeOf(l.packSize),
      }));
      // Use the invoice's OWN date for costing/AP aging. Without one the bill takes the business's
      // day, and its stock still moves at this moment (W-3087).
      const extractedDate = invoiceDateOf(payload.invoiceDate);
      const now = new Date();
      const billDate = extractedDate ?? undatedDay(startOfCalendarDay(now, zone), now);
      const notes = item.invoiceNumber
        ? formatSupplierInvoiceNote(item.invoiceNumber)
        : "Batch import";
      const total = Number(item.total);
      const readTax = roundMoney(Number(payload.tax));
      const lines = billLinesTotal(billItems);
      const tax = billItems.length
        ? taxOnTop(readTax, lines, total, roundMoney(Number(payload.subtotal)), billItems.length)
        : 0;
      let billId: string;
      let existing: DuplicateVendorBill | null = null;
      // W-3087: one bill per row. The row remembers its bill; the key covers two posts at once.
      const ownBill = item.vendorBillId
        ? await this.prisma.forTenant().vendorBill.findFirst({
            where: { id: item.vendorBillId, status: { not: "VOID" } },
            select: { id: true, receivedDate: true },
          })
        : null;
      try {
        const bill = (
          ownBill
            ? { ...ownBill, replayed: true }
            : await this.vendorBills.create(
                {
                  requireSupplier: false,
                  supplierId: item.supplierMatchId ?? undefined,
                  supplierInvoiceNumber: item.invoiceNumber ?? undefined,
                  totalOwed: item.total != null ? Number(item.total) : undefined,
                  taxAmount: tax || undefined,
                  billDate,
                  items: billItems,
                  notes,
                },
                undefined,
                `batch-item:${item.id}:${item.vendorBillId ?? ""}`,
                extractedDate ? undefined : [now, billDate],
                payload.notDuplicateOf ?? [],
              )
        ) as { id: string; receivedDate?: Date | null; replayed?: boolean };
        billId = bill.id;
        // By the received date: a payment takes a bill out of DRAFT before its stock is in (W-3087).
        if (bill.replayed) existing = { billId, resumable: !bill.receivedDate };
        await this.prisma.forTenant().importQueueItem.update({
          where: { id: item.id },
          data: { vendorBillId: billId },
        });
      } catch (err) {
        // A retry after the create landed but the POSTED update never ran finds
        // its OWN bill here. Adopting it is what makes posting resumable
        // instead of creating a second bill (and a second restock); one
        // duplicate must never abort the rest of the batch either.
        existing = duplicateVendorBillConflict(err);
        if (!existing) throw err;
        // Adopt ONLY on an identity-grade match. A weaker match is a guess, and
        // acting on a guess either posts this item's reviewed lines onto a
        // stranger's bill or drops them silently — so hand it back instead.
        // Number from the bill's notes, on a bill only the business's day reaches, not a day around
        // now: ask, for without that day this row made its own bill (W-3087).
        const asks = async ({ billId, billDate }: DuplicateVendorBill) =>
          !extractedDate &&
          Math.abs(Number(billDate) - Number(now)) > 86_400_000 &&
          canDismiss(item.invoiceNumber, (await heldBills(this.prisma, [billId])).get(billId));
        if (
          existing.matchedBy !== "own" &&
          (existing.matchedBy !== "number" || (await asks(existing)))
        ) {
          const document = existing.billNumber ?? existing.billId;
          // Only while it waits: another post may just have posted the row with this very bill (W-3087).
          const { count } = await this.prisma.forTenant().importQueueItem.updateMany({
            where: { id: item.id, status: "CLEAN" },
            data: {
              status: "DUPLICATE",
              duplicateOfInvoiceId: existing.billId,
              errorMessage:
                `Matches existing bill ${document} on supplier, date and total but not on an ` +
                "invoice number — confirm this is a separate delivery before posting it.",
            },
          });
          duplicates += count;
          return;
        }
        billId = existing.billId;
        this.logger.warn(
          `postBatch: queue item ${item.id} matched existing bill ${billId} — adopting it`,
        );
      }

      if (!existing || existing.resumable) {
        const stockMoment = existing || extractedDate ? undefined : now;
        const ack = { acknowledgeUnlinked: true };
        const receive = () => this.vendorBills.receive(billId, ack, performedById, stockMoment);
        // Another post can move the bill mid-receive: go again, once, on it as it is now (W-3087).
        try {
          await receive().catch((err) => {
            if (err?.response?.code !== API_ERROR_CODES.BILL_STATE_CHANGED) throw err;
            return receive();
          });
        } catch (err) {
          if (isBillGone(err)) {
            // The row stays Clean, so the next post makes a new bill.
            await this.prisma.forTenant().importQueueItem.update({
              where: { id: item.id },
              data: { errorMessage: BILL_GONE_MESSAGE },
            });
            failed++;
            return;
          }
          if (!isAlreadyReceived(err)) throw err;
        }
      }

      // W-3478: the row's own bill decides, for an earlier post may have made it without the tax. A bill
      // found by its number is another one: what tax it holds is not this row's to say.
      const made =
        readTax > 0 && existing?.matchedBy !== "number"
          ? await this.prisma.forTenant().vendorBill.findFirst({
              where: { id: billId },
              select: { taxAmount: true, totalOwed: true },
            })
          : null;
      const taxLeftOut =
        made && !Number(made.taxAmount) && !(total && Number(made.totalOwed) === total);
      await this.prisma.forTenant().importQueueItem.update({
        where: { id: item.id },
        data: {
          status: "POSTED",
          vendorBillId: billId,
          errorMessage: taxLeftOut
            ? `Tax ${roundMoney(readTax).toFixed(2)} was read but not added`
            : null,
          ...(existing ? { duplicateOfInvoiceId: existing.billId } : {}),
        },
      });
      if (existing) adopted++;
      else posted++;
    };
    for (const item of clean) {
      try {
        await postRow(item);
      } catch (err) {
        refusal ??= err as Error;
        this.logger.warn(`postBatch: queue item ${item.id} not posted: ${String(err)}`);
        // Only while it waits: another post may have posted it. A fault that is no refusal can name tables: logged only.
        const { count } = await this.prisma.forTenant().importQueueItem.updateMany({
          where: { id: item.id, tenantId, status: "CLEAN" },
          data: {
            errorMessage:
              err instanceof HttpException
                ? err.message
                : "This bill couldn't be posted. Post it again.",
          },
        });
        failed += count;
      }
    }

    const batch = await this.recomputeBatch(id);
    if (refusal && posted + adopted + duplicates + backToReview === 0) throw refusal;
    return { posted, adopted, duplicates, backToReview, failed, batchStatus: batch.status };
  }

  // ── internals ──────────────────────────────────────────────────────────────

  private async recomputeBatch(batchId: string) {
    const counts = await this.prisma.forTenant().importQueueItem.groupBy({
      by: ["status"],
      where: { batchId },
      _count: true,
    });
    const by: Record<string, number> = {};
    let total = 0;
    for (const c of counts) {
      const n = c._count as unknown as number;
      by[c.status] = n;
      total += n;
    }
    const cleanCount = by.CLEAN ?? 0;
    const reviewCount = by.NEEDS_REVIEW ?? 0;
    const dupeCount = by.DUPLICATE ?? 0;
    const postedCount = by.POSTED ?? 0;
    const processing = (by.QUEUED ?? 0) + (by.PROCESSING ?? 0);

    let status: "PROCESSING" | "READY" | "POSTED" | "PARTIALLY_POSTED";
    if (processing > 0) status = "PROCESSING";
    else if (postedCount > 0 && postedCount < total) status = "PARTIALLY_POSTED";
    else if (postedCount > 0 && postedCount === total) status = "POSTED";
    else status = "READY";

    return this.prisma.forTenant().importBatch.update({
      where: { id: batchId },
      data: {
        totalFiles: total,
        cleanCount,
        reviewCount,
        dupeCount,
        postedCount,
        status,
        ...(status === "POSTED" || status === "PARTIALLY_POSTED" ? { postedAt: new Date() } : {}),
      },
    });
  }

  /** B1420: loaded by (id, tenantId); another tenant's id is the same 404 as a random id. */
  private async getBatchOrThrow(id: string, tenantId: string) {
    const batch = await this.prisma.forTenant().importBatch.findFirst({ where: { id, tenantId } });
    if (!batch) throw new NotFoundException("Import batch not found");
    return batch;
  }

  /** A row a person may still change: not posted yet. */
  private async openItem(itemId: string) {
    const tenantId = requireTenantContext(this.prisma);
    const item = await this.getItemOrThrow(itemId, tenantId);
    if (item.status === "POSTED") throw new BadRequestException("Item already posted.");
    return { tenantId, item, payload: (item.extractedPayload ?? {}) as ExtractedInvoice };
  }

  private async getItemOrThrow(itemId: string, tenantId: string) {
    const item = await this.prisma
      .forTenant()
      .importQueueItem.findFirst({ where: { id: itemId, tenantId } });
    if (!item) throw new NotFoundException("Queue item not found");
    return item;
  }
}
