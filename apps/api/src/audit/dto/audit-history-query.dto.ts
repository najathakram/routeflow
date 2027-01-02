import { Type } from "class-transformer";
import {
  IsIn,
  IsInt,
  IsISO8601,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from "class-validator";
import type { AuditArea, AuditEntityType } from "@routeflow/types";
import {
  AUDIT_AREA_VALUES,
  AUDIT_ENTITY_TYPE_VALUES,
  AUDIT_HISTORY_PAGE_MAX,
} from "../audit-event-registry";

class AuditPageDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  cursor?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(AUDIT_HISTORY_PAGE_MAX)
  limit?: number;
}

/** `GET /audit/history`: one record's history. */
export class AuditHistoryQueryDto extends AuditPageDto {
  @IsIn(AUDIT_ENTITY_TYPE_VALUES.filter((t) => t !== "Order")) // W-3910: no screen shows an order's own history
  entityType!: AuditEntityType;

  @IsString()
  @MinLength(1)
  @MaxLength(100)
  entityId!: string;
}

/** `GET /audit/activity`: the business's feed (tenant admins). */
export class AuditActivityQueryDto extends AuditPageDto {
  @IsOptional()
  @IsIn(AUDIT_AREA_VALUES)
  area?: AuditArea;

  @IsOptional()
  @IsUUID()
  actorId?: string;

  @IsOptional()
  @IsISO8601({ strict: true })
  from?: string;

  @IsOptional()
  @IsISO8601({ strict: true })
  to?: string;
}
