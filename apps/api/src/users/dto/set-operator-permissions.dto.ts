import {
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  Min,
} from "class-validator";
import { OperatorPermissionGroup } from "@prisma/client";
import type { StaffAccess } from "@routeflow/types";
import { STAFF_ACCESSES } from "../../auth/access/invoices-only";

/** Body of `PUT /users/:id/permissions` (mirrors `SetOperatorPermissionsBody`): `granted` is the full set of groups ON. */
export class SetOperatorPermissionsDto {
  @IsArray()
  @ArrayUnique()
  @IsEnum(OperatorPermissionGroup, { each: true })
  granted: OperatorPermissionGroup[];

  /** The groups the client drew; a group outside it keeps its stored state. `granted` is the ones ON among them. */
  @IsArray()
  @ArrayUnique()
  @IsEnum(OperatorPermissionGroup, { each: true })
  drawn: OperatorPermissionGroup[];

  @IsInt()
  @Min(0)
  expectedVersion: number;

  /** W-3531: the ready-made access; absent leaves the stored one. */
  @IsOptional()
  @IsIn(STAFF_ACCESSES)
  access?: StaffAccess;

  /** W-3599: the price switch on that access; absent leaves the stored one, without an access it is ignored. */
  @IsOptional()
  @IsBoolean()
  mayChangePrices?: boolean;
}
