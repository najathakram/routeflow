import { Type } from "class-transformer";
import { IsArray, IsOptional, ValidateNested } from "class-validator";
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
}
