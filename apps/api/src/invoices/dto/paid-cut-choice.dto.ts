import { IsIn, IsNumber, IsUUID, ValidateIf } from "class-validator";
import type { PaidCutChoice } from "@routeflow/types";
import { IsOptionalNotNull } from "../../common/validators/optional-not-null";

const correctsPayment = (o: PaidCutChoice) => o.answer === "PAYMENT";

/** W-3353: see `PaidCutChoice`. PAYMENT names the payment and both figures the page showed, CREDIT the credit. */
export class PaidCutChoiceDto implements PaidCutChoice {
  @IsIn(["CREDIT", "PAYMENT"] satisfies PaidCutChoice["answer"][]) answer!: PaidCutChoice["answer"];
  @IsOptionalNotNull() @IsNumber() credit?: number;
  @ValidateIf(correctsPayment) @IsUUID() paymentId?: string;
  @ValidateIf(correctsPayment) @IsNumber() from?: number;
  @ValidateIf(correctsPayment) @IsNumber() to?: number;
}
