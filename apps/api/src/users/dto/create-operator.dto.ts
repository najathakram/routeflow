import { IsBoolean, IsEmail, IsIn, IsOptional, IsString } from "class-validator";
import { UserRole } from "@prisma/client";
import type { StaffAccess } from "@routeflow/types";
import { STAFF_ACCESSES } from "../../auth/access/invoices-only";

/** The roles a staff invite may create. Never TENANT_ADMIN or CUSTOMER (B862). */
export const CREATABLE_STAFF_ROLES = [UserRole.OPERATOR, UserRole.DRIVER] as const;
export type CreatableStaffRole = (typeof CREATABLE_STAFF_ROLES)[number];

export class CreateOperatorDto {
  @IsEmail() email: string;
  @IsString() username: string;
  /** OPERATOR when absent, so callers written before B862 are unchanged. */
  @IsOptional() @IsIn(CREATABLE_STAFF_ROLES) role?: CreatableStaffRole;
  /** W-3531: a ready-made access, in force from the first request. */
  @IsOptional() @IsIn(STAFF_ACCESSES) access?: StaffAccess;
  /** W-3599: the price switch on that access; ignored without one. */
  @IsOptional() @IsBoolean() mayChangePrices?: boolean;
}
