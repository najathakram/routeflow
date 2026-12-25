import { BadRequestException, Injectable } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { totalAtPieceCost } from "../vendor-bills/bill-lines-total";

export interface InvoiceDuplicateMatch {
  id: string;
  invoiceNumber: string;
}

/**
 * Enough of the existing bill for a caller to explain the block to an operator
 * without a second query: whether it is a still-resumable DRAFT, what it is
 * worth, and whether the totals actually agree (a number match whose total
 * differs is worth surfacing rather than silently trusting).
 */
export interface VendorBillDuplicateMatch {
  id: string;
  billNumber: string;
  status: string;
  totalOwed: number;
  billDate: Date | null;
  receivedDate: Date | null;
  supplierId: string | null;
  itemCount: number;
  /** `lines` is reported by callers that matched through an InvoiceScan fingerprint. */
  matchedBy: "number" | "fuzzy" | "lines";
  totalMatches: boolean;
  /** W-3069: found only through a second figure; an exact-total compare would have missed it. */
  onlyAtPieceCost?: boolean;
}

/**
 * An earlier scan of the same document, and which key proved it.
 * `file` (identical bytes) > `lines` (identical qty/unit-cost numbers) >
 * `number` (the printed invoice number) — strongest evidence first.
 */
export interface ScanDuplicateMatch {
  id: string;
  status: string;
  createdAt: Date;
  vendorBillId: string | null;
  supplierInvoiceNumber: string | null;
  total: number | null;
  matchedBy: "file" | "lines" | "number";
}

/** Money agreement window — Decimal(10,2) columns compared as floats. */
const TOTAL_TOLERANCE = 0.005;

const VENDOR_BILL_DUP_SELECT = {
  id: true,
  billNumber: true,
  status: true,
  totalOwed: true,
  billDate: true,
  receivedDate: true,
  supplierId: true,
  notes: true,
  items: { select: { qty: true, unitCost: true, packSize: true } },
  _count: { select: { items: true } },
} as const;

/**
 * Batch-import vendor bills embed the supplier's own invoice number in a fixed
 * `notes` phrase. `VendorBill.supplierInvoiceNumber` is the authoritative
 * field; the phrase is the only carrier on rows written before that column
 * existed and on any client that still sends only notes, so
 * `extractSupplierInvoiceNumber` parses it back out.
 * `batch-import.service.ts` writes notes via this same helper so the two never
 * drift apart.
 */
export function formatSupplierInvoiceNote(invoiceNumber: string): string {
  return `Batch import — Supplier invoice #${invoiceNumber}`;
}

const INVOICE_SCAN_DUP_SELECT = {
  id: true,
  status: true,
  createdAt: true,
  vendorBillId: true,
  supplierInvoiceNumber: true,
  total: true,
} as const;

const SUPPLIER_INVOICE_NOTE_RE = /supplier invoice #\s*(\S+)/i;

/**
 * The one place the invoice-number normalization rule is written. Every writer
 * and every lookup must go through it: a value stored under a different rule is
 * a value the matcher will never find again.
 * `scripts/backfill-supplier-invoice-number.mjs` greps this file for the
 * expression below and aborts when it drifts, so keep the body literal here
 * rather than delegating it elsewhere.
 */
export function normalizeInvoiceNumber(raw: string | null | undefined): string {
  return (raw ?? "").toUpperCase().replace(/\s+/g, "");
}

export function extractSupplierInvoiceNumber(notes: string | null | undefined): string | null {
  const match = notes?.match(SUPPLIER_INVOICE_NOTE_RE);
  return match ? match[1] : null;
}

/**
 * Secondary duplicate detection (spec §2). The external-id upsert
 * (`ExternalRefService`) catches re-runs of the same source; this catches the
 * SAME document arriving via two paths (CSV + connector, or a re-uploaded scan)
 * by matching on (normalized number, total, issue date ±1 day).
 * `findInvoiceDuplicate` is read-only over the CUSTOMER `Invoice` table — for
 * SUPPLIER invoices (vendor bills), use `findVendorBillDuplicate` instead;
 * the two tables track opposite directions of money and must never be
 * cross-checked against each other.
 */
@Injectable()
export class DuplicateMatchService {
  constructor(private readonly prisma: PrismaService) {}

  /** Normalize an invoice number for fuzzy matching: strip whitespace, uppercase. */
  normalizeNumber(raw: string): string {
    return normalizeInvoiceNumber(raw);
  }

  /**
   * Find an existing invoice that is very likely the same document: total to the
   * cent, issue date within ±1 day, and — when a number is supplied — the same
   * normalized number. Returns the matched invoice's { id, invoiceNumber } (so the
   * caller can LINK the skipped duplicate to it, per §2), or null.
   */
  async findInvoiceDuplicate(params: {
    number?: string | null;
    total: number;
    issueDate: Date;
  }): Promise<InvoiceDuplicateMatch | null> {
    this.requireTenant();
    const from = new Date(params.issueDate);
    from.setDate(from.getDate() - 1);
    const to = new Date(params.issueDate);
    to.setDate(to.getDate() + 1);

    // Narrow by date window + total-to-the-cent in the query (avoids Decimal
    // equality pitfalls by using a ±0.005 range), then confirm the number in app.
    const candidates = await this.prisma.forTenant().invoice.findMany({
      where: {
        issueDate: { gte: from, lte: to },
        total: { gte: params.total - 0.005, lte: params.total + 0.005 },
      },
      select: { id: true, invoiceNumber: true },
      take: 200,
    });
    if (!candidates.length) return null;

    if (!params.number) {
      return { id: candidates[0].id, invoiceNumber: candidates[0].invoiceNumber };
    }
    const target = this.normalizeNumber(params.number);
    const match = candidates.find((c) => this.normalizeNumber(c.invoiceNumber) === target);
    return match ? { id: match.id, invoiceNumber: match.invoiceNumber } : null;
  }

  /**
   * Find an existing VENDOR BILL that is the same supplier document. Runs over
   * `VendorBill` (money owed BY us), never the customer `Invoice` table (money
   * owed TO us) — supplier invoices checked against `Invoice` produced both
   * false positives (issued invoices that happen to share a total/date) and
   * false negatives (real repeat vendor bills were never caught).
   *
   * Layered, strongest first:
   *  1. the persisted `supplierInvoiceNumber` column;
   *  2. the same number parsed out of the legacy `notes` phrase, within the
   *     old total/date window (rows predating the column);
   *  3. no number at all → supplier + date window + total together, which is
   *     the weakest signal that still identifies a document.
   *
   * VOID bills never match: voiding is how an operator undoes a bad scan, so
   * a voided bill must not block re-recording the real one.
   *
   * Line items are deliberately NOT compared — operators edit lines during
   * review, so item equality yields false negatives. Identity is supplier +
   * number; total agreement is reported (`totalMatches`), not required.
   */
  async findVendorBillDuplicate(params: {
    supplierId?: string | null;
    number?: string | null;
    total?: number | null;
    /** W-3069: the incoming bill's other figure (at piece cost); the number paths accept either. */
    altTotal?: number | null;
    issueDate?: Date | null;
    /** An edit names its own bill so it never matches itself (W-2214). */
    excludeId?: string | null;
  }): Promise<VendorBillDuplicateMatch | null> {
    this.requireTenant();
    const excludeId = params.excludeId ?? null;
    const target = params.number ? this.normalizeNumber(params.number) : "";
    const total = params.total ?? null;
    const totals = [total, params.altTotal ?? null];
    const supplierId = params.supplierId ?? null;
    const issueDate =
      params.issueDate && !isNaN(params.issueDate.getTime()) ? params.issueDate : null;

    if (target) {
      const byNumber = await this.prisma.forTenant().vendorBill.findMany({
        where: {
          supplierInvoiceNumber: target,
          status: { not: "VOID" },
          ...(excludeId ? { id: { not: excludeId } } : {}),
          ...this.supplierScope(supplierId, true),
        },
        select: VENDOR_BILL_DUP_SELECT,
        orderBy: { createdAt: "desc" },
        take: 20,
      });
      const hit = this.pickNumberMatch(byNumber, supplierId, (r) =>
        this.totalAgrees(r.totalOwed, total),
      );
      if (hit) return this.toVendorBillMatch(hit, "number", total);

      /** The number kept only in the notes, among bills of those days whose total is in range. */
      const inNotes = async (range: [number, number], sweep = false) =>
        (
          await this.fuzzyVendorBillCandidates(
            supplierId,
            range,
            issueDate!,
            true,
            excludeId,
            sweep,
          )
        ).filter((c) => {
          const embedded = extractSupplierInvoiceNumber(c.notes);
          return !!embedded && this.normalizeNumber(embedded) === target;
        });

      if (total != null && issueDate) {
        const numbered = await inNotes([total, total]);
        const match = this.pickNumberMatch(numbered, supplierId, (r) =>
          this.totalAgrees(r.totalOwed, total),
        );
        if (match) return this.toVendorBillMatch(match, "number", total);
      }

      // W-3069: only now, when no bill matches exactly, is either bill's second figure tried. With no supplier the
      // total is the proof, so that holds for the number column too.
      const either = (r: (typeof byNumber)[number]) => this.eitherAgrees(r, totals);
      let second = supplierId ? undefined : byNumber.find(either);
      if (!second && total != null && issueDate) {
        // A bill's two totals differ by at most 0.00005 a piece, so within a tenth for any piece cost from 0.0005.
        // No row limit: which bills are looked at must not be chance.
        const both = totals.filter((t): t is number => t != null);
        const numbered = await inNotes([Math.min(...both) * 0.9, Math.max(...both) * 1.1], true);
        second = this.pickNumberMatch(numbered.filter(either), supplierId, either);
      }
      return second
        ? { ...this.toVendorBillMatch(second, "number", total), onlyAtPieceCost: true }
        : null;
    }

    if (!supplierId || !issueDate || total == null) return null;
    const candidates = await this.fuzzyVendorBillCandidates(
      supplierId,
      [total, total],
      issueDate,
      false,
      excludeId,
    );
    return candidates.length ? this.toVendorBillMatch(candidates[0], "fuzzy", total) : null;
  }

  /**
   * Find an earlier InvoiceScan of the same document, strongest key first:
   * identical bytes, then identical line numbers, then the printed invoice
   * number. Only the first key that hits is reported — a caller acting on a
   * `file` match never needs to know the weaker keys also agreed.
   *
   * DISCARDED scans never match: discarding is how an operator says a document
   * was a mistake, so it must not haunt the next upload.
   *
   * The supplier narrows the NUMBER lookup only ("INV-1001" recurs across
   * vendors) and never the lines lookup — a fingerprint of the same quantities
   * at the same unit costs summing to the same total is document identity, and
   * scoping it by supplier would miss exactly the case it exists for, where the
   * two scans read the vendor's name differently.
   */
  async findScanDuplicate(params: {
    fileHash?: string | null;
    lineFingerprint?: string | null;
    supplierId?: string | null;
    number?: string | null;
  }): Promise<ScanDuplicateMatch | null> {
    this.requireTenant();
    const notDiscarded = { status: { not: "DISCARDED" as const } };

    if (params.fileHash) {
      const hit = await this.findScan({ ...notDiscarded, fileHash: params.fileHash });
      if (hit) return this.toScanMatch(hit, "file");
    }

    if (params.lineFingerprint) {
      // Supplier-scoped, unlike the fileHash layer above: identical bytes are the
      // same document whoever sent it, but identical qty/unit-cost figures from a
      // DIFFERENT supplier are a coincidence, not a repeat. Unassigned scans stay
      // in range because a duplicate is often created before the supplier resolves.
      const hit = await this.findScan({
        ...notDiscarded,
        lineFingerprint: params.lineFingerprint,
        ...this.supplierScope(params.supplierId ?? null, true),
      });
      if (hit) return this.toScanMatch(hit, "lines");
    }

    const target = params.number ? normalizeInvoiceNumber(params.number) : "";
    if (target) {
      const hit = await this.findScan({
        ...notDiscarded,
        supplierInvoiceNumber: target,
        ...this.supplierScope(params.supplierId ?? null, true),
      });
      if (hit) return this.toScanMatch(hit, "number");
    }

    return null;
  }

  /** Newest first — the most recent handling of a document is what a caller has to explain. */
  private findScan(where: Record<string, unknown>) {
    return this.prisma.forTenant().invoiceScan.findFirst({
      where,
      select: INVOICE_SCAN_DUP_SELECT,
      orderBy: { createdAt: "desc" },
    });
  }

  private toScanMatch(
    row: {
      id: string;
      status: string;
      createdAt: Date;
      vendorBillId: string | null;
      supplierInvoiceNumber: string | null;
      total: unknown;
    },
    matchedBy: ScanDuplicateMatch["matchedBy"],
  ): ScanDuplicateMatch {
    return {
      id: row.id,
      status: row.status,
      createdAt: row.createdAt,
      vendorBillId: row.vendorBillId ?? null,
      supplierInvoiceNumber: row.supplierInvoiceNumber ?? null,
      total: row.total == null ? null : Number(row.total),
      matchedBy,
    };
  }

  /**
   * Supplier narrowing for a bill lookup. A stored bill with no supplier is
   * routine — batch import writes one whenever the scan resolved no vendor — so
   * an exact-NUMBER lookup must reach those rows too, or they can never be
   * recognized again once a caller knows its supplier. Bills belonging to a
   * DIFFERENT supplier stay excluded either way.
   */
  private supplierScope(supplierId: string | null, includeUnassigned: boolean) {
    if (!supplierId) return {};
    return includeUnassigned ? { OR: [{ supplierId }, { supplierId: null }] } : { supplierId };
  }

  /**
   * Rank number-matched rows: the caller's own supplier outranks a
   * supplier-less row. Without a caller supplier the number alone isn't
   * identity — "INV-1001" recurs across vendors — so the total has to agree
   * before it counts.
   */
  private pickNumberMatch<T extends { supplierId: string | null; totalOwed: unknown }>(
    rows: T[],
    supplierId: string | null,
    agrees: (row: T) => boolean,
  ): T | undefined {
    if (!supplierId) return rows.find(agrees);
    return rows.find((r) => r.supplierId === supplierId) ?? rows.find((r) => r.supplierId === null);
  }

  /** Bills within ±1 day of the issue date whose total matches to the cent. */
  private async fuzzyVendorBillCandidates(
    supplierId: string | null,
    /** The totals searched, lowest and highest, each to the cent. */
    [low, high]: [number, number],
    issueDate: Date,
    includeUnassignedSupplier: boolean,
    excludeId: string | null = null,
    /** The notes-number sweep: only rows carrying one, and all of them. */
    notesSweep = false,
  ) {
    const from = new Date(issueDate);
    from.setDate(from.getDate() - 1);
    const to = new Date(issueDate);
    to.setDate(to.getDate() + 1);

    return this.prisma.forTenant().vendorBill.findMany({
      where: {
        billDate: { gte: from, lte: to },
        totalOwed: { gte: low - TOTAL_TOLERANCE, lte: high + TOTAL_TOLERANCE },
        ...(notesSweep
          ? { notes: { contains: "supplier invoice #", mode: "insensitive" as const } }
          : {}),
        status: { not: "VOID" },
        ...(excludeId ? { id: { not: excludeId } } : {}),
        ...this.supplierScope(supplierId, includeUnassignedSupplier),
      },
      select: VENDOR_BILL_DUP_SELECT,
      ...(notesSweep ? {} : { take: 200 }),
    });
  }

  private toVendorBillMatch(
    row: {
      id: string;
      billNumber: string;
      status: string;
      totalOwed: unknown;
      billDate: Date | null;
      receivedDate: Date | null;
      supplierId: string | null;
      _count?: { items: number };
    },
    matchedBy: "number" | "fuzzy",
    total: number | null,
  ): VendorBillDuplicateMatch {
    const totalOwed = Number(row.totalOwed);
    return {
      id: row.id,
      billNumber: row.billNumber,
      status: row.status,
      totalOwed,
      billDate: row.billDate ?? null,
      receivedDate: row.receivedDate ?? null,
      supplierId: row.supplierId ?? null,
      itemCount: row._count?.items ?? 0,
      matchedBy,
      totalMatches: total != null && Math.abs(totalOwed - total) <= TOTAL_TOLERANCE,
    };
  }

  private totalAgrees(totalOwed: unknown, total: number | null): boolean {
    return total != null && Math.abs(Number(totalOwed) - total) <= TOTAL_TOLERANCE;
  }

  private eitherAgrees(
    row: Parameters<typeof totalAtPieceCost>[0],
    totals: Array<number | null>,
  ): boolean {
    const saved = [row.totalOwed, totalAtPieceCost(row)];
    return totals.some((t) => saved.some((s) => this.totalAgrees(s, t)));
  }

  private requireTenant(): string {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) throw new BadRequestException("A tenant context is required.");
    return tenantId;
  }
}
