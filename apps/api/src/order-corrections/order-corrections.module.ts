import { Module } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { configuration } from "../config/configuration";
import { PrismaModule } from "../prisma/prisma.module";
import { CommonModule } from "../common/common.module";
import { TenantModule } from "../tenant/tenant.module";
import { AuditModule } from "../audit/audit.module";
import { FeatureConfigModule } from "../billing/feature-config.module";
import { OrdersModule } from "../orders/orders.module";
import { InvoicesModule } from "../invoices/invoices.module";
import { GatewaysModule } from "../gateways/gateways.module";
import { OrderCorrectionsService } from "./order-corrections.service";

/**
 * B1659 owner-decided corrections: the script-only Nest module (shape of `catalog-copy.module.ts`). It carries what the
 * app's own order-edit and invoice-void services need to run outside HTTP and nothing else: no AppModule, no
 * ScheduleModule, no queue, no throttler, and no mail or push transport of its own (`order-corrections.module.spec.ts`
 * pins the graph). The runner opens it with `NestFactory.createApplicationContext`: no HTTP, no websocket server.
 */
@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, load: [configuration] }),
    PrismaModule,
    CommonModule,
    TenantModule,
    AuditModule,
    FeatureConfigModule,
    OrdersModule,
    InvoicesModule,
    GatewaysModule,
  ],
  providers: [OrderCorrectionsService],
  exports: [OrderCorrectionsService],
})
export class OrderCorrectionsModule {}
