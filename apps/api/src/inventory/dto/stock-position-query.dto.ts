import { IsOptional, IsUUID } from "class-validator";
import { Transform } from "class-transformer";

/**
 * W-1478: `GET /inventory/stock-position?productIds=a,b&excludePoId=x`. `productIds` arrives as one comma
 * string or as repeated params; both become a string[]. More than MAX_STOCK_POSITION_IDS are sliced
 * server-side (as `getStockAvailability` does), not refused.
 */
export class StockPositionQueryDto {
  @Transform(({ value }) =>
    (Array.isArray(value) ? value : [value])
      .flatMap((v) => String(v ?? "").split(","))
      .map((s) => s.trim())
      .filter(Boolean),
  )
  @IsUUID("all", { each: true })
  productIds: string[] = [];

  @IsOptional() @IsUUID("all") excludePoId?: string;
}
