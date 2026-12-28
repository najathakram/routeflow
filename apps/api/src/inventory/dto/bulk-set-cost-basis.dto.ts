import {
  ArrayMinSize,
  IsBoolean,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  Min,
  ValidateNested,
} from "class-validator";
import { Type } from "class-transformer";
import { UniqueCostBasisProducts } from "../cost-basis-duplicates";
import { CostUnitDto } from "../cost-unit";

// W-3298: a row may name the size its figure is for, like Set cost.
export class BulkSetCostBasisItemDto extends CostUnitDto {
  @IsString()
  productId: string;

  @IsNumber()
  @Min(0)
  @Max(999999.9999) // unitCost column is Decimal(10,4)
  @Type(() => Number)
  unitCost: number;
}

export class BulkSetCostBasisDto {
  @ValidateNested({ each: true })
  @Type(() => BulkSetCostBasisItemDto)
  @ArrayMinSize(1)
  @UniqueCostBasisProducts() // R-660: 400 SET_COST_DUPLICATE_PRODUCT
  items: BulkSetCostBasisItemDto[];

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsBoolean()
  applyToLots?: boolean;
}
