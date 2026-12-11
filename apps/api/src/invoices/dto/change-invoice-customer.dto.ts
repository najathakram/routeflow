import { IsDateString, IsIn, IsOptional, IsString, IsUUID, MaxLength } from "class-validator";
import {
  INVOICE_CUSTOMER_MOVE_PAID_BY_VALUES,
  type InvoiceCustomerMovePaidBy,
} from "@routeflow/types";
import { Trim } from "../../common/transforms/trim.transform";
import { RestrictionAckDto } from "../../selling-restrictions/dto/restriction-ack.dto";

/** At most this many characters of the staff member's note (mirrors `MAX_INVOICE_CUSTOMER_MOVE_REASON` in @routeflow/types). */
export const MAX_MOVE_REASON = 500;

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
  @IsIn([...INVOICE_CUSTOMER_MOVE_PAID_BY_VALUES])
  paidBy?: InvoiceCustomerMovePaidBy;
}
