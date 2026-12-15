import { Module } from "@nestjs/common";
import { EmailModule } from "../email/email.module";
import { RefundsController } from "./refunds.controller";
import { RefundsService } from "./refunds.service";

/** SA-1552 PR3a: the routes that pay a customer's credit out as money. */
@Module({
  imports: [EmailModule],
  controllers: [RefundsController],
  providers: [RefundsService],
})
export class RefundsModule {}
