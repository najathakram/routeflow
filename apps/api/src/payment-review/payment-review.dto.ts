import { Transform, Type } from "class-transformer";
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from "class-validator";
import { FollowUpListDto } from "../collections/dto/follow-up-list.dto";
import { MAX_FOLLOW_UP_PAGE } from "../collections/follow-up-worklist";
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

  /** W-1491 P2: true = only rows staff marked "Checked, keep it" (the default hides them). */
  @IsOptional()
  @Transform(({ value }) => value === true || value === "true")
  @IsBoolean()
  checked?: boolean;
}

export class PaymentReviewTargetDto {
  @IsIn(["PAYMENT", "ADVANCE"])
  kind!: "PAYMENT" | "ADVANCE";

  @IsString()
  @MaxLength(64)
  id!: string;

  /** The key the reader gave a POSSIBLE_DUPLICATE row; a group call must carry one key on every target. */
  @IsOptional()
  @IsString()
  @MaxLength(300)
  groupKey?: string;
}

/** W-1491 P2: POST /payment-review/keep and /restore. The count cap is the page size, checked again by the writer. */
export class PaymentReviewMarkDto {
  @IsIn([...PAYMENT_REVIEW_CATEGORIES])
  category!: PaymentReviewCategory;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_FOLLOW_UP_PAGE)
  @ValidateNested({ each: true })
  @Type(() => PaymentReviewTargetDto)
  targets!: PaymentReviewTargetDto[];
}

/** W-1491 P2: POST /payment-review/flag (a note is required, checked by the writer) and /clear-flag. */
export class PaymentReviewFlagDto {
  @IsString()
  @MaxLength(64)
  paymentId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}
