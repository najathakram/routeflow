import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from "class-validator";
import { Type } from "class-transformer";
import { OrderStatus } from "@prisma/client";
import { RestrictionAckDto } from "../../selling-restrictions/dto/restriction-ack.dto";

/** B692: what was delivered on one line, for a manual PARTIALLY_DELIVERED (fit-checked against the line's qty). */
export class OfficeDeliveryLineDto {
  @IsString() orderItemId: string;
  @IsNumber() @Min(0) quantityDelivered: number;
  @IsOptional() @IsString() @MaxLength(500) note?: string;
}

export class ChangeOrderStatusDto extends RestrictionAckDto {
  @IsEnum(OrderStatus) status: OrderStatus;

  /**
   * Required by the service for any demotion (a one-step-back transition), which
   * now includes staff-only DELIVERED → CONFIRMED/PARTIALLY_DELIVERED (the
   * "Reopen Order" action) and PENDING → DRAFT — see `changeStatus`'s
   * requires-reason set. Optional for forward transitions.
   */
  @IsOptional() @IsString() @MaxLength(1000) reason?: string;

  /**
   * B692 (SA-814 R4-3): per-line quantities for a manual PARTIALLY_DELIVERED, written as delivery evidence in the
   * status transaction. Required unless the order already carries delivery data (a line with deliveredQty > 0, or
   * an evidence row): otherwise 409 ORDER_PD_NEEDS_QUANTITIES. Also accepted on PARTIALLY_DELIVERED -> OUT_FOR_DELIVERY for a legacy row with no quantities.
   * Unused for any other transition.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => OfficeDeliveryLineDto)
  deliveries?: OfficeDeliveryLineDto[];

  /** W-3761: with DELIVERED, put a reopened order back as it was: the old day, no customer message (back-to-delivered.ts). */
  @IsOptional() @IsBoolean() backToDelivered?: boolean;

  /** W-3761: the day the person picked, read only when the old day was never written down. W-3828: or for a shipped parcel. */
  @IsOptional() @IsDateString() deliveredOn?: string;
}
