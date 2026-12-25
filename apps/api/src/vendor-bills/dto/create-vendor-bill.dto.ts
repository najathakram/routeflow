import {
  IsArray,
  IsBoolean,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from "class-validator";
import { Type } from "class-transformer";
import { IsOptionalNotNull } from "../../common/validators/optional-not-null";

/**
 * One line on a vendor bill. Every field is optional so the same shape covers
 * the web create form ({ productId?, description, qty, unitCost }) and the
 * scan/import flows (which also carry `name`/`unitPrice` fallbacks the service
 * reads). Typing it lets the global ValidationPipe strip unknown props instead
 * of forwarding a free-form `any` straight into Prisma (F4-003).
 */
export class VendorBillItemDto {
  /** The stored line this row edits, echoed by the web edit; the server pairs rows by it (SA-1207 S2b). */
  @IsOptional() @IsString() id?: string;
  @IsOptional() @IsString() productId?: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsString() name?: string;
  // B451 gap 4: these carried no bound at all — a negative qty or unitCost
  // reached vendor-bills.service.ts's totalOwed = Σ qty*unitCost unbounded,
  // driving the bill's totalOwed negative with nothing to catch it.
  // Opus review of #791: @Min(0) landed on unitCost/unitPrice/lineTotal too,
  // but a scanned discount or deposit-return line is a LEGITIMATE negative
  // cost (mobile scan-to-bill sends these) — @Min(0) there 400s a real
  // supplier invoice, not an attack. qty stays @Min(0) (every real caller
  // sends a non-negative qty; a negative one is normalized by the mobile
  // scan layer before it ever reaches this DTO — see
  // vendor-bill-scan.ts buildBillDtoFromScan). The actual guard against a
  // bill netting negative is assertMoneyInvariantsOrThrow on the computed
  // totalOwed in create()/update(), which catches it regardless of which
  // individual line carried the negative amount.
  @IsOptional() @IsNumber() @Min(0) qty?: number;
  @IsOptionalNotNull() @IsNumber() unitCost?: number;
  @IsOptionalNotNull() @IsNumber() unitPrice?: number;
  /** The supplier's own item code, as printed — the strongest signal for matching this line next scan. */
  @IsOptional() @IsString() sku?: string;
  /** Units per box/case, only when the line explicitly printed one. */
  @IsOptional() @IsNumber() @Min(0) packSize?: number;
  @IsOptionalNotNull() @IsNumber() lineTotal?: number;
  /**
   * W-3069: the case size the form filled the price for. Read by the create duplicate checks only; never
   * stored. No type rule: an odd value is ignored, it never refuses a save.
   */
  @IsOptional() filledPack?: unknown;
  /** Create only: the line states its own unit (a lot, "5 Boxes + 2 Pieces"). Edits carry the stored label. */
  @IsOptional() @IsString() @MaxLength(80) unitLabel?: string;
  /** Create only: the family a split child came from; needs `familyGroup`. */
  @IsOptional() @IsString() familyProductId?: string;
  /** Create only: a per-bill ordinal; lines sharing one are one supplier line. The server mints the group id. */
  @IsOptional() @IsInt() @Min(0) familyGroup?: number;
}

/**
 * POST /vendor-bills body. F4-003: replaces the untyped `@Body() any` so the
 * global whitelist/forbidNonWhitelisted/transform pipe actually validates the
 * request. Internal callers (import/bookkeeping) call the service directly with
 * `requireSupplier`/`totalOwed` and bypass this DTO, so those stay off the HTTP
 * contract.
 */
export class CreateVendorBillDto {
  @IsOptional() @IsString() supplierId?: string;
  /** Link this bill to an existing purchase order (one bill per PO; may not exceed it). */
  @IsOptional() @IsString() purchaseOrderId?: string;
  /**
   * Raise a DRAFT purchase order from this bill's own lines, in the same
   * transaction, and link them (the scan flow). Needs a supplier and every line
   * mapped to a product; not combinable with `purchaseOrderId`. The PO moves
   * stock (send → receive); the linked bill is money only.
   */
  @IsOptional() @IsBoolean() createPurchaseOrder?: boolean;
  @IsOptional() @IsString() billDate?: string;
  @IsOptional() @IsString() dueDate?: string;
  /** Net-terms label as entered on the bill ("Net 30", "Due on Receipt", …),
   * prefillable from Supplier.defaultTerms. Persisted verbatim — the server
   * does NOT compute dueDate from it (the client derives Due Date = Bill Date + days). */
  @IsOptional() @IsString() @MaxLength(40) termsLabel?: string;
  @IsOptional() @IsString() notes?: string;
  /** Sales tax on the supplier invoice — folded into totalOwed AND persisted. */
  @IsOptionalNotNull() @IsNumber() @Min(0) taxAmount?: number;
  /** Pre-tax total as printed. Stored only; totalOwed still comes from the lines. */
  @IsOptionalNotNull() @IsNumber() @Min(0) subtotal?: number;
  /** The InvoiceScan this bill was posted from — marks that scan POSTED. */
  @IsOptional() @IsString() scanId?: string;
  /** The supplier's own invoice number; stored normalized and used for dedup. */
  @IsOptional() @IsString() supplierInvoiceNumber?: string;
  /** Operator override after the duplicate warning — records the bill anyway. */
  @IsOptional() @IsBoolean() allowDuplicate?: boolean;
  /**
   * Operator confirmed a raised-PO line with no stated pack size should be
   * recorded as loose pieces anyway (B743). Only meaningful once the
   * PACK_SIZE_UNKNOWN gate is enforced.
   */
  @IsOptional() @IsBoolean() acknowledgePackSizeUnknown?: boolean;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => VendorBillItemDto)
  items?: VendorBillItemDto[];
}
