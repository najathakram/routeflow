import { Type } from "class-transformer";
import { IsInt, IsOptional, Max, Min } from "class-validator";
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
}
