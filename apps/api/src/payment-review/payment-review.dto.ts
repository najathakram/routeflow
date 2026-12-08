import { Type } from "class-transformer";
import { IsIn, IsInt, IsOptional, Max, Min } from "class-validator";
import {
  PAYMENT_REVIEW_CATEGORIES,
  type PaymentReviewCategory,
} from "../invoices/payment-review-categories";
import { MAX_PAYMENT_REVIEW_PAGE } from "./payment-review-reader";

/** W-1491 PR-1: GET /payment-review. One category per query; the page is optional. */
export class PaymentReviewListDto {
  @IsIn([...PAYMENT_REVIEW_CATEGORIES])
  category!: PaymentReviewCategory;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_PAYMENT_REVIEW_PAGE)
  limit?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number;
}
