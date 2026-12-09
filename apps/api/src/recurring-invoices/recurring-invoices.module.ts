import { Module } from "@nestjs/common";
import { RecurringInvoicesController } from "./recurring-invoices.controller";
import { RecurringInvoicesService } from "./recurring-invoices.service";
import { PrismaModule } from "../prisma/prisma.module";
import { InvoicesModule } from "../invoices/invoices.module";
import { SellingRestrictionsModule } from "../selling-restrictions/selling-restrictions.module";
import { NotificationsModule } from "../notifications/notifications.module";
import { EntitlementsModule } from "../billing/entitlements.module";
import { OrdersModule } from "../orders/orders.module";

@Module({
  imports: [
    PrismaModule,
    InvoicesModule,
    EntitlementsModule,
    SellingRestrictionsModule,
    NotificationsModule,
    OrdersModule, // IF-1S.R PR 3: the recurring sale runs through the order engine
  ],
  controllers: [RecurringInvoicesController],
  providers: [RecurringInvoicesService],
})
export class RecurringInvoicesModule {}
