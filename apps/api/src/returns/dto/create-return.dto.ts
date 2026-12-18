import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from "class-validator";

/**
 * W-2258 (B360): replaces `@Body() dto: any` on POST /returns, so the global pipe whitelists the body.
 * The shape is `CreateReturnDto` / `CreateReturnItemDto` of @routeflow/types (web and mobile send exactly these);
 * the service keeps its own reason / qty / unit refusals, so their messages and codes are unchanged. Only the shape and the
 * list and string lengths are fixed here, never an amount.
 */
export class CreateReturnItemBodyDto {
  @IsString() @MaxLength(100) productId!: string;
  @IsOptional() @IsNumber() qty?: number;
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
  @IsOptional() @IsString() @MaxLength(50) reason?: string;
  @IsOptional() @IsBoolean() restock?: boolean;
  @IsOptional() @IsString() @MaxLength(200) condition?: string;
  @IsOptional() @IsString() @MaxLength(100) orderItemId?: string;
  @IsOptional() @IsNumber() boxes?: number;
  @IsOptional() @IsNumber() pieces?: number;
  @IsOptional() @IsIn(["PIECES"]) unit?: "PIECES";
}

export class CreateReturnBodyDto {
  @IsOptional() @IsString() @MaxLength(100) customerId?: string;
  @IsString() @MaxLength(100) orderId!: string;
  @IsString() @MaxLength(50) reason!: string;
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(2048, { each: true })
  photoUrls?: string[];

  @IsArray()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => CreateReturnItemBodyDto)
  items!: CreateReturnItemBodyDto[];
}
