import {
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Max,
  Min,
} from "class-validator";
import { Transform, Type } from "class-transformer";
import { InvoiceStatus } from "@prisma/client";
import { MAX_LIST_LIMIT } from "../../common/pagination";

export class ListInvoicesDto {
  @IsOptional() @IsEnum(InvoiceStatus) status?: InvoiceStatus;
  @IsOptional()
  @IsArray()
  @IsEnum(InvoiceStatus, { each: true })
  @Transform(({ value }) => (Array.isArray(value) ? value : [value]))
  statuses?: InvoiceStatus[];
  @IsOptional() @IsString() customerId?: string;
  @IsOptional() @IsString() search?: string;
  /** W-3532: `search` also finds invoices by a product on one line. Staff only: ignored for a buyer. */
  @IsOptional() @Transform(({ value }) => value === "true") @IsBoolean() searchProducts?: boolean;
  /** W-3656: each row also answers what was sold, names and counts. Staff only: ignored for a buyer. */
  @IsOptional() @Transform(({ value }) => value === "true") @IsBoolean() withSold?: boolean;
  @IsOptional() @IsString() dateFrom?: string;
  @IsOptional() @IsString() dateTo?: string;
  @IsOptional() @IsDateString() dueFrom?: string;
  @IsOptional() @IsDateString() dueTo?: string;
  /** P-30 (SA-1264) "Due soon": open invoices due from the tenant's today through today + N days (0 = due today). */
  @IsOptional() @IsInt() @Min(0) @Max(90) @Type(() => Number) dueWithinDays?: number;
  @IsOptional() @IsString() sortBy?: string;
  @IsOptional() @IsString() sortOrder?: "asc" | "desc";
  @IsOptional() @Transform(({ value }) => value === "true") @IsBoolean() isOverdue?: boolean;
  /** SA-1026: only invoices staff are waiting on a payment for (the To collect list). Ignored for a buyer. */
  @IsOptional() @Transform(({ value }) => value === "true") @IsBoolean() toCollect?: boolean;
  /** W-1985: staff only (ignored for a buyer): only this collector's customers: "me", "unassigned" or a user id. */
  @IsOptional() @IsString() collector?: string;
  /** Shipments view: only invoices that carry a carrier tracking number. */
  @IsOptional() @Transform(({ value }) => value === "true") @IsBoolean() shipped?: boolean;
  @IsOptional() @IsInt() @Min(1) @Type(() => Number) page?: number;
  @IsOptional() @IsInt() @Min(1) @Max(MAX_LIST_LIMIT) @Type(() => Number) limit?: number;
}
