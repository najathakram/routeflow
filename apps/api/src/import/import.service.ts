import {
  BadRequestException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { numberYear } from "../common/number-year";
import {
  createPaymentRowInTx,
  recorderActor,
  releasePaymentRowInTx,
  type PaymentRecorder,
} from "../invoices/payment-row-writer";
import type {
  FamilyJoinDto,
  ImportAsked,
  ImportCostRow,
  ImportFamilyRowInfo,
  ImportFamilySummary,
  ImportNote,
  ImportSkippedColumn,
  InventoryImportResult,
} from "@routeflow/types";
import { PrismaService } from "../prisma/prisma.service";
import { tenantTimeZone } from "../common/tenant-time-zone";
import { calendarStampFromInput, startOfCalendarDay, undatedDay } from "../common/calendar-date";
import { VendorBillsService } from "../vendor-bills/vendor-bills.service";
import { CustomersService } from "../customers/customers.service";
import { nextCustomerNumber } from "../customers/customer-number";
import { customerNameViolation } from "../customers/customer-name-guard";
import { excludeWalkIn } from "../customers/walk-in-protected";
import {
  addressViolation,
  licenseViolation,
  productCategoryViolation,
  personNameViolation,
  productNameViolation,
} from "../common/text-cell-guards";
import { NumberingService } from "./numbering.service";
import { ExternalRefService } from "./external-ref.service";
import { onePriceLine, ProductsService } from "../products/products.service";
import { FamilyJoinService } from "../products/family-join.service";
import {
  IMPORT_FAMILY_TOBACCO_HINT,
  NEW_TOBACCO_TYPE,
  ProductFamilyImportService,
  importFamilyTobaccoAddonReason,
  type FamilyDecision,
  type FamilyPlan,
  type FamilyRowInput,
} from "./product-family-import.service";
import {
  ImportRequirementLabelService,
  type ImportRequirementLabels,
} from "./import-requirement-labels";
import { DEDUPE_STATUSES, roundMoney, roundUnitCost } from "@routeflow/pricing";
import { ProductImportJobService } from "./product-import-job.service";
import { IMPORT_FAMILY_SYNC_MAX_ROWS, type ProductImportOptions } from "./product-import-job";
import {
  ImportRowRefused,
  importPaymentRefusal,
  importPaymentStatus,
} from "./import-payment-status";
import { csvShape, isEntitlementDenial, normalizeNameKey } from "./import-file-helpers";
import { parseImportMoney, parseImportNumber, unreadableCell } from "./parse-import-number";
import { parse } from "csv-parse/sync";
import { CONFIRMED_STATUS, sumConfirmed } from "../invoices/payment-predicates";
import { ImportEntityType, InvoiceStatus, Prisma, UserRole, type Invoice } from "@prisma/client";
import { pairExpenseDuplicates, type PlannedExpense } from "./expense-duplicate-pairing";
import { importInventory, type InventoryImportOptions } from "./inventory-import";
import {
  isPackAnchoredPrice,
  packChangedSinceExport,
  splitReadOnlyColumns,
} from "./product-export-round-trip";
import { matchByKeys, matchByName, productsImportCatalog } from "./products-import-match";
import * as ladder from "./import-price-ladder";
import { applyBoxCost, BoxCostRows } from "./import-cost-per-box";
import * as bcrypt from "bcrypt";
import * as crypto from "crypto";
import { addressStateFields } from "../customers/address-state";
import {
  PRODUCT_COLUMNS,
  CUSTOMER_COLUMNS,
  resolveColumns,
  parseRow,
  withoutCustomerLiteralHeaders,
} from "./import-columns";
import type { CustomerComplianceInput } from "../customers/customer-compliance-input";

/** B858/B859: money fields in PRODUCT_COLUMNS that get rounded-value diff comparison. */
const PRODUCT_MONEY_FIELDS = new Set([
  "pricePerUnit",
  "priceTier2",
  "priceTier3",
  "priceTier4",
  "priceTier5",
  "standardCost",
  "msrp",
]);

type InvoiceRow = Pick<Invoice, "id" | "invoiceNumber" | "customerId" | "total" | "status">;
type PaymentRow = PlanRow & { row: number; text: string; names?: string };

export interface ImportRowPlan {
  row: number;
  label: string;
  action: "create" | "update" | "skip";
  /** field -> { from, to }; `from` is null on a create. */
  changes?: Record<string, { from: unknown; to: unknown }>;
  reason?: string;
  warnings?: string[];
  /** W-2410: the same lines as `warnings`, typed; the web shows these when present. */
  notes?: ImportNote[];
  /** SA-823: the family detail of a row that carried a Family cell. */
  family?: ImportFamilyRowInfo;
}
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { writeRestrictedLinesAudit } from "../selling-restrictions/restricted-lines-flag";
import {
  markImportedRestrictedLines,
  type ImportedCandidate,
  type ImportRestrictedLine,
} from "./import-restriction-marker";
import { API_ERROR_CODES } from "../common/api-error-codes";
import {
  checkInvoiceFile,
  importLineSubtotal,
  importPaidAmount,
  invoiceGroupId,
  parseImportInvoiceDate,
  parseImportQuantity,
  readInvoiceMoney,
  resolveImportStatus,
} from "./invoice-import-preconditions";
import {
  customerKey,
  dayText,
  ImportCustomers,
  ImportRun,
  paymentText,
  type Paid,
} from "./import-questions";
import { planPayments, type PlanRow, type RowPlan } from "./import-payment-plan";
import { confirmedBalance } from "../invoices/invoice-balance-classify";
import { fmtPdfMoney } from "../common/pdf-money";
import { withImportPackReading } from "./import-pack-reading";
import * as IN from "./import-notes";
import { ensureWriteOffEvent, writeOffTakenBack } from "../invoices/invoice-write-off";
import { IMPORT_OUT_OF_STEP_REASON, importSyncOutOfStep } from "../invoices/invoice-order-match";
import { lockInvoiceRow } from "../invoices/invoice-send-guard";
import { hasOpenReviewBlock } from "../orders/offline/order-review-gate";
import { skipDeniedGatedColumns } from "./import-gated-columns";
import { stampInvoicePositions } from "../invoices/invoice-line-position";
import { maskedIdentity } from "../customers/customer-identity-fields";

/**
 * F9-008: hard row-count cap on any CSV import. The byte-size caps on the upload
 * interceptors bound the raw payload, but a densely-packed file can still expand
 * into a huge in-memory record array + per-row DB work. Reject past this so a
 * single upload can't exhaust memory / stall the worker.
 */
// SA-1084: the contacts import compares an uploaded value with the stored one, so its two existing-customer lookups ask for
// the stored identity values by name; its report shows the last 4 only.
const IMPORT_IDENTITY_COMPARE = { taxId: false, tobaccoLicenseNo: false } as const;
const IDENTITY_DIFF_FIELDS = new Set(["taxId", "tobaccoLicenseNo"]);

const MAX_IMPORT_ROWS = 20_000;

/**
 * SA-1130: the one reason a row is skipped when its invoice belongs to an order with an open price-change review. The
 * import writes to an EXISTING invoice (status sync, synthetic or real payment) only after the order is reviewed; a
 * skipped row writes nothing and the file never fails over it.
 */
const IMPORT_REVIEW_REQUIRED_REASON =
  "This order has a price change to review. Review it, then import this row again.";

/**
 * B268/D4: the external-ref source recorded for invoice CSV rows that carry NO
 * source "Invoice Number". Such a row's only durable identity is the CSV's
 * "Invoice ID" group key, so it is recorded against this source when the invoice
 * is created and looked up before any mint — otherwise every re-upload of the
 * same file reserves a fresh number and duplicates the invoice (and its
 * synthetic payment).
 */
const IMPORT_INVOICE_REF_SOURCE = "import";

/** Category name substrings (lower-cased) that map to the INVENTORY_PURCHASE system code */
const INVENTORY_PURCHASE_KEYWORDS = [
  "inventor", // "inventory", "inventory purchase", "inventory purchases"
  "stock purchase",
  "purchase of stock",
  "purchase of goods",
  "cost of goods",
  "goods purchase",
];

/**
 * #2493: a CSV date cell → the UTC-midnight stamp of the calendar day it names. A `YYYY-MM-DD…`
 * value keeps its literal first ten characters (the #2197 rule); any other format a Zoho export
 * may use ("09/25/2026", "25 Sep 2026") takes the day it names as parsed, read back from the same
 * parse's own calendar fields so neither the value's offset nor the server zone moves it. A value
 * naming no day is null (no due date), never an Invalid Date.
 */
export function importCalendarDay(
  raw: string | null | undefined,
  // The non-ISO parse, injectable so a spec can hand in a Date whose LOCAL and UTC days differ
  // (the only way to pin "local getters" on a UTC CI host; TZ can't be set inside jest).
  parse: (value: string) => Date = (value) => new Date(value),
): Date | null {
  const value = (raw ?? "").trim();
  if (!value) return null;
  if (/^\d{4}-\d{2}-\d{2}/.test(value)) return calendarStampFromInput(value);
  const parsed = parse(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return new Date(Date.UTC(parsed.getFullYear(), parsed.getMonth(), parsed.getDate()));
}

@Injectable()
export class ImportService {
  private readonly logger = new Logger(ImportService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly vendorBillsService: VendorBillsService,
    private readonly customersService: CustomersService,
    private readonly numbering: NumberingService,
    private readonly externalRefs: ExternalRefService,
    private readonly productsService: ProductsService,
    private readonly sellingRestrictions: SellingRestrictionsService,
    // SA-823 (row 655): the Family / Variant name / Product ID columns of the product import.
    @Optional() private readonly familyImport?: ProductFamilyImportService,
    // SA-823 section 5: the queue a large family-import apply runs on (absent in specs that never regroup in bulk).
    @Optional() private readonly productImportJobs?: ProductImportJobService,
    // SA-1193 A1-2: the billing page's names for what a skipped column needs (absent in specs where no gate denies).
    @Optional() private readonly requirementLabels?: ImportRequirementLabelService,
    @Optional() private readonly familyJoin?: FamilyJoinService,
  ) {}

  private parseCsv(buffer: Buffer): any[] {
    let records: any[];
    try {
      records = parse(buffer.toString("utf8"), {
        columns: true,
        skip_empty_lines: true,
        relax_column_count: true,
        relax_quotes: true,
        trim: true,
        bom: true,
      });
    } catch (e) {
      this.logger.error("CSV parse error", e);
      return [];
    }
    // F9-008: enforce the row cap OUTSIDE the try so it surfaces as a clear 400
    // instead of being swallowed into the empty-result path.
    if (records.length > MAX_IMPORT_ROWS) {
      throw new BadRequestException(
        `This file has ${records.length} rows, above the ${MAX_IMPORT_ROWS}-row import limit. Split it into smaller files.`,
      );
    }
    return records;
  }

  /**
   * F8-003: record a per-row import failure without leaking DB/exception
   * internals (Prisma error text discloses table/column names). The real error
   * is logged server-side; the client sees a generic, row-scoped message.
   */
  private pushRowError(errors: string[], label: string, e: unknown): void {
    const detail = e instanceof Error ? e.message : String(e);
    this.logger.warn(`Import row failed [${label}]: ${detail}`);
    errors.push(`${label}: import failed`);
  }

  private generateTempPassword(): string {
    return crypto.randomBytes(6).toString("hex");
  }

  private mapPaymentMethod(method: string): string {
    const m = (method || "").toLowerCase().trim();
    if (m === "cash") return "CASH";
    if (m === "check" || m === "cheque") return "CHECK";
    if (m === "zelle") return "ZELLE";
    if (m === "ach" || m === "wire") return "ACH";
    return "OTHER";
  }

  private slugify(name: string): string {
    return name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 30);
  }

  /**
   * Extracts the vendor/supplier name from a CSV row, checking all common
   * Zoho column names in priority order:
   * Zoho Expense → "Merchant Name"
   * Zoho Books   → "Vendor Name" | "Customer Name"
   * Generic      → "Payee" | "Supplier Name" | "Company Name"
   */
  private getVendorName(row: any): string {
    return (
      row["Merchant Name"] ||
      row["Vendor Name"] ||
      row["Customer Name"] ||
      row["Payee"] ||
      row["Supplier Name"] ||
      row["Company Name"] ||
      ""
    ).trim();
  }

  /**
   * Builds a complete supplier data object for a given vendor name by:
   * 1. Extracting whatever detail columns are present in the CSV row
   * 2. Looking up a matching Customer contact by name (case-insensitive)
   * 3. Filling any remaining gaps from the customer record
   *
   * CSV columns always take priority over customer contact data.
   */
  private async buildSupplierData(name: string, csvRow: any): Promise<Record<string, any>> {
    const data: Record<string, any> = { name };

    // ── Layer 1: CSV columns ─────────────────────────────────────────────────
    const csv = {
      email: (csvRow["Vendor Email"] || csvRow["Email"] || "").trim(),
      phone: (csvRow["Vendor Phone"] || csvRow["Phone"] || "").trim(),
      mobile: (csvRow["Vendor Mobile"] || csvRow["Mobile"] || "").trim(),
      website: (csvRow["Vendor Website"] || csvRow["Website"] || "").trim(),
      contactName: (csvRow["Contact Name"] || csvRow["Vendor Contact"] || "").trim(),
      addressLine1: (
        csvRow["Vendor Address"] ||
        csvRow["Billing Address"] ||
        csvRow["Address"] ||
        ""
      ).trim(),
      city: (csvRow["Vendor City"] || csvRow["City"] || "").trim(),
      state: (csvRow["Vendor State"] || csvRow["State"] || "").trim(),
      zip: (csvRow["Vendor Zip"] || csvRow["Vendor ZIP"] || csvRow["Zip"] || "").trim(),
      country: (csvRow["Vendor Country"] || csvRow["Country"] || "").trim(),
    };
    for (const [k, v] of Object.entries(csv)) {
      if (v) data[k] = v;
    }

    // ── Layer 2: Customer contact match (fills gaps left by CSV) ─────────────
    const matchingCustomers = await this.prisma.forTenant().customer.findMany({
      where: {
        OR: [
          { businessName: { equals: name, mode: "insensitive" } },
          { displayName: { equals: name, mode: "insensitive" } },
          { contactName: { equals: name, mode: "insensitive" } },
        ],
      },
      include: { addresses: true },
    });

    if (matchingCustomers.length > 0) {
      const c = matchingCustomers[0];
      if (!data.phone && c.phone) data.phone = c.phone;
      if (!data.mobile && c.mobile) data.mobile = c.mobile;
      if (!data.email && c.email) data.email = c.email;
      if (!data.contactName && c.contactName) data.contactName = c.contactName;
      if (c.notes && !data.notes) data.notes = c.notes;

      // Address — only if CSV didn't provide one
      if (!data.addressLine1) {
        const addr = c.addresses.find((a) => a.addressType === "BILLING") ?? c.addresses[0];
        if (addr) {
          if (addr.line1) data.addressLine1 = addr.line1;
          if (addr.line2) data.addressLine2 = addr.line2;
          if (addr.city) data.city = addr.city;
          if (addr.state) data.state = addr.state;
          if (addr.zip) data.zip = addr.zip;
        }
      }
    }

    return data;
  }

  /**
   * B964: the readable refusal for a commercial TEXT cell of a contacts row (the tobacco license number), change-only against the
   * existing customer. A method of its own: importContacts' raw writes must not name a commercial field (SA-284 binding pin).
   */
  private commercialTextViolation(
    values: Record<string, unknown>,
    existing: Record<string, unknown> | null | undefined,
  ): string | null {
    return licenseViolation(
      { tobaccoLicenseNo: values.tobaccoLicenseNo as string | undefined },
      existing ? { tobaccoLicenseNo: existing.tobaccoLicenseNo as string | null } : null,
    );
  }

  /**
   * B858/B859 FIX4: builds the `Partial<UpdateCustomerDto>` + `CustomerComplianceInput` diff for
   * one contacts row's commercial columns, applies it through `CustomersService.update` (the ONE
   * write path, SA-284 a), and records consent-change audit evidence. Never touches identity or
   * address fields — those stay on the pre-existing raw code path (SA-284 binding).
   */
  private async applyCustomerCommercialFields(params: {
    customerId: string;
    values: Record<string, unknown>;
    existing: Record<string, unknown>;
    userId: string;
    rowNumber: number;
    fileName?: string;
    dryRun: boolean;
    sink: IN.NoteSink;
    label: string;
  }): Promise<Record<string, { from: unknown; to: unknown }>> {
    const { customerId, values, existing, userId, rowNumber, fileName, dryRun, sink, label } =
      params;

    const diff: Record<string, unknown> = {};
    const DIFF_FIELDS = [
      "defaultPaymentTerms",
      "pricingTier",
      "creditLimit",
      "isTaxExempt",
      "taxId",
      "deliveryWindowStart",
      "deliveryWindowEnd",
    ] as const;
    for (const field of DIFF_FIELDS) {
      const newVal = values[field];
      if (newVal === undefined) continue;
      const existingVal = existing[field];
      const differs =
        field === "creditLimit"
          ? // null means "no limit"; a 0 limit is a real value and must still be written
            existingVal == null ||
            roundMoney(Number(existingVal)) !== roundMoney(Number(newVal as number))
          : typeof newVal === "string"
            ? (typeof existingVal === "string" ? existingVal.trim() : "") !== newVal.trim()
            : existingVal !== newVal;
      if (differs) diff[field] = newVal;
    }

    const compliance: CustomerComplianceInput = {};
    if (values.tobaccoLicenseNo !== undefined) {
      const existingVal = existing.tobaccoLicenseNo as string | null | undefined;
      const newVal = values.tobaccoLicenseNo as string;
      if ((existingVal ?? "").trim() !== newVal.trim()) compliance.tobaccoLicenseNo = newVal;
    }
    if (values.tobaccoLicenseExpiry !== undefined) {
      const newDate = values.tobaccoLicenseExpiry as Date;
      const existingVal = existing.tobaccoLicenseExpiry as Date | null | undefined;
      const differs = !existingVal || new Date(existingVal).getTime() !== newDate.getTime();
      if (differs) compliance.tobaccoLicenseExpiry = newDate;
      if (newDate.getTime() < Date.now()) {
        IN.addRowNotes(sink, rowNumber, label, [
          IN.tobaccoExpiredNote(newDate.toISOString().slice(0, 10)),
        ]);
      }
    }

    // SA-305 (2): consent no longer rides `compliance` into `customersService.update` (that write
    // and the evidence insert were two independent statements — a DB hiccup between them could
    // leave consent granted with no evidence row). It goes through `setCustomerConsent`, which
    // writes the consent column(s) AND the evidence row in ONE tenantTransaction.
    const consentChannels: { field: "smsConsent" | "waConsent"; channel: "sms" | "wa" }[] = [
      { field: "smsConsent", channel: "sms" },
      { field: "waConsent", channel: "wa" },
    ];
    const consentInput: { smsConsent?: boolean; waConsent?: boolean } = {};
    const consentChanges: { field: "smsConsent" | "waConsent"; value: boolean }[] = [];
    for (const { field, channel } of consentChannels) {
      const newVal = values[field];
      if (newVal === undefined) continue;
      const existingVal = existing[field];
      if (Boolean(existingVal) !== Boolean(newVal)) {
        consentInput[field] = newVal as boolean;
        consentChanges.push({ field, value: newVal as boolean });
      }
      void channel; // kept for the meta shape read below
    }

    const planned: Record<string, { from: unknown; to: unknown }> = {};
    for (const [field, to] of Object.entries({ ...diff, ...compliance })) {
      // SA-1084: the report says the last 4 of an identity value, never the stored or the typed whole.
      planned[field] = IDENTITY_DIFF_FIELDS.has(field)
        ? { from: maskedIdentity(existing[field]), to: maskedIdentity(to) }
        : { from: existing[field] ?? null, to };
    }
    for (const { field, value } of consentChanges) {
      planned[field] = { from: existing[field] ?? null, to: value };
    }
    const hasDiff = Object.keys(diff).length > 0;
    const hasCompliance = Object.keys(compliance).length > 0;
    const hasConsent = consentChanges.length > 0;
    if (dryRun || (!hasDiff && !hasCompliance && !hasConsent)) return planned;

    if (hasDiff || hasCompliance) {
      await this.customersService.update(customerId, diff as any, {
        compliance: hasCompliance ? compliance : undefined,
        ...(!existing.id && { justCreated: true }),
      });
    }

    if (hasConsent) {
      try {
        await this.customersService.setCustomerConsent(customerId, consentInput, {
          userId,
          source: "import",
          fileName,
          row: rowNumber,
        });
      } catch {
        // SA-305 (2): a failing consent tx skips ONLY that row's consent — the rest of the row
        // (identity + other commercial fields, already committed above) still stands. Never
        // report a consent change that was not actually persisted.
        for (const { field } of consentChanges) delete planned[field];
        IN.addRowNotes(sink, rowNumber, label, [IN.consentNotRecordedNote]);
      }
    }
    return planned;
  }

  async importContacts(
    buffer: Buffer,
    userId: string,
    opts?: { dryRun?: boolean; fileName?: string },
  ): Promise<{
    created: number;
    updated: number;
    skipped: number;
    errors: string[];
    unchanged: number;
    rows: ImportRowPlan[];
    skippedRows: { row: number; label: string; reason: string }[];
    warnings: string[];
    notes: ImportNote[];
    unknownColumns: string[];
    dryRun: boolean;
  }> {
    const dryRun = !!opts?.dryRun;
    // Same CUSTOMERS soft-cap gate as the single-create path: a no-op unless the
    // tenant is over cap AND its grace window already expired. Checked once up
    // front rather than per row — an import is one user action, and the gate
    // blocks only brand-new customers (updates to existing ones stay allowed).
    await this.customersService.assertCustomerCapNotExceeded();

    const rows = this.parseCsv(buffer);
    const headers = rows.length > 0 ? Object.keys(rows[0]) : [];
    const resolvedColumns = resolveColumns(headers, CUSTOMER_COLUMNS);
    const unknownColumns = withoutCustomerLiteralHeaders(resolvedColumns.unknownColumns);

    let created = 0,
      updated = 0,
      skipped = 0;
    // A matched contact always re-patches its identity fields (pre-existing block, kept raw
    // this PR per SA-284), so every match counts as `updated`; `unchanged` stays 0 here.
    const unchanged = 0;
    const errors: string[] = [];
    const rowPlans: ImportRowPlan[] = [];
    const skippedRows: { row: number; label: string; reason: string }[] = [];
    const sink = IN.newNoteSink();
    // In-file claims, so a later row that resolves to the same customer is a "duplicate of row N"
    // in BOTH dryRun and a real run (a real run would otherwise name-match the customer an
    // earlier row just created, while the preview — which wrote nothing — planned two creates).
    const claimedZohoIds = new Map<string, number>();
    const claimedNames = new Map<string, { row: number; zohoContactId: string | null }>();
    // The walk-in customer's name and Customer ID are reserved: a row carrying either is skipped.
    const walkIn = await this.prisma
      .forTenant()
      .customer.findFirst({ where: { isWalkIn: true, deletedAt: null } });
    const claimedCustomerIds = new Map<string, number>();
    let rowNumber = 0;
    let lastNumber: string | null = null; // W-3827: the number the previous new customer got

    for (const row of rows) {
      rowNumber++;

      // B858/B859: any unparseable commercial cell skips the WHOLE row before any write —
      // never a partial identity write for a row with a bad commercial cell.
      const parsedCommercial = parseRow(row, resolvedColumns, CUSTOMER_COLUMNS);
      const preliminaryLabel =
        (row["Customer Name"] || row["Display Name"] || row["Company Name"] || "").trim() ||
        `row ${rowNumber}`;
      if (parsedCommercial.badCells.length > 0) {
        const first = parsedCommercial.badCells[0];
        const reason = `${first.column}: ${first.reason}`;
        skipped++;
        skippedRows.push({ row: rowNumber, label: preliminaryLabel, reason });
        errors.push(`${preliminaryLabel}: ${reason}`);
        rowPlans.push({ row: rowNumber, label: preliminaryLabel, action: "skip", reason });
        continue;
      }
      // SA-305 (1): a per-row warning for a cell that dropped its value without failing the row
      // (today, only an unmapped bare "Payment Terms" integer) — surfaced in both dryRun/real.
      IN.addRowNotes(sink, rowNumber, preliminaryLabel, parsedCommercial.notes);

      // Only import customer-type contacts (skip vendors etc.) — I4: record the skip so it's
      // visible in `rows`/`skippedRows`, not just the summary count.
      const contactType = (row["Contact Type"] || "customer").toLowerCase().trim();
      if (contactType && contactType !== "customer") {
        const reason = `Contact Type: not a customer (${contactType})`;
        skipped++;
        skippedRows.push({ row: rowNumber, label: preliminaryLabel, reason });
        rowPlans.push({ row: rowNumber, label: preliminaryLabel, action: "skip", reason });
        continue;
      }

      const name = (
        row["Customer Name"] ||
        row["Display Name"] ||
        row["Company Name"] ||
        ""
      ).trim();
      if (!name) {
        const reason = "Name is required";
        skipped++;
        skippedRows.push({ row: rowNumber, label: preliminaryLabel, reason });
        rowPlans.push({ row: rowNumber, label: preliminaryLabel, action: "skip", reason });
        continue;
      }

      const zohoContactId = (row["Customer ID"] || "").trim() || null;
      const skipContact = (reason: string) => {
        skipped++;
        skippedRows.push({ row: rowNumber, label: preliminaryLabel, reason });
        errors.push(`${preliminaryLabel}: ${reason}`);
        rowPlans.push({ row: rowNumber, label: preliminaryLabel, action: "skip", reason });
      };
      if (zohoContactId && claimedZohoIds.has(zohoContactId)) {
        skipContact(`duplicate of row ${claimedZohoIds.get(zohoContactId)}`);
        continue;
      }
      if (
        walkIn?.isWalkIn === true &&
        ((zohoContactId && zohoContactId === walkIn.zohoContactId) ||
          normalizeNameKey(name) === normalizeNameKey(walkIn.businessName))
      ) {
        skipContact(`Row ${rowNumber} skipped: this name is reserved for walk-in sales.`);
        continue;
      }

      // Extract all fields from CSV
      const displayName = (row["Display Name"] || "").trim() || null;
      const salutation = (row["Salutation"] || "").trim() || null;
      const firstName = (row["First Name"] || "").trim() || null;
      const lastName = (row["Last Name"] || "").trim() || null;
      // Main phone from Phone column (preferred), fallback to Billing Phone
      const phone =
        (row["Phone"] || row["Billing Phone"] || "").replace(/^'+/, "").replace(/'+/g, "").trim() ||
        null;
      // Mobile from MobilePhone column
      const mobile =
        (row["MobilePhone"] || "").replace(/^'+/, "").replace(/'+/g, "").trim() || null;
      const csvEmail = (row["EmailID"] || row["Email"] || "").trim().toLowerCase() || null;
      const currency = (row["Currency Code"] || "USD").trim() || "USD";
      const notes = (row["Notes"] || "").trim() || null;

      // Contact name: First+Last, or Billing Attention, or business name
      const contactName =
        [firstName, lastName].filter(Boolean).join(" ").trim() ||
        (row["Billing Attention"] || "").trim() ||
        name;

      // Billing address fields
      const billingLine1 = [row["Billing Address"], row["Billing Street2"]]
        .filter(Boolean)
        .join(", ")
        .trim();
      const billingCity = (row["Billing City"] || "").trim();
      const billingState = (row["Billing State"] || "").trim();
      const billingZip = (row["Billing Code"] || "").trim();
      const billingLatRaw = parseFloat(row["Billing Latitude"] || "");
      const billingLngRaw = parseFloat(row["Billing Longitude"] || "");
      const billingLat = isNaN(billingLatRaw) ? null : billingLatRaw;
      const billingLng = isNaN(billingLngRaw) ? null : billingLngRaw;
      const hasBilling = !!(billingLine1 || billingCity);

      // Shipping address fields
      const shippingLine1 = [row["Shipping Address"], row["Shipping Street2"]]
        .filter(Boolean)
        .join(", ")
        .trim();
      const shippingCity = (row["Shipping City"] || "").trim();
      const shippingState = (row["Shipping State"] || "").trim();
      const shippingZip = (row["Shipping Code"] || "").trim();
      const shippingLatRaw = parseFloat(row["Shipping Latitude"] || "");
      const shippingLngRaw = parseFloat(row["Shipping Longitude"] || "");
      const shippingLat = isNaN(shippingLatRaw) ? null : shippingLatRaw;
      const shippingLng = isNaN(shippingLngRaw) ? null : shippingLngRaw;
      // Only create shipping if it has data and differs from billing
      const hasShipping =
        !!(shippingLine1 || shippingCity) &&
        (shippingLine1 !== billingLine1 ||
          shippingCity !== billingCity ||
          shippingZip !== billingZip);

      // Find existing customer: prefer Zoho ID match, then fall back to
      // case-insensitive businessName match for customers imported before
      // zohoContactId tracking was wired up.
      // Both lookups also skip the walk-in customer, so a row naming it is handled like an unmatched row.
      // I2: both lookups exclude soft-deleted customers — a deleted match would otherwise run
      // the raw identity/address writes below, THEN throw "Restore the customer first" out of
      // `applyCustomerCommercialFields`, leaving a partial row (identity written, commercial not).
      let existing = zohoContactId
        ? await this.prisma.forTenant().customer.findFirst({
            where: excludeWalkIn({ zohoContactId, deletedAt: null }),
            include: { addresses: true, contactPersons: true },
            omit: IMPORT_IDENTITY_COMPARE,
          })
        : null;
      if (!existing && zohoContactId) {
        // W5: a Customer ID that belongs to a SOFT-DELETED customer is that customer — never a
        // reason to fall through to a name match or to create a second one. Same in both modes.
        const deleted = await this.prisma.forTenant().customer.findFirst({
          where: { zohoContactId, deletedAt: { not: null } },
          select: { id: true },
        });
        if (deleted) {
          skipContact("matches a deleted customer; restore it first");
          continue;
        }
      }
      if (!existing) {
        // A name an earlier row of THIS file already claimed decides the row before the DB is
        // asked — identical in dryRun (nothing written yet) and a real run.
        const claimedName = claimedNames.get(normalizeNameKey(name));
        if (claimedName) {
          if (
            zohoContactId &&
            claimedName.zohoContactId &&
            claimedName.zohoContactId !== zohoContactId
          ) {
            skipContact(
              `Customer ID ${zohoContactId} not found; name matches a customer with Customer ID ${claimedName.zohoContactId}`,
            );
          } else {
            skipContact(`duplicate of row ${claimedName.row}`);
          }
          continue;
        }
        // I2: ambiguity must be decided BEFORE any write — `findMany(take 2)` + skip, the same
        // rule and "same normalization" (case-insensitive exact) as the product name match.
        const byName = await this.prisma.forTenant().customer.findMany({
          where: excludeWalkIn({
            businessName: { equals: name, mode: "insensitive" as const },
            deletedAt: null,
          }),
          include: { addresses: true, contactPersons: true },
          omit: IMPORT_IDENTITY_COMPARE,
          take: 2,
        });
        if (byName.length > 1) {
          skipContact(`ambiguous name (${byName.length} matches)`);
          continue;
        }
        const nameMatch = byName[0] ?? null;
        // Same rule as products' SKU (I1): the name fallback exists for customers imported
        // before Customer ID tracking. A name match carrying a DIFFERENT Customer ID is another
        // Zoho contact — never merge the two.
        if (
          nameMatch &&
          zohoContactId &&
          nameMatch.zohoContactId &&
          nameMatch.zohoContactId !== zohoContactId
        ) {
          skipContact(
            `Customer ID ${zohoContactId} not found; name matches a customer with Customer ID ${nameMatch.zohoContactId}`,
          );
          continue;
        }
        existing = nameMatch;
      }

      if (existing && claimedCustomerIds.has(existing.id)) {
        skipContact(`duplicate of row ${claimedCustomerIds.get(existing.id)}`);
        continue;
      }
      // B956: a formula-led name rejects THIS row (never the batch, never a half-write); only a
      // CHANGED name is checked, so a legacy value re-imported unchanged still updates its row.
      const nameViolation = customerNameViolation(
        { businessName: name, contactName, displayName },
        existing,
      );
      if (nameViolation) {
        skipContact(nameViolation);
        continue;
      }
      // B964: the same rule for the row's billing/shipping address text and its tobacco license number (change-only for the
      // license against an existing customer): reject THIS row before any write; the importer never reads or rewrites stored rows.
      // Change-only (lead Opus on #3010): an address cell is checked only when the importer WILL write it: always for a new
      // customer, and for an existing one only when that address type is missing AND the row has that address to write (shipping equal to billing writes no shipping row).
      const hasStoredBilling = (existing?.addresses ?? []).some((a) => a.addressType === "BILLING");
      const hasStoredShipping = (existing?.addresses ?? []).some(
        (a) => a.addressType === "SHIPPING",
      );
      const textViolation =
        (hasStoredBilling || !hasBilling
          ? null
          : addressViolation({
              line1: billingLine1,
              city: billingCity,
              state: billingState,
              zip: billingZip,
            })) ??
        (hasStoredShipping || !hasShipping
          ? null
          : addressViolation({
              line1: shippingLine1,
              city: shippingCity,
              state: shippingState,
              zip: shippingZip,
            })) ??
        this.commercialTextViolation(parsedCommercial.values, existing) ??
        // B984: the row's person name (salutation / first / last name). A ContactPerson is created only for a row with a first or last
        // name, for a new customer or an existing one with none: that write is verbatim, so it is checked WITHOUT a stored row.
        // Otherwise only a CHANGED value is checked, against the customer's own copy.
        personNameViolation(
          { salutation, firstName, lastName },
          (firstName || lastName) && (!existing || (existing.contactPersons?.length ?? 0) === 0)
            ? null
            : (existing as never),
        );
      if (textViolation) {
        skipContact(textViolation);
        continue;
      }
      const claimZohoId = zohoContactId ?? existing?.zohoContactId ?? null;
      if (existing) claimedCustomerIds.set(existing.id, rowNumber);
      if (claimZohoId) claimedZohoIds.set(claimZohoId, rowNumber);
      claimedNames.set(normalizeNameKey(name), { row: rowNumber, zohoContactId: claimZohoId });
      if (existing?.businessName) {
        claimedNames.set(normalizeNameKey(existing.businessName), {
          row: rowNumber,
          zohoContactId: claimZohoId,
        });
      }

      if (existing) {
        // Update the existing customer with any missing/new fields
        let contactDetailsWritten = false;
        try {
          if (!dryRun) {
            await this.prisma.forTenant().customer.update({
              where: { id: existing.id },
              data: {
                ...(zohoContactId && !existing.zohoContactId && { zohoContactId }),
                ...(displayName !== null && { displayName }),
                ...(salutation !== null && { salutation }),
                ...(firstName !== null && { firstName }),
                ...(lastName !== null && { lastName }),
                ...(phone !== null && !existing.phone && { phone }),
                ...(mobile !== null && { mobile }),
                ...(csvEmail !== null && { email: csvEmail }),
                ...(notes !== null && { notes }),
                currency,
                contactName:
                  existing.contactName === existing.businessName
                    ? contactName || existing.contactName
                    : existing.contactName,
              },
            });
            contactDetailsWritten = true; // from here on, a throw leaves part of the row written

            // Add billing address if not already present
            const existingBilling = existing.addresses.find((a) => a.addressType === "BILLING");
            if (!existingBilling && hasBilling) {
              await this.prisma.forTenant().customerAddress.create({
                data: {
                  customerId: existing.id,
                  label: "Billing",
                  line1: billingLine1 || billingCity || "Unknown",
                  city: billingCity || "Unknown",
                  state: billingState || "Unknown",
                  ...addressStateFields(billingState, billingZip),
                  zip: billingZip || "00000",
                  lat: billingLat,
                  lng: billingLng,
                  addressType: "BILLING",
                  isDefault: true,
                },
              });
            }

            // Add shipping address if not already present and differs from billing
            const existingShipping = existing.addresses.find((a) => a.addressType === "SHIPPING");
            if (!existingShipping && hasShipping) {
              await this.prisma.forTenant().customerAddress.create({
                data: {
                  customerId: existing.id,
                  label: "Shipping",
                  line1: shippingLine1 || shippingCity || "Unknown",
                  city: shippingCity || "Unknown",
                  state: shippingState || "Unknown",
                  ...addressStateFields(shippingState, shippingZip),
                  zip: shippingZip || "00000",
                  lat: shippingLat,
                  lng: shippingLng,
                  addressType: "SHIPPING",
                  isDefault: false,
                },
              });
            }

            // Add contact person if we have a name and none exists yet
            if ((firstName || lastName) && existing.contactPersons.length === 0) {
              await this.prisma.forTenant().contactPerson.create({
                data: {
                  customerId: existing.id,
                  salutation: salutation || null,
                  firstName: firstName || contactName,
                  lastName: lastName || null,
                  email: csvEmail || null,
                  phone: phone || null,
                  mobile: mobile || null,
                  isPrimary: true,
                },
              });
            }
          }

          // B858/B859 FIX4: commercial columns (payment terms, pricing tier, credit limit, tax,
          // tobacco licence, consent) go through CustomersService.update for BOTH matched and
          // created rows — the identity/address code above is unchanged (SA-284 binding).
          const commercialChanges = await this.applyCustomerCommercialFields({
            customerId: existing.id,
            values: parsedCommercial.values,
            existing,
            userId,
            rowNumber,
            fileName: opts?.fileName,
            dryRun,
            sink,
            label: preliminaryLabel,
          });

          updated++;
          rowPlans.push({
            row: rowNumber,
            label: preliminaryLabel,
            action: "update",
            changes: commercialChanges,
          });
        } catch (e: any) {
          // I2b: nothing on this row is silent. Before any write, a throw is a clean skip. After
          // the (pre-existing, raw) contact-details write, the row is NOT a skip — those details
          // are saved — so it stays an update and carries the failure as a warning + error;
          // re-importing the row applies the rest (the importer is idempotent).
          const reason = e instanceof HttpException ? e.message : "import failed";
          if (e instanceof HttpException) {
            errors.push(`${preliminaryLabel}: ${reason}`);
          } else {
            this.pushRowError(errors, `${name} (update)`, e);
          }
          if (contactDetailsWritten) {
            const note = IN.commercialNotSavedNote(reason);
            updated++;
            IN.addRowNotes(sink, rowNumber, preliminaryLabel, [note]);
            rowPlans.push({
              row: rowNumber,
              label: preliminaryLabel,
              action: "update",
              changes: {},
              ...IN.planNotes([note]),
            });
          } else {
            skipped++;
            skippedRows.push({ row: rowNumber, label: preliminaryLabel, reason });
            rowPlans.push({ row: rowNumber, label: preliminaryLabel, action: "skip", reason });
          }
        }
        continue;
      }

      // Generate a unique username from business name
      const baseUsername = this.slugify(name);
      let username = baseUsername;
      let suffix = 1;
      while (await this.prisma.forTenant().user.findFirst({ where: { username } })) {
        username = `${baseUsername}_${suffix++}`;
      }

      // Determine user email: use CSV email if not taken, otherwise synthetic
      let userEmail: string;
      if (csvEmail) {
        const emailTaken = await this.prisma
          .forTenant()
          .user.findFirst({ where: { email: csvEmail } });
        userEmail = emailTaken ? `${username}@imported.local` : csvEmail;
      } else {
        userEmail = `${username}@imported.local`;
      }

      let customerCreated = false;
      try {
        let createdChanges: Record<string, { from: unknown; to: unknown }> = {};
        if (!dryRun) {
          const hashedPassword = await bcrypt.hash(this.generateTempPassword(), 10);
          let newCustomerId = "";

          await this.prisma.tenantTransaction(async (tx) => {
            const user = await tx.user.create({
              data: {
                email: userEmail,
                username,
                password: hashedPassword,
                role: UserRole.CUSTOMER,
                forcePasswordChange: true,
              },
            });

            const customer = await tx.customer.create({
              data: {
                userId: user.id,
                businessName: name,
                contactName: contactName || name,
                displayName: displayName || null,
                salutation: salutation || null,
                firstName: firstName || null,
                lastName: lastName || null,
                phone: phone || null,
                mobile: mobile || null,
                email: csvEmail || null,
                currency,
                notes: notes || null,
                zohoContactId: zohoContactId || null,
                customerNumber: await nextCustomerNumber(tx, this.prisma.getTenantId(), lastNumber),
              },
            });
            newCustomerId = customer.id;
            lastNumber = customer.customerNumber;

            // Billing address
            if (hasBilling) {
              await tx.customerAddress.create({
                data: {
                  customerId: customer.id,
                  label: "Billing",
                  line1: billingLine1 || billingCity || "Unknown",
                  city: billingCity || "Unknown",
                  state: billingState || "Unknown",
                  ...addressStateFields(billingState, billingZip),
                  zip: billingZip || "00000",
                  lat: billingLat,
                  lng: billingLng,
                  addressType: "BILLING",
                  isDefault: true,
                },
              });
            }

            // Shipping address (only if different from billing)
            if (hasShipping) {
              await tx.customerAddress.create({
                data: {
                  customerId: customer.id,
                  label: "Shipping",
                  line1: shippingLine1 || shippingCity || "Unknown",
                  city: shippingCity || "Unknown",
                  state: shippingState || "Unknown",
                  ...addressStateFields(shippingState, shippingZip),
                  zip: shippingZip || "00000",
                  lat: shippingLat,
                  lng: shippingLng,
                  addressType: "SHIPPING",
                  isDefault: false,
                },
              });
            }

            // Create contact person entry if we have a name
            if (firstName || lastName) {
              await tx.contactPerson.create({
                data: {
                  customerId: customer.id,
                  salutation: salutation || null,
                  firstName: firstName || contactName,
                  lastName: lastName || null,
                  email: csvEmail || null,
                  phone: phone || null,
                  mobile: mobile || null,
                  isPrimary: true,
                },
              });
            }
          });
          customerCreated = true;

          // B858/B859 FIX4: commercial columns for a brand-new row go through the same
          // CustomersService.update path as a matched row (SA-284 a) — never folded into the
          // raw tx.customer.create data above.
          createdChanges = await this.applyCustomerCommercialFields({
            customerId: newCustomerId,
            values: parsedCommercial.values,
            existing: {},
            userId,
            rowNumber,
            fileName: opts?.fileName,
            dryRun,
            sink,
            label: preliminaryLabel,
          });
        } else {
          // Preview: plan the commercial fields for the would-be customer; nothing is written.
          createdChanges = await this.applyCustomerCommercialFields({
            customerId: "",
            values: parsedCommercial.values,
            existing: {},
            userId,
            rowNumber,
            fileName: opts?.fileName,
            dryRun,
            sink,
            label: preliminaryLabel,
          });
        }

        created++;
        rowPlans.push({
          row: rowNumber,
          label: preliminaryLabel,
          action: "create",
          changes: createdChanges,
        });
      } catch (e: any) {
        if (customerCreated) {
          // The customer (user, addresses, contact person) committed in its own transaction;
          // only the commercial columns that follow failed. It is a created row with a visible
          // failure, never a "skip" (that would claim nothing was written).
          const reason = e instanceof HttpException ? e.message : "import failed";
          if (e instanceof HttpException) errors.push(`${preliminaryLabel}: ${reason}`);
          else this.pushRowError(errors, name, e);
          const note = IN.commercialNotSavedNote(reason);
          created++;
          IN.addRowNotes(sink, rowNumber, preliminaryLabel, [note]);
          rowPlans.push({
            row: rowNumber,
            label: preliminaryLabel,
            action: "create",
            changes: {},
            ...IN.planNotes([note]),
          });
          continue;
        }
        // P2002 = unique constraint violation — the customer (or their user account)
        // already exists in the database. Treat as a skip rather than an error so
        // re-importing the same CSV doesn't flood the UI with noise.
        // I4: every skip reason lands in `rows`/`skippedRows` — previously a failed create
        // never appeared there at all (invisible except for the summary's "skipped" count).
        skipped++;
        const reason = e?.code === "P2002" ? "already exists" : "import failed";
        if (e?.code === "P2002") {
          errors.push(`${preliminaryLabel}: ${reason}`);
        } else {
          this.pushRowError(errors, name, e);
        }
        skippedRows.push({ row: rowNumber, label: preliminaryLabel, reason });
        rowPlans.push({ row: rowNumber, label: preliminaryLabel, action: "skip", reason });
      }
    }

    // The import ALWAYS succeeds — this only opens a grace window when the rows
    // just written pushed the tenant over cap. Never throws. dryRun writes nothing,
    // so it never opens a grace window either.
    if (!dryRun && created > 0) await this.customersService.maybeStartCustomerGrace();

    return {
      created,
      updated,
      skipped,
      errors,
      unchanged,
      rows: rowPlans,
      skippedRows,
      warnings: sink.warnings,
      notes: sink.notes,
      unknownColumns,
      dryRun,
    };
  }

  async importInvoices(
    buffer: Buffer,
    userId: string,
    by: PaymentRecorder, // W-1503 K2a: `recorderOf(user, "IMPORT")`; stamps the synthetic payment rows
    /** Row 510: the support agent's id when the import runs in a support session (the marker's audit rows name it). */
    impersonatedBy?: string | null,
    answers?: string,
  ): Promise<
    {
      imported: number;
      updated: number;
      skipped: number;
      errors: string[];
      restrictedLines: ImportRestrictedLine[];
    } & ImportAsked
  > {
    // B1405: judge the decoded rows against what this importer reads, before any write (invoice-import-preconditions.ts);
    // `rows` carries the payment headers under their canonical names, the only form the writer reads.
    const { rows, refusal } = checkInvoiceFile(this.parseCsv(buffer), ...csvShape(buffer));
    if (refusal) {
      throw new BadRequestException({
        code: API_ERROR_CODES.IMPORT_INVOICE_FILE_REFUSED,
        message: refusal.message,
        problems: refusal.problems,
      });
    }
    let imported = 0,
      updated = 0,
      skipped = 0;
    // F-05 (#2093): IMPORT IS EXEMPT — every row imports unchanged; flag only. Collected as we go
    // (customer + catalog productIds per newly-created invoice), checked in ONE batch per
    // customer AFTER the loop (never per row) so a 500-row file issues a handful of reads, not
    // hundreds.
    const flagCandidates: ImportedCandidate[] = [];
    // Invoice import auto-creates missing customers as a side effect; track that so
    // the CUSTOMERS grace window still opens if those rows push the tenant over cap.
    // No pre-check here — the soft cap blocks only a deliberate new-customer create,
    // never a finance import.
    let autoCreatedCustomers = false;
    let lastNumber: string | null = null; // W-3827: the number the previous new customer got
    const errors: string[] = [];
    const run = new ImportRun(buffer, errors, this.prisma.getTenantId() ?? "", answers);
    const customers = new ImportCustomers(this.prisma, run);

    // Group by Invoice ID
    const groups: Record<string, any[]> = {};
    const groupFirstRow = new Map<any[], number>();
    let rowIndex = 0;
    for (const row of rows) {
      rowIndex++;
      // F5 (REG-B268-E, cause-ruling.md §2 D2 follow-up): normalize with
      // `.trim()` AT GROUPING TIME, not just later at `importRef` (:663). A
      // whitespace-only "Invoice ID"/"Invoice Number" cell (a space, a tab, a
      // stray quoted blank) was truthy before the trim, so it grouped and
      // reached the fallback branch with an empty `importRef` — the exact
      // shape that skips the idempotency lookup entirely and mints a fresh
      // number on every re-upload of the same row (B268/D4). Reject it HERE
      // instead, as a reported error row, so it is never silently dropped
      // (the old `if (!id) continue`) nor silently duplicated.
      // Opus re-check fix: trim EACH source BEFORE the `||` fallback — trimming
      // only the joined result let a whitespace-only "Invoice ID" (truthy pre-trim)
      // win the `||` and shadow a perfectly valid "Invoice Number", turning a
      // healthy row into a spurious "missing invoice id" error. Only a row where
      // BOTH sources are blank after their own trim is actually missing.
      const id = invoiceGroupId(row);
      if (!id) {
        skipped++;
        errors.push(`Row ${rowIndex}: missing invoice id`);
        continue;
      }
      if (!groups[id]) {
        groups[id] = [];
        groupFirstRow.set(groups[id], rowIndex);
      }
      groups[id].push(row);
    }

    const year = await numberYear(this.prisma, this.prisma.getTenantId());

    // B268/D4: every group carrying a source "Invoice Number" is processed BEFORE
    // any group without one (a stable partition — `filter` keeps file order inside
    // each half), so a fallback mint can never take a number that a later
    // source-numbered row in the SAME file will claim verbatim.
    const groupEntries = Object.entries(groups);
    const hasSourceNumber = (rows: any[]) => Boolean((rows[0]["Invoice Number"] || "").trim());
    const orderedGroups = [
      ...groupEntries.filter(([, rows]) => hasSourceNumber(rows)),
      ...groupEntries.filter(([, rows]) => !hasSourceNumber(rows)),
    ];

    // The walk-in customer's name is reserved: an invoice naming it is skipped, never attached to it.
    const walkInRow = await this.prisma
      .forTenant()
      .customer.findFirst({ where: { isWalkIn: true, deletedAt: null } });
    const walkInName = walkInRow?.isWalkIn === true ? walkInRow.businessName : null;

    const keysOf = ([groupId, [first]]: [string, any[]]) => [
      `name:${customerKey((first["Customer Name"] || first["Company Name"] || "").trim())}`,
      `invoice:${groupId}`,
    ];
    const unrun = await run.groups(orderedGroups, keysOf, async ([groupId, invoiceRows]) => {
      const first = invoiceRows[0];
      const customerName = (first["Customer Name"] || first["Company Name"] || "").trim();
      if (!customerName) {
        skipped++;
        run.notWritten(
          `Row ${groupFirstRow.get(invoiceRows)} has no customer name. Nothing was written. Add the name, then import the row again.`,
        );
        return;
      }
      if (walkInName && normalizeNameKey(customerName) === normalizeNameKey(walkInName)) {
        skipped++;
        errors.push(
          `Row ${groupFirstRow.get(invoiceRows)} skipped: this name is reserved for walk-in sales.`,
        );
        return;
      }

      // #2190: a money cell that is not a plain number refuses the file before any write (checkInvoiceFile); this guards only a group the check never judged
      // (never a silent $0). Blank/absent cells keep today's defaults.
      const money = readInvoiceMoney(invoiceRows);
      if (!money.ok) {
        skipped++;
        errors.push(
          `${(first["Invoice Number"] || "").trim() || (first["Invoice ID"] || "").trim() || customerName}: ${money.reason}`,
        );
        return;
      }

      const total = money.total;
      // B268/D4: a row carrying a source number keeps it verbatim (the upsert-by-number
      // branch below repairs status drift on re-import). A row with NO source number is a
      // live mint, not a preserved import — reserved further down, inside the try, via
      // NumberingService so it never collides with a real tenant invoice.
      const numberFromSource = (first["Invoice Number"] || "").trim();
      // The CSV's own group key. For a source-numberless row this is the ONLY
      // durable identity the created invoice has (nothing else from the row is
      // persisted), so re-import idempotency keys on it (B268/D4).
      const importRef = (first["Invoice ID"] || "").trim();
      // B335 (invoice slice): an absent or unreadable Invoice Date is refused up front (checkInvoiceFile); the fallback is only
      // for a group the check never judges (no customer), which the writer skips before this line.
      const issueDate = parseImportInvoiceDate(first["Invoice Date"]) ?? new Date();
      const invoiceByRef = async (ref: string) => {
        const id = await this.externalRefs.findLocalId(
          ImportEntityType.INVOICE,
          IMPORT_INVOICE_REF_SOURCE,
          ref,
        );
        return id ? this.prisma.forTenant().invoice.findFirst({ where: { id } }) : null;
      };
      // An invoice that reused an ID for another customer or total is under the longer key, so the plain key stays with the
      // ORIGINAL invoice (REG-B268-F).
      const refOf = (customerId: string) => `${importRef}|${customerId}|${total.toFixed(2)}`;
      const sameTotal = (p: { total: unknown }) => !(Math.abs(Number(p.total) - total) > 0.01);
      const invoiceById = async (...customerIds: string[]) => {
        if (!importRef) return null;
        // one whose total was changed here since gives way to the one that still has the file's total
        let changed: Awaited<ReturnType<typeof invoiceByRef>> = null;
        for (const id of customerIds) {
          const found = await invoiceByRef(refOf(id));
          if (found && sameTotal(found)) return found;
          changed ??= found;
        }
        return changed ?? invoiceByRef(importRef);
      };

      // W-3478 rule 2: the invoice that is already here (same ID or number, same total) names the customer, unless the
      // file's name is another live customer. Then the one whole name. Only then a new one.
      const { sure, like } = await customers.find(customerName);
      const called = like.filter((c) => customerKey(c.businessName) === customerKey(customerName));
      const other = (p: { customerId: string }) =>
        !!sure && !sure.deletedAt && sure.id !== p.customerId;
      let prior = numberFromSource
        ? await this.prisma
            .forTenant()
            .invoice.findFirst({ where: { invoiceNumber: numberFromSource } })
        : await invoiceById(...(sure ? [sure] : called).map((c) => c.id)); // the answer may have been any of them
      let customer: { id: string } | null = null;
      if (prior && sameTotal(prior) && !other(prior)) customer = { id: prior.customerId };
      else if (prior && numberFromSource) {
        const choice = run.ask(
          `invoice:${groupId}`,
          `Invoice ${numberFromSource} is already here: ${customers.nameOf(prior.customerId)}, ${fmtPdfMoney(Number(prior.total))}. The file says ${customerName}, ${fmtPdfMoney(total)}. Nothing was written yet. To bring it in as another invoice, give it its own number in the file and import that row again.`,
          {
            same: "It's the same invoice. Keep the customer and total that are here.",
            skip: "Leave out",
          },
        );
        if (choice === "skip") run.note(`Invoice ${numberFromSource} was left out.`, prior.id);
        if (choice !== "same") {
          skipped++;
          return;
        }
        customer = { id: prior.customerId };
      } else {
        const chosen = sure ?? (await customers.choose(customerName));
        if (!chosen) {
          skipped++;
          return;
        }
        if (chosen !== "new") customer = chosen;
      }

      // Auto-create customer if not found
      if (!customer) {
        // B956: same rule as the contact importer: reject this invoice group, never half-write.
        const nameViolation = customerNameViolation({
          businessName: customerName,
          contactName: customerName,
        });
        if (nameViolation) {
          skipped++;
          errors.push(`${customerName}: ${nameViolation}`);
          return;
        }
        // B964: the auto-created customer's billing address text, same rule, before any user or customer write
        const addressText = addressViolation({
          line1: (first["Billing Address"] || first["Billing Street"] || "").trim(),
          city: (first["Billing City"] || "").trim(),
          state: (first["Billing State"] || "").trim(),
          zip: (first["Billing Code"] || "").trim(),
        });
        if (addressText) {
          skipped++;
          errors.push(`${customerName}: ${addressText}`);
          return;
        }
        const baseUsername = this.slugify(customerName);
        let username = baseUsername;
        let usernameSeq = 1;
        while (await this.prisma.forTenant().user.findFirst({ where: { username } })) {
          username = `${baseUsername}_${usernameSeq++}`;
        }
        const userEmail = `${username}@imported.local`;
        const existingUser = await this.prisma.forTenant().user.findFirst({
          where: { OR: [{ email: userEmail }, { username }] },
        });
        if (existingUser) {
          skipped++;
          errors.push(`${customerName}: user conflict, skipped`);
          return;
        }
        try {
          const hashedPassword = await bcrypt.hash(this.generateTempPassword(), 10);
          const street = (first["Billing Address"] || first["Billing Street"] || "").trim();
          const city = (first["Billing City"] || "").trim();
          const state = (first["Billing State"] || "").trim();
          const zip = (first["Billing Code"] || "").trim();
          const phone = (first["Billing Phone"] || "").replace(/['+]/g, "").trim();

          customer = (await this.prisma.tenantTransaction(async (tx) => {
            const user = await tx.user.create({
              data: {
                email: userEmail,
                username,
                password: hashedPassword,
                role: UserRole.CUSTOMER,
                forcePasswordChange: true,
              },
            });
            const created = await tx.customer.create({
              data: {
                userId: user.id,
                businessName: customerName,
                contactName: customerName,
                phone: phone || null,
                customerNumber: await nextCustomerNumber(tx, this.prisma.getTenantId(), lastNumber),
              },
            });
            lastNumber = created.customerNumber;
            if (street || city) {
              await tx.customerAddress.create({
                data: {
                  customerId: created.id,
                  label: "default",
                  line1: street || city || "Unknown",
                  city: city || "Unknown",
                  state: state || "Unknown",
                  ...addressStateFields(state, zip),
                  zip: zip || "00000",
                  isDefault: true,
                },
              });
            }
            return created;
          })) as { id: string };
          customers.add(customer.id, customerName);
          autoCreatedCustomers = true;
        } catch (e: any) {
          skipped++;
          this.pushRowError(errors, customerName, e);
          return;
        }
      }

      // A name that was just answered or made: its own earlier invoice, if this ID was reused
      if (!numberFromSource && !sure) prior = await invoiceById(customer.id);

      const subtotal = money.subtotal || total;
      const discount = money.discount;
      const shippingFee = money.shippingFee;
      const notes = first["Notes"] || null;
      const terms = first["Terms & Conditions"] || null;

      let dueDate: Date | null = null;
      let paidDate: Date | null = null;
      // #2493: the literal calendar day the CSV names, never `new Date(raw)` (whose offset or
      // server zone can move the day); see importCalendarDay.
      // round 8: the check has already refused any date that is not a real calendar day; the writer reads through the same helper
      dueDate = parseImportInvoiceDate(first["Due Date"]);
      paidDate = parseImportInvoiceDate(first["Payment Date"] || first["Last Payment Date"]);

      // Status: the file's word, overruled by a stated balance (Zoho may show "Overdue" for invoices paid in cash outside the system)
      const balanceDue = money.balanceDue;
      const status = resolveImportStatus(first["Invoice Status"], balanceDue, total);

      const paidAt = status === InvoiceStatus.PAID ? paidDate || dueDate || issueDate : null;

      const filePaid = status === InvoiceStatus.PAID || status === InvoiceStatus.PARTIAL;
      const paidAmount = filePaid ? importPaidAmount(status, balanceDue, total) : 0;

      // Build line items; try to match product by SKU
      const itemsData: any[] = [];
      for (const row of invoiceRows) {
        const description = (row["Item Name"] || "").replace(/[\n\r]+/g, " ").trim() || "Item";
        const qty = parseImportQuantity(row["Quantity"]) ?? 1; // the same reader the check judges with
        if (qty <= 0) continue;
        const line = money.lines.get(row)!;
        const unitPrice = line.unitPrice;
        const itemDiscount = line.discount;
        const sub = importLineSubtotal(qty, line);
        const sku = (row["SKU"] || "").trim();

        let productId: string | undefined;
        if (sku) {
          const product = await this.prisma.forTenant().product.findFirst({
            where: { sku: { equals: sku, mode: "insensitive" } },
          });
          if (product) productId = product.id;
        }
        if (!productId && sku) {
          const product = await this.prisma.forTenant().product.findFirst({
            where: { unitSku: { equals: sku, mode: "insensitive" } },
          });
          if (product) productId = product.id;
        }
        if (!productId && description && description !== "Item") {
          const product = await this.prisma.forTenant().product.findFirst({
            where: { name: { equals: description, mode: "insensitive" } },
          });
          if (product) productId = product.id;
        }

        itemsData.push({
          description,
          qty,
          unitPrice,
          discount: itemDiscount,
          taxRate: 0,
          subtotal: sub,
          ...(productId ? { productId } : {}),
          tenantId: this.prisma.getTenantId(), // nested creates bypass forTenant() extension
        });
      }

      if (itemsData.length === 0) {
        itemsData.push({
          description: "Services",
          qty: 1,
          unitPrice: total,
          discount: 0,
          taxRate: 0,
          subtotal: total,
          tenantId: this.prisma.getTenantId(), // nested creates bypass forTenant() extension
        });
      }
      stampInvoicePositions(itemsData); // W-1187: an imported invoice lists its lines in the file's row order

      let invoiceNumber = numberFromSource;
      // A fallback row has no number until `reserveNext` returns, so a failure
      // before that would otherwise be reported with an empty identifier.
      const rowLabel = numberFromSource
        ? numberFromSource
        : importRef
          ? `import-ref ${importRef}`
          : `${customerName} (no invoice number)`;
      let refToRecord = importRef;
      // W-3478: counts the row and puts its line in the report
      const word = (st: string) => st.toLowerCase().replace("_", " ");
      let to: InvoiceStatus = status; // where an invoice that is already here ends
      let open = ""; // why the file's status and payment were not written to it
      const done = (wrote: boolean, was: InvoiceStatus, id: string) => {
        if (wrote) updated++;
        else skipped++;
        if (open)
          return run.notWritten(
            `${rowLabel}: ${open}${wrote ? " Only the due date was changed." : ""}`,
            id,
          );
        run.note(
          wrote
            ? `${rowLabel} is already here and was updated: ${was === to ? "its dates or what was paid" : `from ${word(was)} to ${word(to)}`}.`
            : `${rowLabel} is already here. Nothing was changed.`,
          id,
        );
      };
      try {
        if (prior && !numberFromSource) {
          // F3 (REG-B268-D): the ("import", CSV "Invoice ID") key has no
          // file/job scope, so an unrelated document from a DIFFERENT file
          // whose "Invoice ID" cell happens to collide with a prior import
          // must never silently overwrite that prior invoice. Compare the
          // prior's customer AND total against THIS row before treating it as
          // a re-import; either differing means a NEW invoice, not an update.
          if (prior.customerId !== customer.id || !sameTotal(prior)) {
            errors.push(
              `${rowLabel}: Invoice ID "${importRef}" is already used by a different invoice ` +
                `(customer or total mismatch) — imported as a new invoice instead of updating it`,
            );
            refToRecord = refOf(customer.id);
            prior = null;
          } else if (dayText(prior.issueDate) !== dayText(issueDate)) {
            // W-3478 rule 4: another date is asked once; the answer is kept under a key that holds the day
            const dayRef = `${refOf(customer.id)}|${issueDate.toISOString().slice(0, 10)}`;
            const known = await invoiceByRef(dayRef);
            const choice = known
              ? null
              : run.ask(
                  `invoice:${groupId}`,
                  `Invoice ID ${importRef} of ${customerName} is already here with the date ${dayText(prior.issueDate)}. The file says ${dayText(issueDate)}. Nothing was written yet.`,
                  { same: "It's the same invoice", new: "Add as a new invoice" },
                );
            if (!known && !choice) {
              skipped++;
              return;
            }
            if (choice === "same")
              await this.externalRefs.record(
                ImportEntityType.INVOICE,
                prior.id,
                IMPORT_INVOICE_REF_SOURCE,
                dayRef,
              );
            if (choice === "new") refToRecord = dayRef;
            prior = known ?? (choice === "same" ? prior : null);
          }
        }
        const existing = prior;
        if (existing) {
          // If the invoice already exists, only sync the Zoho-authoritative status, dueDate and paidAt, and the payment
          // the file says was made. Totals/items/customer assignment are preserved so any local edits aren't clobbered,
          // but re-importing the same CSV will repair any status drift (e.g. a Draft that got auto-flipped to Overdue
          // by an earlier buggy recalc).
          // #2262 / SA-404b: the status write and its synthetic payment are ONE tx that updates the
          // Invoice row (the void invariant; invoice + payment atomic). #2468 / SA-468: that tx locks
          // the row first and re-reads it — an invoice the app VOIDed or WROTE OFF is never resurrected by the
          // external file (a row error, no write), even when the void lands while this import waits.
          const wrote = await this.prisma.tenantTransaction(async (tx) => {
            // SA-214 house order (Order → Invoice): the flip to WRITTEN_OFF below also locks the Order.
            await lockInvoiceRow(tx, existing.id, existing.orderId);
            const locked = await tx.invoice.findFirst({ where: { id: existing.id } });
            const cur = locked ?? existing;
            // W-3478 rule 5: only an import's own stand-in is topped up; a real payment, also one on its way, never is
            const here = filePaid
              ? await tx.invoicePayment.findMany({
                  where: { invoiceId: existing.id, status: { in: [...DEDUPE_STATUSES] } },
                })
              : [];
            const missing = roundMoney(
              Math.min(paidAmount, Number(cur.total)) - sumConfirmed(here),
            );
            // the same invoice with another total in the file: paid or part paid is judged by the total that is here
            const change =
              filePaid && !sameTotal(cur)
                ? importPaymentStatus(
                    { status, total: cur.total, dueDate },
                    [...here, { amount: Math.max(missing, 0), status: CONFIRMED_STATUS }],
                    new Date(),
                    null, // no zone: a zone only tells when an invoice with nothing paid is overdue
                  )
                : null;
            const next = { status, paidAt, ...change };
            // still paid by the total here: the day it was paid stays
            if (change?.status === "PAID" && cur.status === "PAID") next.paidAt = cur.paidAt;
            const newDue = (cur.dueDate?.getTime() ?? 0) !== (dueDate?.getTime() ?? 0);
            const needsUpdate =
              missing > 0.01 ||
              newDue ||
              cur.status !== next.status ||
              (cur.paidAt?.getTime() ?? 0) !== (next.paidAt?.getTime() ?? 0);
            // #2478: nothing would change (e.g. an already-VOID invoice re-imported as void) ⇒ a
            // silent no-op skip, every run. Only a re-import that WOULD write is refused below.
            if (!needsUpdate) return false;
            const refused = locked ? importPaymentRefusal(locked.status) : null;
            if (refused) throw new ImportRowRefused(`${refused} — re-import skipped`);
            // W-3625: the file is older than the take-back of this write-off: a silent skip, as when it stood.
            if (status === InvoiceStatus.WRITTEN_OFF && (await writeOffTakenBack(tx, cur.id)))
              return false;
            // SA-1130: an order-linked invoice with an open price review is not moved past it by a file.
            if (
              locked?.orderId &&
              (await hasOpenReviewBlock(tx, locked.orderId, locked.tenantId ?? undefined))
            )
              throw new ImportRowRefused(IMPORT_REVIEW_REQUIRED_REASON);
            if (await importSyncOutOfStep(tx, locked, status))
              // B1659 F-7: a file never issues a DRAFT out of step
              throw new ImportRowRefused(IMPORT_OUT_OF_STEP_REASON);
            if (missing > 0.01 && here.some((p) => p.reference !== "zoho-import")) {
              const amount = fmtPdfMoney(missing);
              open = here.some((p) => p.status === "PENDING")
                ? "a payment is on its way. The status and payments stay as they are. Finish or cancel that payment, then import the row again."
                : here.some((p) => p.status === "DRAFT")
                  ? "a payment here is not confirmed yet. Void it and record it again as paid, then import the row again."
                  : `${amount} of what the file says was paid is not recorded here. Import the payments file next. Only if the payment isn't in it, record ${amount} on the invoice.`;
              if (!newDue || !dueDate) return false;
              await tx.invoice.update({ where: { id: existing.id }, data: { dueDate } });
              return true;
            }
            to = next.status;
            await tx.invoice.update({
              where: { id: existing.id },
              data: { ...next, dueDate },
            });
            // SA-1050 rule 3: a re-import that flips the invoice to WRITTEN_OFF gets its undated event.
            if (status === InvoiceStatus.WRITTEN_OFF)
              await ensureWriteOffEvent({ prisma: this.prisma }, tx, existing.id);
            // F2 (REG-B268-C): an invoice the file flips to PAID/PARTIAL gets the same synthetic payment a new one gets,
            // for what is missing only, so a SECOND re-import doesn't duplicate it.
            if (missing > 0.01)
              await createPaymentRowInTx(
                tx,
                {
                  invoiceId: existing.id,
                  amount: missing,
                  method: "OTHER",
                  reference: "zoho-import",
                  notes: "Imported from Zoho",
                  createdAt: paidAt || issueDate,
                },
                by,
              );
            return true;
          });
          return done(wrote, existing.status, existing.id);
        }
        if (!numberFromSource) {
          // Reserve a fresh number through NumberingService (standalone — no
          // transaction is open here) instead of a local `seq` counter, so it can
          // never collide with (and silently overwrite) a real tenant invoice. A
          // collision here is a genuine error, not an update — it falls through
          // to the catch below and is reported as a row error.
          invoiceNumber = await this.numbering.reserveNext("INVOICE", { year });
        }

        // #2262 / SA-404b: the invoice and its synthetic payment are ONE tx — a partial import can
        // never leave a payment without its invoice (or an invoice without the payment its status
        // implies). The number was reserved above, outside (NumberingService is standalone).
        const customerId = customer.id; // narrowed here; the tx callback below cannot see that
        const newInvoice = await this.prisma.tenantTransaction(async (tx) => {
          const created = await tx.invoice.create({
            data: {
              invoiceNumber,
              customerId,
              status,
              subtotal,
              taxAmount: 0,
              discount,
              shippingFee,
              total,
              issueDate,
              dueDate,
              paidAt,
              notes,
              terms,
              lineGrouping: null, // W-1485: a historical document is never grouped
              items: { create: itemsData },
            },
          });
          // For PAID/PARTIAL invoices, create a synthetic payment record so
          // balance-due calculations are correct without a separate payments import
          if (paidAmount > 0.01)
            await createPaymentRowInTx(
              tx,
              {
                invoiceId: created.id,
                amount: paidAmount,
                method: "OTHER",
                reference: "zoho-import",
                notes: "Imported from Zoho",
                createdAt: paidAt || issueDate,
              },
              by,
            );
          // SA-1050 rule 3: an imported WRITTEN_OFF invoice has no writtenOffAt (F-8), so its one event is undated
          // (`at` null: it sits in no window, exactly like today). Same tx as the invoice.
          if (status === InvoiceStatus.WRITTEN_OFF)
            await ensureWriteOffEvent({ prisma: this.prisma }, tx, created.id);
          return created;
        });

        // Durable identity for a source-numberless row (B268/D4) — recorded right after the
        // invoice + payment tx commits (no write follows it), so a re-upload of the same file
        // finds THIS invoice instead of minting a second one.
        // `refToRecord` is the plain ID, or the longer key of a row that reused an ID (REG-B268-F, see `refOf`).
        if (!numberFromSource && importRef) {
          await this.externalRefs.record(
            ImportEntityType.INVOICE,
            newInvoice.id,
            IMPORT_INVOICE_REF_SOURCE,
            refToRecord,
          );
        }

        // F-05 (#2093): collected, not checked here — see the batched check after the loop.
        const importedProductIds = itemsData
          .map((it: any) => it.productId)
          .filter((id: any): id is string => !!id);
        if (importedProductIds.length > 0) {
          flagCandidates.push({
            customerId,
            invoiceId: newInvoice.id,
            invoiceNumber: newInvoice.invoiceNumber,
            productIds: importedProductIds,
          });
        }

        imported++;
      } catch (e: any) {
        // #2468: a deliberate refusal is reported by its reason, not the generic "import failed".
        if (e instanceof ImportRowRefused)
          run.notWritten(`${invoiceNumber || rowLabel}: ${e.message}`, prior?.id);
        else this.pushRowError(errors, invoiceNumber || rowLabel, e);
        skipped++;
      }
    });
    skipped += unrun;
    // Never throws — opens a grace window only if the auto-created customers took
    // the tenant over cap, so the next deliberate create is gated as it should be.
    if (autoCreatedCustomers) await this.customersService.maybeStartCustomerGrace();

    // F-05 (#2093): IMPORT IS EXEMPT — every row above already imported unchanged. ONE
    // checkLinesSellable call per customer (never per row), then ONE audit row for the
    // whole run — written here, outside every per-invoice transaction above, and never
    // throwing or retroactively touching a row that already committed.
    const tenantId = this.prisma.getTenantId() ?? "";
    // Row 510 (ruling #2093): historical import is exempt; a breached catalog line is MARKED (fixed reason, the
    // importing user, the rules matched) with an audit row per line, never refused. See import-restriction-marker.ts.
    const restrictedLines = await markImportedRestrictedLines(
      {
        restrictions: this.sellingRestrictions,
        prisma: this.prisma,
        warn: (m) => this.logger.warn(m),
      },
      { tenantId, userId, impersonatedBy, candidates: flagCandidates },
    );
    if (restrictedLines.length > 0) {
      await writeRestrictedLinesAudit(
        { prisma: this.prisma, warn: (m) => this.logger.warn(m) },
        {
          tenantId,
          action: "invoice.import.restricted_lines",
          entityType: "invoices",
          entityId: "import",
          meta: {
            invoiceNumbers: [...new Set(restrictedLines.map((r) => r.invoiceNumber))],
            productIds: [...new Set(restrictedLines.map((r) => r.productId))],
          },
        },
      );
    }

    return { imported, updated, skipped, errors, restrictedLines, ...run.result };
  }

  async importPayments(
    buffer: Buffer,
    userId: string,
    by: PaymentRecorder, // W-1503 K2a: `recorderOf(user, "IMPORT")`
    answers?: string,
  ): Promise<
    { imported: number; skipped: number; duplicates: number; errors: string[] } & ImportAsked
  > {
    const rows = this.parseCsv(buffer);
    const zone = await tenantTimeZone(this.prisma); // SA-964 §3: resolved once per run; OVERDUE is judged in it
    let imported = 0,
      skipped = 0,
      duplicates = 0;
    const errors: string[] = [];

    const run = new ImportRun(buffer, errors, this.prisma.getTenantId() ?? "", answers);
    const customers = new ImportCustomers(this.prisma, run);
    // W-3478: the good rows, by invoice: the payments of one invoice are planned together
    const files = new Map<string, { invoice: InvoiceRow; rows: PaymentRow[] }>();
    const readRow = async (i: number, row: any): Promise<void> => {
      const keys = [`payer:${i + 1}`, `payment:${i + 1}`];
      const settled = run.leavesOut(...keys);
      const invoiceNumber = row["Invoice Number"];
      const rowName = `Row ${i + 1}`;
      const skip = (text: string) => {
        if (settled) return;
        skipped++;
        run.notWritten(text);
      };
      if (!invoiceNumber)
        return skip(
          `${rowName} has no invoice number. Nothing was written. Add the number, then import the row again.`,
        );

      const invoice = await this.prisma.forTenant().invoice.findFirst({ where: { invoiceNumber } });
      if (!invoice)
        return skip(
          `${rowName}: there is no invoice ${invoiceNumber} here. Nothing was written. Import the invoice first, then this row again.`,
        );

      const amount = parseImportMoney(row["Amount Applied to Invoice"] || row["Amount"] || "0");
      if (amount <= 0)
        return skip(
          `${rowName}: a payment of ${fmtPdfMoney(amount)} on ${invoiceNumber} can't be imported. Nothing was written. Fix the amount, then import the row again.`,
        );

      const createdAt = row["Date"] ? new Date(row["Date"]) : new Date();
      const bad = unreadableCell(row, "payment", amount, createdAt);
      if (bad) return skip(`${rowName} (payment for ${invoiceNumber}): ${bad}`);
      const ref = row["Reference Number"] || null;
      const payer = (row["Customer Name"] || "").trim();
      const named = payer ? (await customers.find(payer)).sure : undefined;
      const file = files.get(invoice.id) ?? { invoice, rows: [] };
      files.set(invoice.id, file);
      file.rows.push({
        row: i + 1,
        text: `${rowName}: ${fmtPdfMoney(amount)} of ${dayText(createdAt)}${ref ? ` (${ref})` : ""} on ${invoiceNumber}`,
        names: named?.businessName,
        amount,
        method: this.mapPaymentMethod(row["Mode"]),
        createdAt,
        ref,
        id: (row["InvoicePayment ID"] || "").trim(), // Zoho's InvoicePayment ID
        other: !!named && !named.deletedAt && named.id !== invoice.customerId,
        settled,
        payer: run.chosen(keys[0]),
        payment: run.chosen(keys[1]),
      });
    };
    for (const [i, row] of rows.entries()) await readRow(i, row);

    const importRow = async (
      invoice: InvoiceRow,
      r: PaymentRow,
      plan: RowPlan<Paid>,
      group: PaymentRow[],
    ): Promise<void> => {
      if (r.settled) return;
      const { invoiceNumber } = invoice;
      const { amount, createdAt, ref: reference, id: zohoPaymentId } = r;
      const method = r.method as any;
      try {
        if (plan.is === "twice") {
          skipped++;
          return run.note(
            `${r.text} has the same payment ID as row ${group[plan.row].row}. Nothing was written.`,
            invoice.id,
          );
        }
        if (plan.is === "same") {
          // a row with the source's own payment ID counts as skipped, as it always did
          if (r.id && plan.here?.reference === r.id) skipped++;
          else duplicates++;
          return run.note(
            plan.here
              ? `${r.text} is already here: ${paymentText(plan.here, zone)}. Nothing was written.`
              : `${r.text} was not written: you chose "The same payment", and no other payment here matches it. If it is a payment of its own, import the file again.`,
            invoice.id,
          );
        }

        const payer = !r.other
          ? "invoice"
          : run.ask(
              `payer:${r.row}`,
              `${r.text} names ${r.names}, but the invoice belongs to ${customers.nameOf(invoice.customerId)}. Nothing was written yet.`,
              { invoice: "Record it on this invoice", skip: "Leave out" },
            );
        if (payer === "skip") run.note(`${r.text} was left out.`, invoice.id);
        else if (plan.is === "ask")
          run.ask(
            `payment:${r.row}`,
            `${r.text} looks like a payment that is already here: ${plan.here.map((p) => paymentText(p, zone)).join(" or ")}. Is it the same one? Nothing was written yet.`,
            { same: "The same payment", [`another:${plan.known}`]: "Another payment" },
          );
        if (payer !== "invoice" || plan.is === "ask") return void skipped++;

        // Also remove any synthetic "zoho-import" placeholder payment for this invoice
        // now that we have the real payment record
        // #2262 / SA-404b: the payment and its invoice's status are ONE tx that locks and UPDATES
        // the Invoice row (touched even when the status stays), so a concurrent void serializes
        // against it and a failure leaves neither half.
        await this.prisma.tenantTransaction(async (tx) => {
          await tx.$executeRaw`SELECT id FROM "Invoice" WHERE id = ${invoice.id} FOR UPDATE`;
          // SA-424 N1: refuse a VOID / WRITTEN_OFF invoice on the LOCKED row, before any write —
          // no payment, and the zoho-import placeholder is kept.
          const current = await tx.invoice.findFirst({
            where: { id: invoice.id },
            select: { status: true, orderId: true, tenantId: true },
          });
          const refused = current ? importPaymentRefusal(current.status) : null;
          if (refused) throw new ImportRowRefused(refused);
          // SA-1130: no payment lands on an order whose price change is still to review (row skipped, placeholder kept).
          if (
            current?.orderId &&
            (await hasOpenReviewBlock(tx, current.orderId, current.tenantId ?? undefined))
          )
            throw new ImportRowRefused(IMPORT_REVIEW_REQUIRED_REASON);
          const replaced = await tx.invoicePayment.findMany({
            where: { invoiceId: invoice.id, reference: "zoho-import" },
          });
          // W-1503 K3: the placeholder leaves a `payment.released` row, named for the importing user
          for (const p of replaced)
            await releasePaymentRowInTx(
              tx,
              current?.tenantId ?? this.prisma.getTenantId(),
              recorderActor(by),
              p,
            );
          await createPaymentRowInTx(
            tx,
            {
              invoiceId: invoice.id,
              amount,
              method,
              reference: zohoPaymentId || reference || null,
              notes: reference && reference !== zohoPaymentId ? reference : null,
              createdAt,
            },
            by,
          );
          const locked = await tx.invoice.findFirst({
            where: { id: invoice.id },
            include: { payments: true },
          });
          const change = locked
            ? importPaymentStatus(locked, locked.payments ?? [], new Date(), zone)
            : null;
          await tx.invoice.update({
            where: { id: invoice.id },
            data: change ?? { status: locked?.status ?? invoice.status },
          });
        });
        imported++;
      } catch (e: any) {
        if (e instanceof ImportRowRefused)
          errors.push(`Payment for ${invoiceNumber}: ${e.message}`);
        else this.pushRowError(errors, `Payment for ${invoiceNumber}`, e);
        skipped++;
      }
    };
    for (const { invoice, rows: group } of files.values()) {
      const open = group.filter((r) => !r.settled).map((r) => r.row);
      if (!open.length) continue;
      const ran = await run.row(`Row${open[1] ? "s" : ""} ${open.join(", ")}`, async () => {
        // read inside the lock: another upload may have written a payment a moment ago
        const here = (
          await this.prisma.forTenant().invoicePayment.findMany({
            where: { invoiceId: invoice.id },
            orderBy: [{ createdAt: "asc" }, { reference: "asc" }, { id: "asc" }], // W-3768
          })
        ).filter(
          // an import's stand-in is replaced by the real payment, and a void one repeats nothing
          (p) =>
            p.reference !== "zoho-import" &&
            (DEDUPE_STATUSES as readonly string[]).includes(p.status),
        );
        const plan = planPayments(confirmedBalance(invoice.total, here), here, group, zone);
        for (const [k, r] of group.entries()) await importRow(invoice, r, plan[k], group);
      });
      if (!ran) skipped += open.length;
    }

    // Sweep every invoice's status from its payments (wrapped in a single transaction) with the
    // same rule the per-row tx applied — see import-payment-status.ts for the rule and its reasons.
    const allInvoices = await this.prisma
      .forTenant()
      .invoice.findMany({ include: { payments: true } });
    const now = new Date();
    const statusUpdates: Array<{
      id: string;
      from: InvoiceStatus;
      status: InvoiceStatus;
      paidAt: Date | null;
    }> = [];
    for (const inv of allInvoices) {
      const change = importPaymentStatus(inv, inv.payments, now, zone); // #2262: the one shared rule
      if (change) statusUpdates.push({ id: inv.id, from: inv.status, ...change });
    }
    if (statusUpdates.length > 0) {
      // SA-424 N2: compare-and-set on the status this sweep READ — an invoice voided (or paid)
      // since the read is left alone (count 0 ⇒ skipped), never written over by a stale verdict.
      await this.prisma.$transaction(
        statusUpdates.map((u) =>
          this.prisma.forTenant().invoice.updateMany({
            where: { id: u.id, status: u.from },
            data: { status: u.status, paidAt: u.paidAt },
          }),
        ),
      );
    }

    return { imported, skipped, duplicates, errors, ...run.result };
  }

  async importExpenses(
    buffer: Buffer,
    userId: string,
  ): Promise<{
    imported: number;
    skipped: number;
    errors: string[];
    suppliersCreated: number;
    suppliersUpdated: number;
    importBatchId: string;
  }> {
    const rows = this.parseCsv(buffer);
    let imported = 0,
      skipped = 0,
      suppliersCreated = 0,
      suppliersUpdated = 0;
    const errors: string[] = [];

    // Generate a unique batch ID for this import run so it can be rolled back later
    const importBatchId = crypto.randomUUID();

    // ── Step 1: Ensure expense categories exist ──────────────────────────────
    const catMap: Record<string, string> = {};
    // Also record which category IDs are INVENTORY_PURCHASE for vendor bill creation later
    const inventoryCatIds = new Set<string>();

    const catNames = [
      ...new Set(rows.map((r: any) => r["Expense Category"]).filter(Boolean)),
    ] as string[];
    for (const catName of catNames) {
      const nameLower = catName.toLowerCase();
      const isInventoryPurchase = INVENTORY_PURCHASE_KEYWORDS.some((kw) => nameLower.includes(kw));

      if (isInventoryPurchase) {
        // Always map to the canonical INVENTORY_PURCHASE system category
        let cat = await this.prisma
          .forTenant()
          .expenseCategory.findFirst({ where: { code: "INVENTORY_PURCHASE" } });
        if (!cat) {
          cat = await this.prisma.forTenant().expenseCategory.create({
            data: { name: "Inventory Purchase", code: "INVENTORY_PURCHASE", isCustom: false },
          });
        }
        catMap[catName] = cat.id;
        inventoryCatIds.add(cat.id);
        continue;
      }

      const code = catName
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, "_")
        .slice(0, 20);
      let cat = await this.prisma
        .forTenant()
        .expenseCategory.findFirst({ where: { name: catName } });
      if (!cat) {
        try {
          cat = await this.prisma.forTenant().expenseCategory.create({
            data: { name: catName, code, isCustom: true },
          });
        } catch {
          try {
            cat = await this.prisma.forTenant().expenseCategory.create({
              data: { name: catName, code: code + "_Z", isCustom: true },
            });
          } catch (_e) {
            /* ignore */
          }
        }
      }
      if (cat) catMap[catName] = cat.id;
    }

    // ── Step 2: Auto-upsert suppliers from vendor column ─────────────────────
    // Zoho Expense uses "Merchant Name"; Zoho Books uses "Customer Name" or
    // "Vendor Name". getVendorName() checks all variants in priority order.
    const vendorMap: Record<string, string> = {}; // vendorName (lowercase) → supplierId

    // Group rows by vendor name to extract detail columns
    const vendorRowsMap: Record<string, any> = {};
    for (const row of rows) {
      const n = this.getVendorName(row);
      if (n && !vendorRowsMap[n.toLowerCase()]) {
        vendorRowsMap[n.toLowerCase()] = row; // keep first row per vendor
      }
    }

    const vendorNames = Object.keys(vendorRowsMap).map((k) => this.getVendorName(vendorRowsMap[k]));

    for (const name of vendorNames) {
      try {
        const sampleRow = vendorRowsMap[name.toLowerCase()];
        // Build full supplier profile: CSV columns + customer contact match
        const supplierData = await this.buildSupplierData(name, sampleRow);

        const existing = await this.prisma.forTenant().supplier.findFirst({
          where: { name: { equals: name, mode: "insensitive" } },
        });
        if (existing) {
          // Update — remove the 'name' key (not needed in update) and apply the rest
          const { name: _n, ...updateData } = supplierData;
          if (Object.keys(updateData).length > 0) {
            await this.prisma
              .forTenant()
              .supplier.update({ where: { id: existing.id }, data: updateData });
          }
          vendorMap[name.toLowerCase()] = existing.id;
          suppliersUpdated++;
        } else {
          const created = await this.prisma
            .forTenant()
            .supplier.create({ data: supplierData as any });
          vendorMap[name.toLowerCase()] = created.id;
          suppliersCreated++;
        }
      } catch (e: any) {
        this.pushRowError(errors, `Supplier "${name}"`, e);
      }
    }

    // ── Step 3: Ensure "Other" fallback category exists ─────────────────────
    // Used for rows that have no Expense Category or whose category could not
    // be created (e.g. due to a code-uniqueness clash).
    let otherCategoryId: string | null = null;
    {
      let otherCat = await this.prisma
        .forTenant()
        .expenseCategory.findFirst({ where: { code: "OTHER" } });
      if (!otherCat) {
        otherCat = await this.prisma.forTenant().expenseCategory.create({
          data: { name: "Other", code: "OTHER", isCustom: false },
        });
      }
      otherCategoryId = otherCat.id;
    }
    const today = startOfCalendarDay(new Date(), await tenantTimeZone(this.prisma)); // W-3037
    // ── Step 4: Import expense rows ──────────────────────────────────────────
    // W-2015: plan the whole file before writing, so row order cannot change which rows are kept.
    const planned: PlannedExpense[] = [];
    for (const [rowIdx, row] of rows.entries()) {
      const catName = row["Expense Category"];
      // Resolve category — fall back to "Other" instead of silently dropping the row
      const categoryId = (catName && catMap[catName]) || otherCategoryId;
      if (!categoryId) {
        skipped++;
        continue;
      }

      const amount = parseImportMoney(row["Total"] || row["Expense Amount"] || "0");
      if (amount <= 0) {
        skipped++;
        continue;
      }

      const date = row["Expense Date"] ? new Date(row["Expense Date"]) : today;
      const bad = unreadableCell(row, "expense", amount, date);
      if (bad) {
        errors.push(`Row ${rowIdx + 1}: ${bad}`);
        skipped++;
        continue;
      }

      const referenceNumber = (row["Reference#"] || row["Reference Number"] || "").trim() || null;
      const description = row["Expense Description"] || referenceNumber || null;
      const notes = row["Notes"] || null;

      // Resolve supplier from the vendor name column (Merchant Name / Vendor Name / Customer Name …)
      const vendorName = this.getVendorName(row);
      const supplierId = vendorName ? (vendorMap[vendorName.toLowerCase()] ?? null) : null;

      const dayStart = new Date(date);
      dayStart.setUTCHours(0, 0, 0, 0);
      planned.push({
        rowNumber: rowIdx + 1,
        key: `${dayStart.getTime()}|${amount}|${categoryId}|${supplierId}`,
        categoryId,
        amount,
        date,
        dayStart,
        referenceNumber,
        description,
        notes,
        supplierId,
      });
    }
    // One history lookup per day + amount + category + supplier (Decimal: a JS number misses 8.46).
    const groups = new Map<string, number[]>();
    planned.forEach((p, i) => groups.set(p.key, [...(groups.get(p.key) ?? []), i]));
    const duplicateRows = new Set<number>();
    const historyCount = new Map<string, number>();
    for (const [key, idx] of groups) {
      const p = planned[idx[0]];
      const dayEnd = new Date(p.dayStart.getTime());
      dayEnd.setUTCHours(23, 59, 59, 999);
      const history = await this.prisma.forTenant().expense.findMany({
        where: {
          deletedAt: null,
          date: { gte: p.dayStart, lte: dayEnd },
          amount: new Prisma.Decimal(p.amount),
          categoryId: p.categoryId,
          supplierId: p.supplierId,
        },
        select: { referenceNumber: true },
      });
      const dup = pairExpenseDuplicates(
        idx.map((i) => planned[i].referenceNumber ?? ""),
        history.map((h) => h.referenceNumber ?? ""),
      );
      idx.forEach((i, n) => dup[n] && duplicateRows.add(i));
      historyCount.set(key, history.length);
    }

    const keptInGroup = new Map<string, number>();
    for (const [i, p] of planned.entries()) {
      if (duplicateRows.has(i)) {
        skipped++;
        continue;
      }
      const { categoryId, amount, date, referenceNumber, supplierId } = p;
      // A kept row with a lookalike (history or this run) is a separate bill too.
      const separate = (historyCount.get(p.key) ?? 0) + (keptInGroup.get(p.key) ?? 0) > 0;

      try {
        const expense = await this.prisma.forTenant().expense.create({
          data: {
            categoryId,
            importBatchId,
            amount,
            date,
            description: p.description,
            paymentMethod: "CASH",
            notes: p.notes,
            referenceNumber,
            performedById: userId,
            ...(supplierId ? { supplierId } : {}),
          },
        });
        keptInGroup.set(p.key, (keptInGroup.get(p.key) ?? 0) + 1);
        if (inventoryCatIds.has(categoryId)) {
          try {
            const dto = {
              requireSupplier: false,
              supplierId: supplierId ?? undefined,
              totalOwed: amount,
              billDate: (date === today ? undatedDay(date) : date).toISOString(), // W-3087
              notes: p.description ?? undefined,
              items: [], // the bill puts it in the Inventory Purchases tab
              ...(separate ? { allowDuplicate: true } : {}),
            };
            const bill = await this.vendorBillsService.create(dto, undefined, undefined, [
              date === today ? new Date() : date, // looked for around now, as before: no one to ask here
            ]);
            await this.prisma.forTenant().expense.update({
              where: { id: expense.id },
              data: { vendorBillId: bill.id },
            });
          } catch (billErr: any) {
            // The expense stays and counts; staff must see that its bill is missing.
            this.pushRowError(errors, `Row ${p.rowNumber} (vendor bill)`, billErr);
          }
        }

        imported++;
      } catch (e: any) {
        this.pushRowError(errors, `Row ${p.rowNumber}`, e);
        skipped++;
      }
    }
    return { imported, skipped, errors, suppliersCreated, suppliersUpdated, importBatchId };
  }

  // ── Import batch rollback ──────────────────────────────────────────────────

  /**
   * Soft-deletes all expenses that belong to a given import batch.
   * Safe to call multiple times — already-deleted records are ignored.
   */
  async rollbackExpenseBatch(batchId: string): Promise<{ rolledBack: number }> {
    const result = await this.prisma.forTenant().expense.updateMany({
      where: { importBatchId: batchId, deletedAt: null },
      data: { deletedAt: new Date() },
    });
    return { rolledBack: result.count };
  }

  /**
   * Lists the 20 most recent expense import batches for the current tenant,
   * ordered newest first. Only counts expenses that have not been rolled back.
   */
  async listExpenseBatches() {
    const rows = await this.prisma.forTenant().expense.groupBy({
      by: ["importBatchId"],
      where: { importBatchId: { not: null }, deletedAt: null },
      _count: { id: true },
      _sum: { amount: true },
      _min: { date: true, createdAt: true },
      _max: { date: true },
      orderBy: { _min: { createdAt: "desc" } },
      take: 20,
    });
    return rows.map((r) => ({
      batchId: r.importBatchId,
      expenseCount: r._count.id,
      totalAmount: Number(r._sum.amount ?? 0),
      earliestExpenseDate: r._min.date,
      latestExpenseDate: r._max.date,
      importedAt: r._min.createdAt,
    }));
  }

  // ── Inventory purchase repair ─────────────────────────────────────────────

  /**
   * Retroactively create vendor bills for any INVENTORY_PURCHASE expenses that
   * were imported before this logic existed (i.e. vendorBillId is null).
   * Safe to call multiple times — already-converted expenses are skipped.
   */
  async repairInventoryPurchaseExpenses(): Promise<{ converted: number; skipped: number }> {
    const invCat = await this.prisma
      .forTenant()
      .expenseCategory.findFirst({ where: { code: "INVENTORY_PURCHASE" } });
    if (!invCat) return { converted: 0, skipped: 0 };

    const unconverted = await this.prisma.forTenant().expense.findMany({
      where: { categoryId: invCat.id, vendorBillId: null, deletedAt: null },
    });

    let converted = 0;
    let skipped = 0;
    for (const expense of unconverted) {
      try {
        const bill = await this.vendorBillsService.create({
          requireSupplier: false,
          supplierId: (expense as any).supplierId ?? undefined,
          totalOwed: Number(expense.amount),
          billDate: expense.date?.toISOString(),
          notes: expense.description ?? undefined,
          items: [],
        });
        await this.prisma.forTenant().expense.update({
          where: { id: expense.id },
          data: { vendorBillId: bill.id },
        });
        converted++;
      } catch (e: any) {
        this.logger.warn(`repairInventoryPurchaseExpenses: skipped ${expense.id}: ${e.message}`);
        skipped++;
      }
    }
    return { converted, skipped };
  }

  /**
   * Identify customers that have no orders and whose name matches a supplier
   * record — these are vendor/expense contacts that were accidentally imported
   * as customers. Mark them supplierOnly=true to hide from the Customers list.
   * Safe to call multiple times; already-marked records are skipped.
   */
  async markSupplierOnlyCustomers(): Promise<{ marked: number; alreadyMarked: number }> {
    // Find all suppliers for name-matching
    const suppliers = await this.prisma.forTenant().supplier.findMany({
      select: { id: true, name: true },
    });
    const supplierNames = new Set(suppliers.map((s) => s.name.toLowerCase().trim()));

    // Candidates: customers with no orders AND whose businessName matches a supplier
    const candidates = await this.prisma.forTenant().customer.findMany({
      where: { supplierOnly: false },
      select: {
        id: true,
        businessName: true,
        _count: { select: { orders: true } },
      },
    });

    const toMark = candidates.filter((c) => {
      if ((c._count as any).orders > 0) return false; // has orders → real customer
      const name = (c.businessName ?? "").toLowerCase().trim();
      return supplierNames.has(name);
    });

    if (toMark.length === 0) return { marked: 0, alreadyMarked: 0 };

    const ids = toMark.map((c) => c.id);
    await this.prisma.forTenant().customer.updateMany({
      where: { id: { in: ids } },
      data: { supplierOnly: true, customerNumber: null }, // W-3827: a contact in no list holds no number
    });

    return { marked: toMark.length, alreadyMarked: 0 };
  }

  /**
   * B858/B859 FIX4 — plan-then-apply product import (cause-ruling.md §2.B, SA-284).
   *
   * Every write goes through `ProductsService.create`/`update` (SA-284 a — no raw
   * `prisma.product.create`), so the addon/plan-flag guards, sku/barcode/unitSku collision
   * checks, and `emitProductChanged` always run. A gated column (MSRP / Tobacco / Reorder) the tenant
   * lacks is dropped and named in `skippedColumns` before any write, identically in `dryRun` and real
   * (SA-1193, superseding SA-284 b's whole-file refusal for denials; an entitlement outage still refuses).
   * A bad cell skips only that ROW with a reason; blank never clears an existing value.
   */
  @onePriceLine
  async importProducts(
    buffer: Buffer,
    userId: string,
    opts?: ProductImportOptions,
  ): Promise<{
    imported: number;
    created: number;
    updated: number;
    unchanged: number;
    skipped: number;
    errors: string[];
    rows: ImportRowPlan[];
    skippedRows: { row: number; label: string; reason: string }[];
    warnings: string[];
    notes: ImportNote[];
    unknownColumns: string[];
    /** SA-1193: every header not imported because the tenant lacks what it needs (preview, apply and queued alike). */
    skippedColumns: ImportSkippedColumn[];
    dryRun: boolean;
    /** SA-823: the family header block, present only when the file has a Family column. */
    families?: ImportFamilySummary;
    /** W-3743: the new products that joined a family by their names, and those a person decides on. */
    familyJoin?: FamilyJoinDto;
    /** SA-823 section 5: set INSTEAD of a result when the apply was queued; poll GET /import/products/jobs/:id. */
    queued?: { jobId: string; rows: number };
    /** W-3297: the products whose Cost looks like the cost of a whole box. */
    costRows?: ImportCostRow[];
  }> {
    const dryRun = !!opts?.dryRun;
    const boxCosts = new BoxCostRows(opts?.costRows);
    const impersonatedBy = opts?.impersonatedBy ?? null;
    const rawRows = this.parseCsv(buffer);
    const headers = rawRows.length > 0 ? Object.keys(rawRows[0]) : [];
    // ── SA-1193 K1: file-level entitlement gates — BEFORE any write-capable query, identical in dryRun and real. Every
    // gate whose column is present is asked (no short-circuit); a denied column is dropped and named, an outage refuses.
    const {
      resolved,
      skippedColumns: skips,
      verdicts,
    } = await skipDeniedGatedColumns(
      headers,
      resolveColumns(headers, PRODUCT_COLUMNS),
      PRODUCT_COLUMNS,
      {
        msrp: () => this.productsService.assertMsrpAllowed(),
        tobacco: () => this.productsService.assertCanFlagTobacco(true),
        forecasting: () => this.productsService.assertReorderAllowed(),
      },
      isEntitlementDenial,
    );
    // SA-1193 A1-2: the billing page's names, looked up at most once per import and only when a name is needed.
    let labelsOnce: Promise<ImportRequirementLabels> | undefined;
    const labels = () => {
      if (!this.requirementLabels)
        throw new Error("ImportRequirementLabelService is not available");
      return (labelsOnce ??= this.requirementLabels.labels());
    };
    const skippedColumns: ImportSkippedColumn[] =
      skips.length === 0
        ? []
        : await labels().then((l) => skips.map((s) => ({ ...s, label: l[s.requires] })));
    // SA-1193 A1-1: the file's ONE Tobacco entitlement verdict. K1's answer when the file has the column; otherwise
    // asked once, and only if a plain row meets a tobacco family. A denial picks the add-on reason; an outage refuses.
    let tobaccoOnce: Promise<boolean> | undefined =
      verdicts.tobacco === undefined ? undefined : Promise.resolve(verdicts.tobacco);
    const tobaccoAllowed = () =>
      (tobaccoOnce ??= (async () => {
        try {
          await this.productsService.assertCanFlagTobacco(true);
          return true;
        } catch (e) {
          if (!isEntitlementDenial(e)) throw e;
          return false;
        }
      })());
    const plainIntoTobaccoReason = async () =>
      (await tobaccoAllowed())
        ? IMPORT_FAMILY_TOBACCO_HINT
        : importFamilyTobaccoAddonReason((await labels()).TOBACCO_DEALER);

    // SA-823: a Family column is refused for the WHOLE file (too many rows, or family pricing on) before any lookup.
    const hasFamilyColumn = !!resolved.byField.family;
    if (hasFamilyColumn) {
      if (!this.familyImport) throw new Error("ProductFamilyImportService is not available");
    }

    let created = 0,
      updated = 0,
      unchanged = 0,
      skipped = 0;
    const errors: string[] = [];
    const rowPlans: ImportRowPlan[] = [];
    const skippedRows: { row: number; label: string; reason: string }[] = [];
    // B1567 PR-3 (Q5-O2): the export's read-only columns are named once, never as unknown.
    const { unknownColumns, readOnlyNote } = splitReadOnlyColumns(resolved.unknownColumns);
    const sink = IN.newNoteSink();
    if (readOnlyNote) IN.addNote(sink, readOnlyNote);
    const priceAnchored = isPackAnchoredPrice(resolved.byField.pricePerUnit);
    let packCostAbovePiece = 0;

    // Parse every row up front so an in-file name-ambiguity pre-scan can run before matching.
    const parsedRows = rawRows.map((raw) => parseRow(raw, resolved, PRODUCT_COLUMNS));
    // SA-823: the id / Family / Variant name cells steer matching and grouping; they are never product fields to diff.
    const famCells = parsedRows.map((p) => {
      const cells = {
        id: p.values.id as string | undefined,
        family: p.values.family as string | undefined,
        variantName: p.values.variantName as string | undefined,
      };
      delete p.values.id;
      delete p.values.family;
      delete p.values.variantName;
      return cells;
    });
    const familyRowNumbers = new Set<number>();
    let famRegroups = 0;
    let famPlan: FamilyPlan | null = null;
    // SA-823 section 5: a big regrouping apply (~95 ms a row measured) runs as a background job. The HTTP apply decides
    // from a CHEAP count of rows with a Family or Variant Name cell and queues at once: the job re-plans from the stored
    // file and enforces every gate (row cap, family pricing). The preview is always synchronous.
    const famCellCount = famCells.filter((c) => c.family || c.variantName).length;
    if (
      !dryRun &&
      opts?.allowBackground &&
      hasFamilyColumn &&
      famCellCount > IMPORT_FAMILY_SYNC_MAX_ROWS &&
      this.productImportJobs
    ) {
      const { jobId } = await this.productImportJobs.enqueue({
        userId,
        impersonatedBy,
        fileName: opts.fileName,
        costRows: opts.costRows,
        buffer,
      });
      return {
        imported: 0,
        created: 0,
        updated: 0,
        unchanged: 0,
        skipped: 0,
        errors: [],
        rows: [],
        skippedRows: [],
        warnings: [],
        notes: [],
        unknownColumns,
        skippedColumns,
        dryRun: false,
        queued: { jobId, rows: famCellCount },
      };
    }
    if (hasFamilyColumn) {
      const familyImport = this.familyImport!;
      const inputs: FamilyRowInput[] = [];
      parsedRows.forEach((p, i) => {
        if (p.badCells.length > 0 || !famCells[i].family) return;
        inputs.push({
          index: i,
          rowNumber: i + 1,
          family: famCells[i].family as string,
          variantCell: famCells[i].variantName,
          nameCell: (p.values.name as string | undefined)?.trim() || undefined,
          id: famCells[i].id,
          sku: (p.values.sku as string | undefined)?.trim() || undefined,
          barcode: (p.values.barcode as string | undefined)?.trim() || undefined,
          values: p.values,
        });
      });
      // An old export round trip: a Family cell equal to the product's CURRENT family is a no-op. The row loses the cell
      // and updates exactly as it always did (no key needed, never a skip).
      const noops = await familyImport.currentFamilyNoops(inputs);
      for (const [i, itemName] of noops) {
        // a no-op row loses the Family cell and updates as before; its Item Name is spelled as the stored name is, so
        // the diff against it is still empty
        if (itemName !== undefined) parsedRows[i].values.name = itemName;
        famCells[i].family = undefined;
      }
      const real = inputs.filter((r) => !noops.has(r.index));
      for (const r of real) familyRowNumbers.add(r.rowNumber);
      if (real.length > 0) {
        // The cap and the pricing 409 apply only to a file that really regroups or creates (SA-823 section 4/5).
        familyImport.assertRowCap(rawRows.length);
        famPlan = await familyImport.planRows(real, { plainIntoTobaccoReason });
        const changesFamily = (d: FamilyDecision) => d.skip === undefined && d.regroups;
        famRegroups = [...famPlan.decisions.values()].filter(changesFamily).length;
        if (famRegroups > 0) {
          await familyImport.assertPricingOff();
        }
      }
    }
    const nameCounts = new Map<string, number>();
    for (const [idx, p] of parsedRows.entries()) {
      if (p.badCells.length > 0) continue;
      const sku = (p.values.sku as string | undefined)?.trim();
      const barcode = (p.values.barcode as string | undefined)?.trim();
      // a Family row's label is scoped to its family, so a keyless one is never name-ambiguous
      if (sku || barcode || famCells[idx].id || famCells[idx].family) continue;
      const name = (p.values.name as string | undefined)?.trim();
      if (!name) continue;
      const key = normalizeNameKey(name);
      nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
    }

    // In-file claims (I1), so dryRun — which writes nothing — plans exactly what a real run does:
    //   claimedKeys:       every SKU/barcode a row carries (a later row repeating one = duplicate)
    //   claimedNames:      the name each create/update row leaves the product with; consulted
    //                      BEFORE the DB name lookup, which in a real run would already see the
    //                      product an earlier row created or renamed
    //   claimedProductIds: the existing product a row matched (a second row reaching it by another
    //                      key is a duplicate, never a second independent update)
    // Name collisions between rows without SKU/barcode are "ambiguous", not "duplicate" (SA-284).
    const claimedKeys = new Map<string, number>();
    const claimedNames = new Map<string, { row: number; sku: string | null }>();
    const claimedProductIds = new Map<string, number>();
    const catalog = productsImportCatalog(this.prisma);
    const familyTiers = new Map<string, Record<string, unknown> | null>(); // B1580: a family's tiers, read once
    // new families this file creates, by lower-cased name: the name is claimed once, for the family's own rows
    const claimedFamilies = new Set<string>();
    let anyWrite = false;

    // SA-823: the end of a run, shared by the normal path and the crash path: an empty family this run created is
    // deactivated in the same run and reported, then ONE import.products.applied summary row is written.
    const finishRun = async (ok: boolean): Promise<ImportFamilySummary | undefined> => {
      let summary: ImportFamilySummary | undefined;
      if (famPlan && this.familyImport) {
        const cleanup = dryRun
          ? { deactivated: [], cleanupFailed: [] }
          : await this.familyImport.deactivateEmpty(famPlan);
        await this.familyImport.recordLinks(famPlan, userId);
        for (const d of cleanup.deactivated) {
          IN.addNote(sink, IN.familyDeactivatedNote(d.name));
        }
        for (const d of cleanup.cleanupFailed) {
          IN.addNote(sink, IN.familyNotRemovedNote(d.name));
        }
        if (famPlan.created.size > 0) anyWrite = true;
        summary = this.familyImport.summarize(rowPlans, familyRowNumbers, cleanup);
      }
      // SA-823 section 4: ONE import.products.applied summary row per apply (every product import, Family columns or not).
      if (!dryRun && this.familyImport) {
        await this.familyImport.recordApplied({
          actorId: userId,
          impersonatedBy,
          fileName: opts?.fileName,
          counts: { created, updated, unchanged, skipped },
          summary,
          completed: ok,
        });
      }
      return summary;
    };
    let completed = false;
    const aloneIds: string[] = [];
    try {
      for (let i = 0; i < rawRows.length; i++) {
        opts?.onProgress?.(i, rawRows.length, { created, updated, unchanged, skipped });
        const rowNumber = i + 1;
        const parsed = parsedRows[i];
        const name = (parsed.values.name as string | undefined)?.trim();
        const sku = (parsed.values.sku as string | undefined)?.trim();
        const barcode = (parsed.values.barcode as string | undefined)?.trim();
        const label = name || sku || `row ${rowNumber}`;
        const fam = famPlan?.decisions.get(i);
        const famCell = famCells[i];

        const skipRow = (reason: string) => {
          skipped++;
          skippedRows.push({ row: rowNumber, label, reason });
          errors.push(`${label}: ${reason}`);
          rowPlans.push({ row: rowNumber, label, action: "skip", reason });
        };
        // I4/W3: a write (real run) or the service's own read-only identity check (preview) that
        // throws turns this row's already-pushed plan into a skip with the service's reason —
        // identical wording in both modes.
        const failPlan = (plan: ImportRowPlan, e: unknown) => {
          const reason = e instanceof HttpException ? e.message : "import failed";
          if (e instanceof HttpException) errors.push(`${label}: ${reason}`);
          else this.pushRowError(errors, label, e);
          skipped++;
          skippedRows.push({ row: rowNumber, label, reason });
          plan.action = "skip";
          plan.reason = reason;
          delete plan.changes;
        };

        if (parsed.badCells.length > 0) {
          const first = parsed.badCells[0];
          skipRow(`${first.column}: ${first.reason}`);
          continue;
        }

        if (famCell.variantName && !famCell.family) {
          IN.addRowNotes(sink, rowNumber, label, [IN.variantNameIgnoredNote]);
        }

        const rowKeys = [
          ...(sku ? [`sku:${sku.toLowerCase()}`] : []),
          ...(barcode ? [`barcode:${barcode.toLowerCase()}`] : []),
        ];
        const claimedBy = rowKeys.map((k) => claimedKeys.get(k)).find((r) => r !== undefined);
        if (claimedBy !== undefined) {
          skipRow(`duplicate of row ${claimedBy}`);
          continue;
        }

        if (!sku && !barcode && !famCell.id && !famCell.family && name) {
          const norm = normalizeNameKey(name);
          const count = nameCounts.get(norm) ?? 0;
          if (count >= 2) {
            skipRow(`ambiguous name (${count} matches)`);
            continue;
          }
        }

        for (const k of rowKeys) claimedKeys.set(k, rowNumber);

        // B1567 PR-3 (C10): Product ID, then SKU / barcode (case-insensitive), then name, on the one resolver
        // (products-import-match.ts). SA-823: a Family row was matched in the planner (a name never regroups).
        let existing: any = null;
        let keep = { keepName: false, keepSku: false };
        if (fam) {
          if (fam.skip !== undefined) {
            skipRow(fam.skip);
            continue;
          }
          if (fam.target.state === "new") {
            // a new family takes a root name: a product (or another family) of that name earlier in the file already holds it
            const familyKey = normalizeNameKey(fam.target.name);
            const holder = claimedNames.get(familyKey);
            if (holder && !claimedFamilies.has(familyKey)) {
              skipRow(`duplicate of row ${holder.row}`);
              continue;
            }
            if (!holder) claimedNames.set(familyKey, { row: rowNumber, sku: null });
            claimedFamilies.add(familyKey);
          }
          existing = fam.existing;
        } else {
          let found = matchByKeys(await catalog(), { id: famCell.id, sku, barcode });
          if (found.kind === "none" && name) {
            const claimedName = claimedNames.get(normalizeNameKey(name));
            if (claimedName) {
              if (sku && claimedName.sku && claimedName.sku !== sku) {
                skipRow(`SKU ${sku} not found; name matches a product with SKU ${claimedName.sku}`);
              } else {
                skipRow(`duplicate of row ${claimedName.row}`);
              }
              continue;
            }
            found = matchByName(await catalog(), name, sku);
          }
          if (found.kind === "skip") {
            skipRow(found.reason);
            continue;
          }
          if (found.kind === "match") {
            existing = await this.prisma.forTenant().product.findFirst({ where: { id: found.id } });
            keep = found;
          }
        }

        if (existing) {
          if (claimedProductIds.has(existing.id)) {
            skipRow(`duplicate of row ${claimedProductIds.get(existing.id)}`);
            continue;
          }
          claimedProductIds.set(existing.id, rowNumber);
          for (const [kind, value] of [
            ["sku", existing.sku],
            ["barcode", existing.barcode],
          ] as const) {
            const key = value ? `${kind}:${String(value).toLowerCase()}` : null;
            if (key && !claimedKeys.has(key)) claimedKeys.set(key, rowNumber);
          }
          const nameAfter = fam ? fam.names.name : (!keep.keepName && name) || existing.name;
          if (nameAfter) {
            claimedNames.set(normalizeNameKey(nameAfter), {
              row: rowNumber,
              sku: sku || existing.sku || null,
            });
          }
          // ── Update: diff only fields with a DEFINED, DIFFERING parsed value ──────────────────
          const from = { row: rowNumber, stored: existing };
          const box = await applyBoxCost(parsed.values, from, skipRow, boxCosts);
          if (box.refused) continue;
          const changes: Record<string, unknown> = {};
          const rowNotes: ImportNote[] = [];
          let packSkipReason: string | null = null;
          for (const field of Object.keys(parsed.values)) {
            const newVal = parsed.values[field];
            if (newVal === undefined) continue;
            if (field === "unitsPerBox") {
              const existingVal = existing.unitsPerBox;
              if (existingVal === null || existingVal === undefined) {
                changes.unitsPerBox = newVal; // SA-961 R1: what it keeps is said after the loop (S2)
              } else if (Number(existingVal) !== Number(newVal)) {
                // SA-284 (d): a differing pack size skips the WHOLE row, never a partial update.
                packSkipReason = "pack changes are made in the product editor";
                break;
              }
              continue;
            }
            if (field === "msrp") {
              // M1: mirror `normalizeMsrpForWrite` (products.service.ts) BEFORE diffing — a ≤0
              // MSRP is never actually written (it's normalized to null there), so treating it as
              // "different from null" here would call update() every re-import for no real change.
              const normalizedNew = Number(newVal) > 0 ? (newVal as number) : undefined;
              if (normalizedNew === undefined) continue;
              const existingMsrp = existing.msrp;
              const msrpDiffers =
                existingMsrp == null ||
                roundMoney(Number(existingMsrp)) !== roundMoney(Number(normalizedNew));
              if (msrpDiffers) changes.msrp = normalizedNew;
              continue;
            }
            if (field === "category" && existing.trackedSubcategoryId != null) {
              // W2: update() forces a regulated product's category back to its subcategory's
              // name, so never PLAN a change it would override — warn on the cell instead.
              const current = typeof existing.category === "string" ? existing.category.trim() : "";
              if (current !== (newVal as string).trim()) {
                rowNotes.push(IN.categoryFromSubcategoryNote);
              }
              continue;
            }
            const existingVal = (existing as any)[field];
            let differs: boolean;
            if (field === "standardCost") {
              // M2: standardCost is Decimal(10,4) — compare at 4dp, never `roundMoney` (2dp/cents),
              // which would silently drop the 3rd/4th digit and mask a real cost change.
              differs =
                existingVal == null ||
                roundUnitCost(Number(existingVal)) !== roundUnitCost(Number(newVal as number));
            } else if (PRODUCT_MONEY_FIELDS.has(field)) {
              // a null money column (no MSRP/cost yet) differs from any value, 0 included
              differs =
                existingVal == null ||
                roundMoney(Number(existingVal)) !== roundMoney(Number(newVal as number));
            } else if (typeof newVal === "string") {
              differs =
                (typeof existingVal === "string" ? existingVal.trim() : "") !== newVal.trim();
            } else {
              differs = existingVal !== newVal;
            }
            if (differs) changes[field] = newVal;
          }

          if (packSkipReason) {
            skipRow(packSkipReason);
            continue;
          }
          if (
            priceAnchored &&
            "pricePerUnit" in changes &&
            packChangedSinceExport(
              parsed.values.unitsPerBox,
              changes.unitsPerBox ?? existing.unitsPerBox,
            ) // R-1128: pack after this row
          ) {
            delete changes.pricePerUnit; // the price only; the row's other cells still apply
            rowNotes.push(IN.pricePackChangedNote);
          }
          // SA-823: on a Family row the plan decides what the name becomes (W-3743).
          if (fam || keep.keepName) delete changes.name;
          if (keep.keepSku) delete changes.sku;
          const regroup = !!fam && fam.regroups;
          // SA-961 R1, S2, B1580 (informational, nothing written): a pack kept as is, tiers moved or left above the Rate
          const notes = await ladder.updateRowNotes(this.prisma, {
            existing,
            changes,
            values: parsed.values,
            regroup,
            flagged: await this.productsService.unitsPricesFlagged?.(),
            box,
          });
          rowNotes.push(...notes.notes);
          if (notes.costAbove) packCostAbovePiece += 1;

          IN.addRowNotes(sink, rowNumber, label, rowNotes);
          const withWarnings = IN.planNotes(rowNotes);
          const withFamily = fam ? { family: fam.info } : {};

          if (Object.keys(changes).length === 0 && !regroup) {
            unchanged++;
            rowPlans.push({
              row: rowNumber,
              label,
              action: "update",
              changes: {},
              ...withWarnings,
              ...withFamily,
            });
            continue;
          }

          // B964-2: a RENAME to a formula-led name is a skip in BOTH modes, decided before the dry-run split (update() would refuse
          // it in a real run). `changes.name` is already a DIFFERING value, so this is change-only against the stored name.
          if (typeof changes.name === "string" || typeof changes.category === "string") {
            const renameViolation =
              (typeof changes.name === "string"
                ? productNameViolation(
                    { name: changes.name },
                    { name: existing.name as string | null },
                  )
                : null) ??
              // B990: a changed category cell is a DIFFERING value already; refused change-only against the stored text
              (typeof changes.category === "string"
                ? productCategoryViolation(
                    changes.category,
                    (existing.category as string | null) ?? null,
                  )
                : null);
            if (renameViolation) {
              skipRow(renameViolation);
              continue;
            }
          }

          const plannedChanges: Record<string, { from: unknown; to: unknown }> = {};
          for (const [field, to] of Object.entries(changes)) {
            plannedChanges[field] = { from: (existing as any)[field] ?? null, to };
          }
          Object.assign(plannedChanges, notes.moved); // B1580: every tier the Rate write moves
          if (fam && regroup) {
            if (existing.name !== fam.names.name) {
              plannedChanges.name = { from: existing.name ?? null, to: fam.names.name };
            }
            plannedChanges.family = { from: fam.info.movesFrom, to: fam.target.name };
          }
          const updatePlan: ImportRowPlan = {
            row: rowNumber,
            label,
            action: "update",
            changes: plannedChanges,
            ...withWarnings,
            ...withFamily,
          };
          rowPlans.push(updatePlan);
          try {
            if (dryRun) {
              // W3: the preview asks update()'s own read-only identity questions (name under the
              // parent, sku/barcode vs other products' codes), so a collision the real run would
              // report is a skip in the preview too.
              await this.productsService.assertIdentityAvailable(
                {
                  // SA-823: a regroup checks the label under the TARGET family (a new family has no siblings yet)
                  name: fam
                    ? regroup && fam.target.id
                      ? fam.shown
                      : undefined
                    : (changes.name as string | undefined),
                  family: fam?.target.name,
                  renames: fam ? undefined : existing,
                  parentProductId:
                    fam && regroup ? fam.target.id : (existing.parentProductId ?? null),
                  sku: changes.sku as string | undefined,
                  barcode: changes.barcode as string | undefined,
                },
                existing.id,
              );
            } else if (fam && regroup) {
              // The move and the row's other cells are ONE update() (assignToParent): all-or-nothing, one audit row.
              const familyId = await this.familyImport!.ensureFamily(famPlan!, fam.target, userId);
              await this.productsService.assignToParent(existing.id, familyId, fam.label, {
                via: "import",
                actorId: userId,
                impersonatedBy,
                suppressEmit: true,
                extraChanges: { ...withImportPackReading(changes), name: fam.names.name },
                names: fam.names,
                link: { linkId: famPlan!.linkId, category: existing.category },
              });
              this.familyImport!.markAssigned(famPlan!, fam, existing.id);
              anyWrite = true;
            } else {
              await this.productsService.update(
                existing.id,
                withImportPackReading(changes) as any,
                {
                  packPrecondition: "internal",
                  reparentVia: "import",
                  suppressEmit: true,
                  // W-1504 R9: a cost cell that changes the product writes its product.cost-changed row (via IMPORT)
                  // in this product's update transaction, naming the importing user.
                  actorId: userId,
                  impersonatedBy,
                  costVia: "IMPORT",
                },
              );
              anyWrite = true;
            }
            updated++;
          } catch (e: unknown) {
            failPlan(updatePlan, e);
          }
          continue;
        }

        // ── Create ──────────────────────────────────────────────────────────────────────────────
        // M3: a blank name would otherwise reach `productsService.create({ name: undefined })` —
        // either a bogus "A product named ... already exists" (nameTaken lookup with
        // `equals: undefined`) or a raw TypeError off `dto.name.replace`. Check before Rate.
        if (!name && !fam) {
          skipRow("Name is required");
          continue;
        }
        const createName = fam ? fam.names.name : (name as string);
        if (parsed.values.pricePerUnit === undefined) {
          skipRow("Rate is required for a new product");
          continue;
        }
        // B964-2: a formula-led NEW name is a skip in BOTH modes, decided before the dry-run split: create() would refuse it in a
        // real run, so a preview that says "create" would disagree with what the import then does.
        const nameViolation =
          productNameViolation({ name: createName }) ??
          productCategoryViolation(parsed.values.category as string | undefined); // B990: the category cell too
        if (nameViolation) {
          skipRow(nameViolation);
          continue;
        }
        const family = () => ladder.familyRowOf(this.prisma, fam?.target.id, familyTiers);
        const from = { row: rowNumber, family };
        const box = await applyBoxCost(parsed.values, from, skipRow, boxCosts);
        if (box.refused) continue;
        const dto: Record<string, unknown> = {
          name: createName,
          unit: (parsed.values.unit as string | undefined) || "unit",
        };
        for (const [k, v] of Object.entries(parsed.values)) {
          if (k === "name" || k === "unit") continue;
          dto[k] = v;
        }

        // I1: a later row's name lookup sees this planned create in dryRun too (nothing is in the
        // DB yet in a preview) — keeps preview and real run identical.
        claimedNames.set(normalizeNameKey(createName), { row: rowNumber, sku: sku || null });

        const createdPlan: Record<string, { from: unknown; to: unknown }> = {};
        for (const [field, to] of Object.entries(dto)) {
          if (to !== undefined) createdPlan[field] = { from: null, to };
        }
        if (fam) createdPlan.family = { from: null, to: fam.target.name };
        const createNotes = await ladder.createRowNotes(this.prisma, {
          familyId: fam ? fam.target.id : null,
          dto,
          families: familyTiers,
          box,
        });
        if (createNotes.costAbove) packCostAbovePiece += 1;
        Object.assign(createdPlan, createNotes.inherited);
        const mark = fam?.mark;
        if (mark && mark.isTobacco !== (dto.isTobacco === true)) {
          createdPlan.isTobacco = { from: null, to: mark.isTobacco };
          createNotes.notes.push(IN.familyMarkNote(mark.isTobacco));
        }
        // a family that was there before this file: create() asks the database, where the rows above are saved already
        const isPlanned = !fam?.target.id || !!fam.target.reactivate;
        const isNewType = isPlanned && mark?.trackedCategoryId === NEW_TOBACCO_TYPE;
        if (isNewType) dto.isTobacco = true;
        else if (mark?.isTobacco && !dto.isTobacco) delete dto.isTobacco; // no flag by hand: the mark brings it
        IN.addRowNotes(sink, rowNumber, label, createNotes.notes);
        const createPlan: ImportRowPlan = {
          row: rowNumber,
          label: name || createName,
          action: "create",
          changes: createdPlan,
          ...IN.planNotes(createNotes.notes),
          ...(fam ? { family: fam.info } : {}),
        };
        rowPlans.push(createPlan);
        try {
          if (dryRun) {
            // W3: create()'s own read-only identity checks, asked without writing.
            await this.productsService.assertIdentityAvailable({
              // a new variant's label is judged under its family (a new family has no siblings yet)
              name: fam && !fam.target.id ? undefined : createName,
              family: fam?.target.name,
              parentProductId: fam ? fam.target.id : null,
              sku: sku || undefined,
              barcode: barcode || undefined,
            });
          } else if (fam) {
            dto.parentProductId = await this.familyImport!.ensureFamily(
              famPlan!,
              fam.target,
              userId,
            );
            dto.variantName = fam.names.variantName ?? undefined;
            const { id } = await this.productsService.create(dto as any, {
              suppressEmit: true,
              linkId: famPlan!.linkId,
              nameIsWhole: true, // the plan's names, as previewed
              reparentVia: "import",
              actorId: userId,
              mark: isPlanned && !isNewType ? mark : undefined,
            });
            this.familyImport!.markAssigned(famPlan!, fam, id);
            anyWrite = true;
          } else {
            const made = await this.productsService.create(dto as any, { suppressEmit: true });
            aloneIds.push(made.id);
            anyWrite = true;
          }
          created++;
        } catch (e: unknown) {
          failPlan(createPlan, e);
        }
      }

      completed = true;
    } finally {
      // MUST-2: a crash mid-apply still cleans up the empty families this run made and still writes the summary
      // (completed:false, the counts so far). The original error is the one the caller sees.
      if (!completed && !dryRun) {
        try {
          await finishRun(false);
        } catch (e) {
          this.logger.error(
            `product import: could not finish after a crash: ${(e as Error).message}`,
          );
        }
      }
    }
    opts?.onProgress?.(rawRows.length, rawRows.length, { created, updated, unchanged, skipped });
    const families = await finishRun(true);
    // W-3743: the new products without a Family cell, all at once
    const { linkId, joined = [] } = (famPlan as FamilyPlan | null) ?? {};
    const alone = await this.familyJoin?.join(aloneIds, { actorId: userId }, undefined, linkId);
    const all = [...joined, ...(alone?.joined ?? [])];
    const familyJoin =
      linkId && joined.length ? { linkId, unsure: [], ...alone, joined: all } : alone;

    // One bulk catalog-changed emission per file, never per row (SA-284 / cause-ruling.md §2.B).
    if (!dryRun && anyWrite) this.productsService.emitCatalogBulkChanged();
    if (packCostAbovePiece > 0) {
      IN.addNote(sink, IN.packCostAbovePieceCountNote(packCostAbovePiece), { first: true });
    }

    return {
      imported: created,
      created,
      updated,
      unchanged,
      skipped,
      errors,
      rows: rowPlans,
      skippedRows,
      warnings: sink.warnings,
      notes: sink.notes,
      unknownColumns,
      skippedColumns,
      dryRun,
      ...(families ? { families } : {}),
      ...(familyJoin ? { familyJoin } : {}),
      ...boxCosts.result(rowPlans),
    };
  }

  /** Stock levels import (preview with `dryRun`, then commit); the logic lives in inventory-import.ts. */
  importInventory(
    buffer: Buffer,
    userId: string,
    opts: InventoryImportOptions = {},
  ): Promise<InventoryImportResult> {
    return importInventory(
      {
        prisma: this.prisma,
        parseCsv: (b) => this.parseCsv(b),
        pushRowError: (errors, label, e) => this.pushRowError(errors, label, e),
      },
      buffer,
      userId,
      opts,
    );
  }

  /**
   * Reads unique supplier names from a Zoho Expense CSV ("Customer Name" column),
   * cross-references existing Customer records (incorrectly imported from Zoho),
   * creates/updates proper Supplier records with full info, then removes those
   * Customer records from the database.
   */
  async importExpenseSuppliers(buffer: Buffer): Promise<{
    created: number;
    updated: number;
    removedFromCustomers: number;
    skipped: number;
    errors: string[];
  }> {
    const rows = this.parseCsv(buffer);
    const errors: string[] = [];
    let created = 0,
      updated = 0,
      skipped = 0;
    const removedFromCustomers = 0;

    // Group rows by vendor name — checks Merchant Name / Vendor Name / Customer Name / etc.
    const vendorRowMap: Record<string, any> = {};
    for (const row of rows) {
      const n = this.getVendorName(row);
      if (n && !vendorRowMap[n.toLowerCase()]) vendorRowMap[n.toLowerCase()] = row;
    }

    const supplierNames = Object.keys(vendorRowMap).map((k) => this.getVendorName(vendorRowMap[k]));

    for (const name of supplierNames) {
      try {
        const sampleRow = vendorRowMap[name.toLowerCase()];

        // Build full supplier profile: CSV columns + customer contact match
        const supplierData = await this.buildSupplierData(name, sampleRow);

        // Upsert supplier (match by name case-insensitive)
        const existing = await this.prisma.forTenant().supplier.findFirst({
          where: { name: { equals: name, mode: "insensitive" } },
        });

        if (existing) {
          await this.prisma.forTenant().supplier.update({
            where: { id: existing.id },
            data: supplierData,
          });
          updated++;
        } else {
          await this.prisma.forTenant().supplier.create({ data: supplierData as any });
          created++;
        }
      } catch (e: any) {
        this.pushRowError(errors, name, e);
        skipped++;
      }
    }

    return { created, updated, removedFromCustomers, skipped, errors };
  }
}
