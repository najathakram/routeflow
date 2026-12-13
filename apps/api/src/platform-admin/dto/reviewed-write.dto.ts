import { IsBoolean, IsOptional, IsString, MaxLength, Matches } from "class-validator";

/**
 * W-1954 A5-api: the three fields every reviewable back-office write carries (a mode PUT, a policy setting PUT).
 * One copy, so the two routes cannot drift: the reason is required and not blank (400), `expected` is the
 * compare-and-set hash the page read (stale = 409 FEATURE_INPUTS_CHANGED, cause CHANGED), `dryRun` writes nothing.
 */
export class ReviewedWriteDto {
  /** Shown in History. */
  @IsString()
  @MaxLength(500)
  @Matches(/\S/, { message: "reason must not be blank" })
  reason: string;
  @IsOptional() @IsString() expected?: string;
  /** Check and return what would change with the server's `confirm`; writes nothing. */
  @IsOptional() @IsBoolean() dryRun?: boolean;
}
