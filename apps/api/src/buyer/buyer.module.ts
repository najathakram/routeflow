import { Module } from "@nestjs/common";
import { JwtModule } from "@nestjs/jwt";
import { PassportModule } from "@nestjs/passport";
import { BullModule } from "@nestjs/bull";
import { ConfigModule, ConfigService } from "@nestjs/config";
import { Reflector } from "@nestjs/core";
import { AppConfig } from "../config/configuration";
import { EmailModule } from "../email/email.module";
// #2309 (SA-418 §7): deleteAccount() calls AppleOAuthService.revokeForBuyer — no
// circular dependency (AuthModule never imports BuyerModule).
import { AuthModule } from "../auth/auth.module";
import { TenantModule } from "../tenant/tenant.module";
import { OrdersModule } from "../orders/orders.module";
import { EntitlementsModule } from "../billing/entitlements.module";
import { InvoicesModule } from "../invoices/invoices.module";
import { CustomersModule } from "../customers/customers.module";
import { ProductsModule } from "../products/products.module";
import { PromotionsModule } from "../promotions/promotions.module";
import { OrderTemplatesModule } from "../order-templates/order-templates.module";
import { StorageModule } from "../storage/storage.module";
import { AuthorizationsModule } from "../authorizations/authorizations.module";
import { StockAlertsModule } from "../stock-alerts/stock-alerts.module";
import { SellingRestrictionsModule } from "../selling-restrictions/selling-restrictions.module";
import { SystemConfigModule } from "../system-config/system-config.module";
import { GatewaysModule } from "../gateways/gateways.module";

import { BuyerAuthController } from "./buyer-auth.controller";
import { BuyerController } from "./buyer.controller";
import { BuyerCapabilitiesController } from "./buyer-capabilities.controller";
import { BuyerQuoteController } from "./buyer-quote.controller";
import { BuyerAdminController, CustomerLinksAdminController } from "./buyer-admin.controller";
import { BuyerMergeController } from "./buyer-merge.controller";
import { BuyerAdminMergeController } from "./buyer-admin-merge.controller";

import { BuyerAuthService } from "./buyer-auth.service";
import { BUYER_ACCOUNT_MAIL_QUEUE } from "../common/address-request-queue";
import { BuyerAccountMailProcessor } from "./buyer-account-mail.processor";
import { BuyerHandoffService } from "./buyer-handoff.service";
import { HandoffCodeService } from "../auth/handoff/handoff-code.service";
import { BuyerService } from "./buyer.service";
import { BuyerAdminService } from "./buyer-admin.service";
import { BuyerMergeService } from "./buyer-merge.service";
import { BuyerCatalogService } from "./buyer-catalog.service";
import { BuyerDashboardService } from "./buyer-dashboard.service";
import { RegulatedVisibilityService } from "./regulated-visibility.service";
import { ReplenishmentService } from "./replenishment.service";
import { ShelfService } from "./shelf.service";
import { StatementService } from "./statement.service";
import { StatementPdfService } from "./statement-pdf.service";

import { BuyerJwtStrategy } from "./strategies/buyer-jwt.strategy";
import { BuyerJwtAuthGuard } from "./guards/buyer-jwt-auth.guard";
import { BuyerSellerContextGuard } from "./guards/buyer-seller-context.guard";
import { BuyerTenantInterceptor } from "./buyer-tenant.interceptor";
import { PaymentRequestsModule } from "../payment-requests/payment-requests.module";
import { MessagingModule } from "../messaging/messaging.module";
import { BuyerPaymentsController } from "../payment-requests/buyer-payments.controller";

@Module({
  imports: [
    PassportModule,
    BullModule.registerQueue({ name: BUYER_ACCOUNT_MAIL_QUEUE }),
    EmailModule,
    AuthModule,
    TenantModule,
    OrdersModule,
    EntitlementsModule,
    InvoicesModule,
    CustomersModule,
    ProductsModule,
    PromotionsModule,
    OrderTemplatesModule,
    StorageModule,
    AuthorizationsModule,
    StockAlertsModule,
    SellingRestrictionsModule,
    SystemConfigModule,
    GatewaysModule,
    PaymentRequestsModule,
    MessagingModule, // SA-1063: StaffOrderEmailService for BuyerController
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (configService: ConfigService<AppConfig>) => ({
        secret: configService.get<AppConfig["jwt"]>("jwt")?.secret,
        signOptions: {
          expiresIn: configService.get<AppConfig["jwt"]>("jwt")?.expiresIn as any,
        },
      }),
    }),
  ],
  controllers: [
    BuyerAuthController,
    BuyerController,
    // Business profiles 1B: GET /buyer/capabilities (kept out of BuyerController's constructor).
    BuyerCapabilitiesController,
    BuyerQuoteController,
    BuyerAdminController,
    CustomerLinksAdminController,
    BuyerMergeController,
    BuyerAdminMergeController,
    // Rides this module's guards/interceptor; its service lives in PaymentRequestsModule.
    BuyerPaymentsController,
  ],
  providers: [
    Reflector,
    BuyerAuthService,
    BuyerAccountMailProcessor,
    // #2653 in-app sign-in handoff (buyer realm); HandoffCodeService is stateless.
    HandoffCodeService,
    BuyerHandoffService,
    BuyerService,
    BuyerAdminService,
    BuyerMergeService,
    BuyerCatalogService,
    BuyerDashboardService,
    RegulatedVisibilityService,
    ReplenishmentService,
    ShelfService,
    StatementService,
    StatementPdfService,
    BuyerJwtStrategy,
    BuyerJwtAuthGuard,
    BuyerSellerContextGuard,
    BuyerTenantInterceptor,
  ],
  exports: [BuyerAuthService, BuyerService, BuyerJwtAuthGuard, BuyerSellerContextGuard],
})
export class BuyerModule {}
