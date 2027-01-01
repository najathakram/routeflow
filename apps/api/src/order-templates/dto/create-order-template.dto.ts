import {
  IsArray,
  IsIn,
  IsInt,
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
