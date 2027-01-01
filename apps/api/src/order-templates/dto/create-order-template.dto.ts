import {
  IsArray,
  IsIn,
  IsInt,
  IsISO8601,
  IsOptional,
  IsString,
  Min,
  Max,
  ValidateNested,
  ArrayMaxSize,
  ArrayMinSize,
} from "class-validator";
import { Type } from "class-transformer";
import { PIECE_LABEL } from "@routeflow/pricing";

export class OrderTemplateItemDto {
  @IsString() productId: string;
  @IsInt() @Min(1) qty: number;
  @IsOptional() @IsString() notes?: string;
  /** W-3898: "Piece" = `qty` counts pieces, as the window showed the line. Absent: selling units, as always. */
  @IsOptional() @IsIn([PIECE_LABEL]) unitLabel?: string;
  /** W-3898: the product's `updatedAt` as the window read it; a "for one piece" answer since then moves this line too. */
  @IsOptional() @IsISO8601() productUpdatedAt?: string;
  /** W-3898: the box size it read with it; null: none. */
  @IsOptional() @IsInt() productUnitsPerBox?: number | null;
}

export class CreateOrderTemplateDto {
  @IsOptional() @IsString() customerId?: string;
  @IsString() name: string;
  @IsArray()
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Max(7, { each: true })
  daysOfWeek: number[];
  @IsOptional() @IsString() notes?: string;
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => OrderTemplateItemDto)
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  items: OrderTemplateItemDto[];
}
