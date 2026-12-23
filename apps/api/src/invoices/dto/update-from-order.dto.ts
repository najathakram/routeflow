import {
  IsArray,
  IsBoolean,
  IsISO8601,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  ValidateIf,
} from "class-validator";
import type {
  UpdateFromOrderApply,
  UpdateFromOrderChoice,
  UpdateFromOrderOtherInvoice,
} from "@routeflow/types";

/** B1659 PR-C1: POST /invoices/:id/update-from-order/preview (choices may be partial). */
export class UpdateFromOrderPreviewDto {
  @IsOptional() @IsObject() choices?: Record<string, UpdateFromOrderChoice>;
}

/** B1659 PR-C1: POST /invoices/:id/update-from-order. An absent expected value is a 400 (C1-5). */
export class UpdateFromOrderApplyDto implements UpdateFromOrderApply {
  @IsObject() choices!: Record<string, UpdateFromOrderChoice>;
  @IsISO8601() expectedUpdatedAt!: string;
  @IsNumber() expectedNewTotal!: number;
  @IsNumber() expectedOrderTotal!: number;
}

/** B1659 C1b: `invoiceUpdate` on PATCH /orders/:id/items (UpdateFromOrderInvoiceBlock); a dry run needs no expected values. */
export class UpdateFromOrderInvoiceBlockDto {
  @IsString() invoiceId!: string;
  @IsObject() choices!: Record<string, UpdateFromOrderChoice>;
  @IsOptional() @IsBoolean() dryRun?: boolean;
  @ValidateIf((o) => o.dryRun !== true) @IsISO8601() expectedUpdatedAt?: string;
  @ValidateIf((o) => o.dryRun !== true) @IsNumber() expectedNewTotal?: number;
  @ValidateIf((o) => o.dryRun !== true) @IsNumber() expectedOrderTotal?: number;
  @IsOptional()
  @IsArray()
  @IsObject({ each: true })
  expectedOtherInvoices?: UpdateFromOrderOtherInvoice[];
}
