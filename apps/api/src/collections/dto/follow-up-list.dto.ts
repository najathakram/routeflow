import { Transform, Type } from "class-transformer";
import { IsBoolean, IsInt, IsOptional, IsString, Max, Min } from "class-validator";
import { MAX_FOLLOW_UP_PAGE } from "../follow-up-worklist";

/** W-1490 PR-A2: GET /collections/follow-up. Both are optional: a page is the tenant's daily batch from the first row. */
export class FollowUpListDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_FOLLOW_UP_PAGE)
  limit?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number;

  /** W-1983: true lists the invoices held off the list by a live promise to pay (soonest date first). */
  @IsOptional()
  @Transform(({ value }) => value === true || value === "true")
  @IsBoolean()
  promised?: boolean;

  /** W-1984: true lists the invoices an open dispute holds off the list (oldest dispute first). */
  @IsOptional()
  @Transform(({ value }) => value === true || value === "true")
  @IsBoolean()
  disputed?: boolean;

  /** W-2355: true lists the invoices a live Review later hold keeps off Overdue (soonest back first). */
  @IsOptional()
  @Transform(({ value }) => value === true || value === "true")
  @IsBoolean()
  snoozed?: boolean;

  /** W-1985: only this collector's customers: "me", "unassigned" or a staff user id (omit for All). */
  @IsOptional()
  @IsString()
  collector?: string;
}
