import { IsInt, IsISO8601, Min } from "class-validator";
import { RestrictionAckDto } from "../../selling-restrictions/dto/restriction-ack.dto";

/** POST /invoices/:id/issue-sale: the restriction acknowledgement and the `updatedAt` and order revision the page showed. */
export class IssueSaleDto extends RestrictionAckDto {
  @IsISO8601()
  expectedUpdatedAt!: string;

  @IsInt()
  @Min(0)
  expectedOrderRevisionNumber!: number;
}
