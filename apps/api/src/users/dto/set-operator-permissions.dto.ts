import { ArrayUnique, IsArray, IsEnum, IsInt, Min } from "class-validator";
import { OperatorPermissionGroup } from "@prisma/client";

/** Body of `PUT /users/:id/permissions` (mirrors `SetOperatorPermissionsBody`): `granted` is the full set of groups ON. */
export class SetOperatorPermissionsDto {
  @IsArray()
  @ArrayUnique()
  @IsEnum(OperatorPermissionGroup, { each: true })
  granted: OperatorPermissionGroup[];

  @IsInt()
  @Min(0)
  expectedVersion: number;
}
