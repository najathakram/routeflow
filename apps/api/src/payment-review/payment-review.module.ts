import { Module } from "@nestjs/common";
import { CustomersModule } from "../customers/customers.module";
import { PaymentMatchService } from "./payment-match";
import { PaymentReviewController } from "./payment-review.controller";

/**
 * W-1491: the payment review reader and its routes (PrismaModule is global). P3 adds the bulk match, which calls the
 * customer-apply door through CustomersModule (no cycle: customers never imports this module).
 */
@Module({
  imports: [CustomersModule],
  controllers: [PaymentReviewController],
  providers: [PaymentMatchService],
})
export class PaymentReviewModule {}
