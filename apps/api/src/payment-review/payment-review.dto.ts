import { IsIn } from "class-validator";
import { FollowUpListDto } from "../collections/dto/follow-up-list.dto";
import {
  PAYMENT_REVIEW_CATEGORIES,
  type PaymentReviewCategory,
} from "../invoices/payment-review-categories";

/** W-1491 PR-1: GET /payment-review. One category per query; the page (limit, offset) is the follow-up list's own. */
export class PaymentReviewListDto extends FollowUpListDto {
  @IsIn([...PAYMENT_REVIEW_CATEGORIES])
  category!: PaymentReviewCategory;
}
