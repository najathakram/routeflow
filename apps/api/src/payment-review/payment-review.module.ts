import { Module } from "@nestjs/common";
import { PaymentReviewController } from "./payment-review.controller";

/** W-1491: the payment review reader and, since P2, its writer (Keep, Bring back, flags) and routes (PrismaModule is global). */
@Module({ controllers: [PaymentReviewController] })
export class PaymentReviewModule {}
