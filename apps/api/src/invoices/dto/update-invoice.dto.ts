import { OmitType, PartialType } from "@nestjs/mapped-types";
import {
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsISO8601,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
  ValidateBy,
  ValidateNested,
} from "class-validator";
import { Type } from "class-transformer";
import type { ShippedLineAnswerValue } from "@routeflow/types";
import { Trim } from "../../common/transforms/trim.transform";
import { IsOptionalNotNull } from "../../common/validators/optional-not-null";
import { MAX_SHIPPING_CARRIER, MAX_SHIPPING_TRACKING } from "../../orders/shipment-text";
import { CreateInvoiceDto, CreateInvoiceItemDto } from "./create-invoice.dto";
import { PaidCutChoiceDto } from "./paid-cut-choice.dto";

/** IF-1S PR 3: what happened to a shipped line an invoice-led sale correction cuts or removes. */
// A local literal (L-261: the API never value-imports @routeflow/types); pinned to the shared values by shipped-line-answers-parity.spec.ts.
export const SHIPPED_LINE_ANSWERS = [
  "KEPT",
  "CAME_BACK",
] as const satisfies readonly ShippedLineAnswerValue[];
export type ShippedLineAnswer = ShippedLineAnswerValue;

/**
 * SA-184/186: a line of the PATCH body. `id` is the stored InvoiceItem this line came from; the server
 * looks it up ONLY among this invoice's own rows (tenant-scoped) and refuses an unknown or foreign one
 * (400 "unknown line id"). It only ever selects a row: no column is written from it. An id-less line
 * (an old cached client) is matched by the full money tuple instead, until R1.1.
 * `unitsPerBox` is the operator's explicit pack for a CHANGED legacy line whose pack cannot be
 * recovered from its own snapshot or split (SA-189): written as the snapshot of THAT row only, ignored
 * on an unchanged line, refused when it disagrees with a recoverable pack or a unit line's own factor.
 * W-2871: a unit line's count may be 0 ("0 Cases + 8 pcs"); the service decides whether the row holds that.
 */
export class UpdateInvoiceItemDto extends CreateInvoiceItemDto {
  @ValidateBy({
    name: "min",
    validator: {
      validate: (v, args) => {
        const unit = (args!.object as { unitLabel?: unknown }).unitLabel;
        const named = typeof unit === "string" && unit.trim() !== ""; // blank is no unit
        return typeof v === "number" && (v >= 0.001 || (v === 0 && named));
      },
      defaultMessage: () => "qty must not be less than 0.001",
    },
  })
  declare qty: number;
  @IsOptional() @IsUUID() id?: string;
  @IsOptional() @IsInt() @Min(2) unitsPerBox?: number;
  /** W-3965: somebody typed this price, be it the same again; false: Undo of that. Only its time is kept; it moves no figure and refuses nothing. */
  @IsOptional() @IsBoolean() priceTyped?: boolean;
}

/** IF-1S PR 3: one shipped line's answer on an invoice-led sale correction (see `UpdateInvoiceDto.shippedLines`). */
export class ShippedLineAnswerDto {
  @IsUUID() orderItemId!: string;
  @IsIn(SHIPPED_LINE_ANSWERS) answer!: ShippedLineAnswer;
}

/**
 * SA-1508 A2-N1 rule 6: the admin's consent to a save whose stored figures no line explains. Echoes the two figures the
 * 409 dialog showed; the server proceeds only when both equal its own fresh figures (within half a cent).
 */
export class AcceptLineTotalDto {
  @IsNumber() storedTotal!: number;
  @IsNumber() newTotal!: number;
  /** R-302 P4: the tax half of the dialog's two figures; omitted, the echo only confirms a save whose tax does not move. */
  @IsOptionalNotNull() @IsNumber() storedTax?: number;
  @IsOptionalNotNull() @IsNumber() newTax?: number;
}

/**
 * B777: the PATCH /invoices/:id body. Before this class the handler was typed
 * `Partial<CreateInvoiceDto>` — a mapped TS type erases to `Object` in
 * design:paramtypes, which the global ValidationPipe (whitelist +
 * forbidNonWhitelisted, main.ts:145-149) skips entirely, so the PATCH body was
 * never validated or whitelisted: a string shippingFee silently rounded to 0
 * and desynced the linked order, and a negative discount was reachable from
 * the web edit page's number input (its `min={0}` never blocked a typed
 * negative value). Same erasure bug B92 already fixed — see
 * update-recurring-invoice.dto.ts. Every create field is optional here;
 * nested item validation (UpdateInvoiceItemDto's own decorators, including
 * qty/unitPrice's @Min) and the whitelist still apply when `items` is sent.
 */
export class UpdateInvoiceDto extends PartialType(
  OmitType(CreateInvoiceDto, [
    "items",
    "shippingCarrier",
    "shippingTrackingNumber",
    "send",
  ] as const),
) {
  // PartialType() re-adds @IsOptional() to every inherited field, and @IsOptional() lets a JSON null skip
  // @IsNumber() (row 602). Redeclared so a present null is refused; own metadata replaces the inherited kind.
  // depositPercent is NOT redeclared: PATCH null deliberately clears the deposit (money-dto-null.spec.ts).
  @IsOptionalNotNull() @IsNumber() @Min(0) discount?: number;
  @IsOptionalNotNull() @IsNumber() @Min(0) shippingFee?: number;

  // Accepted for old clients that echo them, never written by PATCH /invoices/:id: trimmed and capped, but NOT
  // formula-checked (an echoed legacy value must not block an unrelated edit). The shipment PATCH owns them.
  @IsOptional() @IsString() @MaxLength(MAX_SHIPPING_CARRIER) @Trim() shippingCarrier?: string;
  @IsOptional()
  @IsString()
  @MaxLength(MAX_SHIPPING_TRACKING)
  @Trim()
  shippingTrackingNumber?: string;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => UpdateInvoiceItemDto)
  items?: UpdateInvoiceItemDto[];

  /**
   * H4: the invoice's `updatedAt` as the editor loaded it (GET /invoices/:id). When another save landed
   * since, the PATCH is 409 INVOICE_STALE before any write. Optional for one release: a client that omits
   * it keeps the old last-writer behaviour and the server logs a warning (then it becomes required).
   */
  @IsOptional()
  @IsISO8601()
  expectedUpdatedAt?: string;

  /** W-2592: the order's `orderRevisionNumber` as the page loaded it; required to change lines before delivery (else 409 ORDER_REVISION_STALE). */
  @IsOptional()
  @IsInt()
  @Min(0)
  expectedOrderRevisionNumber?: number;

  /** SA-1508: consent to line-based figures on an issued invoice whose stored total or tax its lines do not explain. */
  @IsOptional()
  @ValidateNested()
  @Type(() => AcceptLineTotalDto)
  acceptLineTotal?: AcceptLineTotalDto;

  /**
   * IF-1S PR 3: on an invoice-led sale, the answer for each shipped line this save cuts or removes, keyed by the sale's
   * line (`orderItemId`). KEPT bills less and moves no stock; CAME_BACK returns the pieces to stock. A shipped line cut
   * with no answer is refused (409), so an old client can never restock or bill-only by accident.
   */
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ShippedLineAnswerDto)
  shippedLines?: ShippedLineAnswerDto[];

  /** IF-1S PR 3: why an invoice-led sale was corrected (optional); kept on its `invoice.revised` row. */
  @IsOptional() @IsString() @MaxLength(500) @Trim() revisionReason?: string;

  /** W-3353: credit (also when absent) or a wrong payment, when this save leaves the invoice paid past its new total. */
  @IsOptional() @ValidateNested() @Type(() => PaidCutChoiceDto) paidCut?: PaidCutChoiceDto;
}
