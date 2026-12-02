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

export class BulkSetCostBasisItemDto {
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
