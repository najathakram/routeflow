import {
  IsOptional,
  IsString,
  IsBoolean,
  IsIn,
  IsNumber,
  Min,
  Max,
  MaxLength,
  IsArray,
  IsNotEmpty,
  IsObject,
  ValidateNested,
} from "class-validator";
import { Type } from "class-transformer";
import { PRODUCT_TOTALS_PLACES, type ProductTotalsPlace } from "@routeflow/pricing";
import { INVOICE_FOOTER_TEXT_MAX } from "../../invoices/invoice-layout";
import { IsFooterTextWithinLimits } from "../../invoices/invoice-footer-text";
import { IsPaymentTerm } from "../../invoices/payment-terms";
import { IsOptionalNotNull } from "../../common/validators/optional-not-null";

// Supplier default-terms allow-list, the old five labels (supplier terms are another row). Invoice terms (the tenant default here and the
// customer's) take a preset or a custom "Net N" through IsPaymentTerm (invoices/payment-terms.ts).
export const VALID_TERMS = ["Due on Receipt", "Net 15", "Net 30", "Net 45", "Net 60"];

/** W-2719: a confirmed product line. The names are kept as they are, any length: a sum compares them whole. */
class ProductLineDto {
  @IsString()
  @IsNotEmpty()
  name!: string;

  @IsArray()
  @IsString({ each: true })
  products!: string[];
}

export class UpdateInvoiceSettingsDto {
  @IsOptional()
  @IsString()
  @IsPaymentTerm() // W-1487: a preset or a custom "Net N" (1-365)
  defaultTerms?: string;

  @IsOptional()
  @IsBoolean()
  hideOriginalPrice?: boolean;

  // SA-1031: SystemConfig `invoice.hideBarcodes`. When true the invoice PDF prints no product barcode (line or piece) and no
  // code under it. Absent = shown, so every tenant stays on until an admin turns it off.
  @IsOptional()
  @IsBoolean()
  hideBarcodes?: boolean;

  // Owner ruling 2026-11-04: SystemConfig `invoice.hidePerPiece`. When true the Per piece column (SA-1029) is left off the
  // invoice page, the PDF and the email. Absent = shown, so every business keeps today's look until an admin turns it off.
  @IsOptional()
  @IsBoolean()
  hidePerPiece?: boolean;

  // W-1485 PR2c: SystemConfig `invoice.hideSectionSubtotals`. When true a grouped invoice PDF prints the section headings
  // without the per-section subtotal rows. Absent = shown.
  @IsOptional()
  @IsBoolean()
  hideSectionSubtotals?: boolean;

  // W-1485 PR-4: SystemConfig `invoice.showCategorySections`. The mode a NEW invoice is created with (frozen on it, never
  // re-grouped later). Absent = off.
  @IsOptional()
  @IsBoolean()
  showCategorySections?: boolean;

  // W-1367 PR-3: SystemConfig `invoice.showCategorySummary`. When true a category-grouped invoice prints a "Summary by
  // category" block (invoice page, PDF, email, reminder). Absent = off, so no document changes until an admin turns it on.
  @IsOptional()
  @IsBoolean()
  showCategorySummary?: boolean;

  // R6a: SystemConfig `invoice.hideAmountPaid`. When true the invoice PDF (and the counter's Print invoice) and the invoice
  // email leave the Amount Paid line (and the PDF's Payment History block) off. Absent = shown. Credit/advance lines never hide.
  @IsOptional()
  @IsBoolean()
  hideAmountPaid?: boolean;

  // R6a: SystemConfig `invoice.hideBalanceDue`. When true the invoice PDF and the invoice email leave the Balance Due line off
  // (not the reminder, not the portal). Absent = shown.
  @IsOptional()
  @IsBoolean()
  hideBalanceDue?: boolean;

  // SA-1197: SystemConfig `invoice.showAccountBalance`. When true an account customer's invoice PDF, invoice email and
  // invoice page print the open balance block under Balance Due. Absent = ON (IF-4a: only the stored string "false" turns it off).
  @IsOptional()
  @IsBoolean()
  showAccountBalance?: boolean;

  // W-1486: SystemConfig `invoice.hideDueTerms`. When true the invoice PDF and the invoice email leave the Due Date and Terms lines off. Absent = shown.
  @IsOptional()
  @IsBoolean()
  hideDueTerms?: boolean;

  // W-1486: SystemConfig `invoice.showPaymentInstructions`. When true an invoice that still asks for payment prints the
  // How to pay block (the remittance tab) on its PDF. Absent = off, as before.
  @IsOptional()
  @IsBoolean()
  showPaymentInstructions?: boolean;

  // W-1486: SystemConfig `invoice.footerText`. Plain text printed in the PDF footer and at the end of the invoice email; "" clears it.
  @IsOptionalNotNull()
  @IsString()
  @MaxLength(INVOICE_FOOTER_TEXT_MAX)
  @IsFooterTextWithinLimits() // W-1486: the line cap too; a coded 400 FOOTER_TEXT_TOO_LONG, only when the footer is sent
  footerText?: string;

  // IF-4b: SystemConfig `invoice.accountBalanceMode`. `owed` (default) prints the other unpaid invoices and the open balance;
  // `account` prints the statement's own figures, credit available and balance after credit included.
  @IsOptional()
  @IsIn(["owed", "account"])
  accountBalanceMode?: "owed" | "account";

  // W-3739: SystemConfig `invoice.accountBalancePlace`, where the open balance block prints; `due` = under Balance Due.
  @IsOptional()
  @IsIn(["due", "top", "bottom"])
  accountBalancePlace?: "due" | "top" | "bottom";

  // W-2719: SystemConfig `invoice.productTotalsPlaces`, the places "Total by product" is on; [] = none.
  @IsOptionalNotNull()
  @IsArray()
  @IsIn(PRODUCT_TOTALS_PLACES, { each: true })
  productTotalsPlaces?: ProductTotalsPlace[];

  // W-2799: one place turned on or off in the stored list, so two people saving never undo each other.
  @IsOptionalNotNull()
  @IsIn(PRODUCT_TOTALS_PLACES)
  productTotalsOn?: ProductTotalsPlace;

  @IsOptionalNotNull()
  @IsIn(PRODUCT_TOTALS_PLACES)
  productTotalsOff?: ProductTotalsPlace;

  /** W-2719: products to add, by line; the rest of the stored list stays. */
  @IsOptionalNotNull()
  @IsArray()
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => ProductLineDto)
  productLinesOn?: ProductLineDto[];

  /** W-2719: names of products to take off their line. */
  @IsOptionalNotNull()
  @IsArray()
  @IsString({ each: true })
  productLinesOff?: string[];

  // WP-D1: tenant-wide deposit policy. Absent/0 = no tenant deposit default (a
  // customer's own defaultDepositPercent, or no deposit at all, still applies via
  // InvoicesService.resolveDefaultTerms's effectiveDepositPercent resolution). Send 0 to clear: null is refused (652).
  @IsOptionalNotNull()
  @IsNumber()
  @Min(0)
  @Max(100)
  depositDefaultPercent?: number;

  // When true, an order's mirror invoice is issued (SENT, no email) at placement
  // instead of staying a DRAFT until delivery — see InvoicesService.createInvoiceFromOrder.
  @IsOptional()
  @IsBoolean()
  depositCollectAtOrder?: boolean;

  // SA-436 (#2401): TenantConfig.creditAutoApplyOnSend. When true, sending an invoice sweeps the
  // customer's open credit notes onto it oldest-first. OFF by default (owner ruling).
  @IsOptional()
  @IsBoolean()
  creditAutoApplyOnSend?: boolean;
}
