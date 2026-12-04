import { IsISO8601, IsNumber, IsObject, IsOptional } from "class-validator";
import type { UpdateFromOrderApply, UpdateFromOrderChoice } from "@routeflow/types";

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
