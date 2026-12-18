import { Transform } from "class-transformer";
import { IsBoolean, IsIn, IsOptional, IsString } from "class-validator";
import { FollowUpListDto } from "../collections/dto/follow-up-list.dto";
import {
  PAYMENT_REVIEW_CATEGORIES,
  type PaymentReviewCategory,
} from "../invoices/payment-review-categories";

/** W-1491 PR-1: GET /payment-review. One category per query; the page (limit, offset) is the follow-up list's own. */
export class PaymentReviewListDto extends FollowUpListDto {
  @IsIn([...PAYMENT_REVIEW_CATEGORIES])
  category!: PaymentReviewCategory;

  /** W-1491 P1a: only this customer's rows. */
  @IsOptional()
  @IsString()
  customerId?: string;

  /** W-1491 P1a: true = only rows "From an import" (`importedReviewWhere`). */
  @IsOptional()
  @Transform(({ value }) => value === true || value === "true")
  @IsBoolean()
  imported?: boolean;
}
