import {
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from "class-validator";
import { Transform } from "class-transformer";
import { FulfillPath, InvoiceUnitDefault } from "@prisma/client";
import { StripHtml } from "../../common/transforms/strip-html.transform";
import { WRITABLE_FULFILL_PATHS } from "../../orders/writable-fulfill-paths";
import { CUSTOMER_NUMBER_MAX, toCustomerNumber } from "../customer-number";
import { emptyToNull } from "../../common/dto-transforms";
import { MAX_DECIMAL_10_2 } from "../../common/decimal-bounds.constant";
import { IsPaymentTerm } from "../../invoices/payment-terms";

export class UpdateCustomerDto {
  // RF-110: strip HTML to prevent stored XSS via businessName
  @IsOptional() @StripHtml() @IsString() businessName?: string;
  @IsOptional() @IsString() contactName?: string;
  /** W-3827: the short number ("1001", "A-104"). Empty clears it; absent leaves it alone. */
  @IsOptional()
  @Transform(toCustomerNumber)
  @IsString()
  @MaxLength(CUSTOMER_NUMBER_MAX)
  customerNumber?: string | null;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsString() notes?: string;
  @IsOptional() @IsIn(WRITABLE_FULFILL_PATHS) fulfillPath?: FulfillPath;
  @IsOptional() @IsString() deliveryWindowStart?: string;
  @IsOptional() @IsString() deliveryWindowEnd?: string;
  // "" clears the stored email (→ null) so an import sentinel or stale address can
  // actually be removed; previously an empty string was either dropped client-side
  // or stored verbatim, making the email impossible to clear from the UI.
  @IsOptional() @Transform(emptyToNull) @IsString() email?: string | null;
  @IsOptional() @IsString() mobile?: string;
  @IsOptional() @IsString() customerType?: string;
  // The buyer profile body is derived from this class, so displayName keeps the HTML strip it had there.
  @IsOptional() @StripHtml() @IsString() displayName?: string;
  @IsOptional() @IsString() salutation?: string;
  @IsOptional() @IsString() firstName?: string;
  @IsOptional() @IsString() lastName?: string;
  @IsOptional() @IsString() taxId?: string;
  @IsOptional() @IsBoolean() isTaxExempt?: boolean;
  // N1 (2026-09-16): buyer preference for order-status EMAIL notifications
  // (CONFIRMED/OUT_FOR_DELIVERY/DELIVERED/CANCELLED) — default ON, opt-out.
  // Never consulted for security mail. Also exposed on UpdateBuyerProfileDto
  // so the buyer themself can toggle it via PATCH /buyer/me.
  @IsOptional() @IsBoolean() orderStatusEmails?: boolean;
  // SA-423: scale is part of the Decimal(10,2) bound — refuse a third decimal, never round it.
  // B1018 / SA-642: `null` clears the limit ("no limit"), `0` is a real $0 limit, `undefined` leaves it alone. Update only.
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MAX_DECIMAL_10_2)
  creditLimit?: number | null;
  @IsOptional() @IsString() currency?: string;
  @IsOptional() @IsInt() @Min(1) @Max(5) pricingTier?: number;
  /**
   * Per-customer default payment terms ("this customer is always Net 60") — wins
   * over the tenant SystemConfig default in resolveDefaultTerms(). "" clears the
   * override back to "use the tenant default".
   */
  @IsOptional()
  @IsString()
  @IsPaymentTerm({ allowEmpty: true }) // W-1487: a preset or a custom "Net N" (1-365); "" leaves / clears the override
  defaultPaymentTerms?: string;
  /**
   * SA-827: the customer-wide invoice unit (staff only). LEGACY = not set, PIECES = mixed boxes list each item and boxes
   * show their pieces, PACK = always the unit sold. Display only. Omitted leaves it unchanged (a new customer is LEGACY).
   */
  @ValidateIf((_o, v) => v !== undefined) // not IsOptional: null must 400, the column is NOT NULL
  @IsEnum(InvoiceUnitDefault, {
    message: "invoiceUnitDefault must be one of: " + Object.values(InvoiceUnitDefault).join(", "),
  })
  invoiceUnitDefault?: InvoiceUnitDefault;
  /**
   * Per-customer default deposit percent ("50% upfront, remainder on terms").
   * `null` clears the default back to "no deposit"; a number sets/replaces it.
   */
  @IsOptional()
  @ValidateIf((_o, v) => v !== null)
  @IsNumber()
  @Min(0)
  @Max(100)
  defaultDepositPercent?: number | null;
}
