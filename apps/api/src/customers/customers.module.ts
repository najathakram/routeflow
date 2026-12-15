import { Module } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { CustomersController } from "./customers.controller";
import { CustomersService } from "./customers.service";
import { CustomerAddressStateController } from "./customer-address-state.controller";
import { CustomerAddressStateService } from "./customer-address-state.service";
import { CustomerPriceHistoryController } from "./customer-price-history.controller";
import { CustomerPriceHistoryService } from "./customer-price-history.service";
import { CustomerOrderSuggestionsController } from "./customer-order-suggestions.controller";
import { CustomerOrderSuggestionsService } from "./customer-order-suggestions.service";
import { AuthModule } from "../auth/auth.module";
import { StorageModule } from "../storage/storage.module";
// CustomersService reads the CUSTOMERS meter + published catalog for the
// customer soft-cap gate in create(). EntitlementsModule depends only on the
// global PrismaService, so importing it here pulls in no Stripe/cron/controllers.
import { EntitlementsModule } from "../billing/entitlements.module";
import { CommissionsModule } from "../sales-agents/commissions.module";
// Statement builders live in buyer/ (P5-15), but BuyerModule imports THIS
// module — importing it back would be a cycle. Both services are stateless
// (Prisma + Storage only), so they're registered here directly for the
// operator statement endpoints.
import { StatementService } from "../buyer/statement.service";
import { StatementPdfService } from "../buyer/statement-pdf.service";
import { CustomerStatementEmailService } from "./customer-statement-email";
// The bulk purge paths hard-delete invoices, and the regulated-sales ledger is
// append-only with no FK to Invoice — so they must reverse a destroyed invoice's
// entries first, exactly as invoices.service's voidInvoiceInTx/deleteInvoice and
// orders.service's deleteOrder (B65) already do.
import { RegulatedModule } from "../regulated/regulated.module";
// Portal invites need to actually send an email (see sendPortalInvite in
// customers.service.ts) — EmailModule has no imports of its own (see
// email.module.ts), so it cannot be the tail of a cycle back here; a prior
// comment claiming a circular-module issue was mistaken.
import { EmailModule } from "../email/email.module";
// "Usually buys" / "Order again" never suggest a banned product: the same read-only choke-point check
// the order save runs (the engine behind checkLinesSellable).
import { SellingRestrictionsModule } from "../selling-restrictions/selling-restrictions.module";
import { SystemConfigModule } from "../system-config/system-config.module";
import { PolicyModule } from "../policy/policy.module";
import { StatementViewService } from "./statement-view";
import { CollectionsModule } from "../collections/collections.module";

@Module({
  imports: [
    AuthModule,
    ConfigModule,
    StorageModule,
    EntitlementsModule,
    CommissionsModule,
    RegulatedModule,
    EmailModule,
    SellingRestrictionsModule,
    // W-1475 S4a: StatementPdfService reads the remittance tab for the "How to pay" rows. SystemConfigModule imports
    // only Prisma, Config and EmailModule, none of which import this module back.
    SystemConfigModule,
    // W-1475 PR-A: StatementViewService resolves `invoicing.statementGrouping`. PolicyModule imports nothing back.
    PolicyModule,
    // W-1986: a delivered statement email is logged as a contact. CollectionsModule imports only PolicyModule.
    CollectionsModule,
  ],
  controllers: [
    CustomersController,
    CustomerPriceHistoryController,
    CustomerOrderSuggestionsController,
    CustomerAddressStateController,
  ],
  providers: [
    CustomersService,
    CustomerPriceHistoryService,
    CustomerOrderSuggestionsService,
    StatementService,
    StatementPdfService,
    CustomerStatementEmailService,
    StatementViewService,
    CustomerAddressStateService,
  ],
  exports: [CustomersService],
})
export class CustomersModule {}
