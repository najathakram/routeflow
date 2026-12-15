import { IsIn, IsNumber, IsOptional, IsString, Matches, MaxLength } from "class-validator";
import { REGISTER_KEY_PATTERN } from "@routeflow/pricing";
import { REFUND_CREDIT_TENDERS } from "../refund-eligibility";

/** SA-1552 PR3a: pay a customer's credit out as money. The amount's cents and the tender's reference are the writer's checks. */
export class PayOutRefundDto {
  @IsIn(["ADVANCE", "CREDIT_NOTE"]) sourceKind!: "ADVANCE" | "CREDIT_NOTE";
  @IsString() sourceId!: string;
  @IsString() customerId!: string;
  @IsNumber({ maxDecimalPlaces: 2 }) amount!: number;
  @IsIn(REFUND_CREDIT_TENDERS as readonly string[]) tender!: (typeof REFUND_CREDIT_TENDERS)[number];
  /** A check number or transfer id; required for every tender but cash. */
  @IsOptional() @IsString() @MaxLength(120) reference?: string;
  /** Why; "Paid out" when left empty. */
  @IsOptional() @IsString() @MaxLength(500) note?: string;
  /** Cash from a till: the register the money leaves. Empty is an office payout. */
  @IsOptional() @IsString() @Matches(REGISTER_KEY_PATTERN) registerKey?: string;
}
