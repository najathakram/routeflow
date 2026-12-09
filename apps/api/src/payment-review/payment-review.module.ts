import { Module } from "@nestjs/common";
import { PaymentReviewController } from "./payment-review.controller";

/** W-1491 PR-1: the payment review reader and its one GET (PrismaModule is global). No writer, no dismissals yet. */
@Module({ controllers: [PaymentReviewController] })
export class PaymentReviewModule {}
