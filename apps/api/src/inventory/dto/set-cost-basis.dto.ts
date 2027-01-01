import { IsBoolean, IsNumber, IsOptional, IsString, Max, Min, ValidateIf } from "class-validator";
import { Type } from "class-transformer";
import { IsOptionalNotNull } from "../../common/validators/optional-not-null";
import { CostUnitDto } from "../cost-unit";

export class SetCostBasisDto extends CostUnitDto {
  /** W-3902: Put back names a cost line of the product's history; its old cost is saved, never a figure sent with it. */
  @IsOptional() @IsString() putBackOf?: string;
  /** The figure the person confirmed. If the line gives another one by now, nothing is saved and they are asked again. */
  @IsOptionalNotNull() @IsNumber() shownCost?: number;

  @ValidateIf((dto: SetCostBasisDto) => !dto.putBackOf)
  @IsNumber()
  @Min(0)
  @Max(999999.9999) // unitCost column is Decimal(10,4) — reject overflow as 400, not a 500
  @Type(() => Number)
  unitCost: number;

  @IsOptional()
  @IsString()
  notes?: string;

  /** Also rewrite the unit cost of all open stock lots (history only: a lot cost no longer feeds any cost). */
  @IsOptional()
  @IsBoolean()
  applyToLots?: boolean;
}
