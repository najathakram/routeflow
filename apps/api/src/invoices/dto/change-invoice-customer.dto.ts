import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  IsArray,
  IsDateString,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from "class-validator";
import type { InvoiceCustomerMovePaidBy } from "@routeflow/types";
import { Trim } from "../../common/transforms/trim.transform";
import { RestrictionAckDto } from "../../selling-restrictions/dto/restriction-ack.dto";

/** W-1913: the answers to "Who paid?" (the API imports @routeflow/types only as a type; the parity spec pins this to the shared tuple). */
export const MOVE_PAID_BY_VALUES = ["NEW_CUSTOMER", "OLD_CUSTOMER", "NOT_SURE"] as const;

/** At most this many characters of the staff member's note (mirrors `MAX_INVOICE_CUSTOMER_MOVE_REASON` in @routeflow/types). */
export const MAX_MOVE_REASON = 500;

/** W-3910: another invoice of the sale as the person saw it (the sale editor's `siblings` shape). */
export class MoveSiblingDto {
  @IsUUID()
  invoiceId!: string;

  @IsDateString()
  expectedUpdatedAt!: string;
}

/**
 * W-1850 PR-1: POST /invoices/:id/change-customer. `expectedUpdatedAt` is required: the move is a money-adjacent write
 * and a stale screen must never move an invoice. After a 409 RESTRICTION_WARNING for the new customer the client resends
 * the same body plus the acknowledgement (`RestrictionAckDto`), as a duplicate does.
 */
export class ChangeInvoiceCustomerDto extends RestrictionAckDto {
  @IsUUID()
  customerId!: string;

  @IsDateString()
  expectedUpdatedAt!: string;

  @IsOptional()
  @IsString()
  @MaxLength(MAX_MOVE_REASON)
  @Trim()
  reason?: string;

  @IsOptional()
  @IsIn([...MOVE_PAID_BY_VALUES])
  paidBy?: InvoiceCustomerMovePaidBy;

  /** W-1913 PR-B: the id of the move this one undoes (the last move's `customerMoveId`); only an exact reversal is stored as an Undo. */
  @IsOptional()
  @IsUUID()
  undoOf?: string;

  /** W-3910: the other invoices that move with this one. Absent (an old tab): a sale with several is refused, as before. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => MoveSiblingDto)
  siblings?: MoveSiblingDto[];
}
