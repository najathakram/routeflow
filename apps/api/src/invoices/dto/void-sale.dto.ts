import { Type } from "class-transformer";
import {
  IsArray,
  IsBoolean,
  IsInt,
  IsISO8601,
  IsOptional,
  ValidateIf,
  ValidateNested,
} from "class-validator";
import { ShippedLineAnswerDto } from "./update-invoice.dto";
import { VoidInvoiceDto } from "./void-invoice.dto";

/**
 * IF-1S.5 PR 5a: POST /invoices/:id/void-sale. The reason is the plain void's own (`VoidInvoiceDto`); the answers are
 * the correction translator's own (`ShippedLineAnswerDto`: KEPT / CAME_BACK per shipped line), never a second enum.
 */
export class VoidSaleDto extends VoidInvoiceDto {
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ShippedLineAnswerDto)
  shippedLines?: ShippedLineAnswerDto[];

  /** W-3319: `goodsStillOut.seen` as the question showed it; a void invoice needs it (409 when the stock moved since). */
  @IsOptional()
  @IsInt()
  seen?: number;

  /** W-2588: take back a paid sale: each confirmed payment becomes customer credit in the same save. */
  @IsOptional()
  @IsBoolean()
  takeBack?: boolean;

  /** The invoice's updatedAt as the page showed it: optional, REQUIRED with `takeBack` (409 INVOICE_STALE when stale). */
  @ValidateIf((o) => o.takeBack === true || o.expectedUpdatedAt != null)
  @IsISO8601()
  expectedUpdatedAt?: string;
}
