import { Allow, IsInt, Min } from "class-validator";

/**
 * PUT /layouts/dashboard/me. `doc` is checked by the store (an object, or null to reset; a missing `doc` is a 400),
 * so it only needs `@Allow()` to survive the whitelist.
 */
export class SaveSurfaceLayoutDto {
  @Allow()
  doc!: Record<string, unknown> | null;

  @IsInt()
  @Min(0)
  expectedVersion!: number;
}
