import { IsISO8601 } from "class-validator";
import { RestrictionAckDto } from "../../selling-restrictions/dto/restriction-ack.dto";

/** POST /invoices/:id/issue-sale: the restriction acknowledgement and the `updatedAt` the invoice page showed. */
export class IssueSaleDto extends RestrictionAckDto {
  @IsISO8601()
  expectedUpdatedAt!: string;
}
