import { Module } from "@nestjs/common";
import { APP_INTERCEPTOR } from "@nestjs/core";
import { CreditWatchInterceptor } from "./credit-watch-response";
import { OrdersService } from "./orders.service";
import { InvoiceSaleEditor } from "../invoices/correction/invoice-line-to-order-edit";
import { InvoiceSaleVoider } from "../invoices/correction/void-sale";
import { InvoiceSaleDeleter } from "../invoices/delete-cancels-sale";
import { InvoiceVoidSaleController } from "../invoices/correction/void-sale.controller";
import { InvoiceIssueSaleController } from "./invoice-issue-sale.controller";
import { ChangeRequestsService } from "./change-requests.service";
import { OrdersController } from "./orders.controller";
import { AuthModule } from "../auth/auth.module";
import { GatewaysModule } from "../gateways/gateways.module";
import { NotificationsModule } from "../notifications/notifications.module";
import { InvoicesModule } from "../invoices/invoices.module";
import { SystemConfigModule } from "../system-config/system-config.module";
import { InventoryModule } from "../inventory/inventory.module";
import { AuthorizationsModule } from "../authorizations/authorizations.module";
import { PromotionsModule } from "../promotions/promotions.module";
import { MessagingModule } from "../messaging/messaging.module";
import { CreditNotesModule } from "../credit-notes/credit-notes.module";
import { CommissionsModule } from "../sales-agents/commissions.module";
// OrdersService flag-gates assertWithinCreditLimit's exposure check on
// flag.credit_limits (WP3). EntitlementsModule depends only on the global
// PrismaService, so importing it here pulls in no Stripe/cron/controllers.
import { EntitlementsModule } from "../billing/entitlements.module";
// B65 (REG-B65): deleteOrder's per-invoice teardown needs RegulatedLedgerService
// to reverse ledger entries, exactly like the two sibling teardown paths
// (InvoicesService.voidInvoiceInTx, InvoicesService.deleteInvoice) already do.
// RegulatedModule imports Storage/Audit/Billing only — no cycle with OrdersModule.
import { RegulatedModule } from "../regulated/regulated.module";
// Lane R: OrdersService is the first consumer of the selling-restrictions choke point. The module
// imports only ProductLabelsModule (+ the global PrismaService) — no cycle with OrdersModule.
import { SellingRestrictionsModule } from "../selling-restrictions/selling-restrictions.module";
// #2094: OrdersService takes a return inside an order create/edit via InlineReturnsService. The
// returns module imports nothing from orders, so there is no cycle.
import { ReturnsModule } from "../returns/returns.module";
// WS9: PolicyModule imports nothing (PrismaModule is global) — no cycle with OrdersModule.
import { PolicyModule } from "../policy/policy.module";
import { PolicyOversellReader } from "./policy-oversell-reader";
import { StockAvailabilityService } from "./stock-availability.service";
import { BuyerBackorderViewResolver } from "./buyer-backorder-view";
// SA-655: staff counter sales (POST /orders/counter-sale). Dark until a tenant's fulfilment capability offers a counter.
import { CounterSaleController } from "./counter-sale/counter-sale.controller";
import { CounterSaleService } from "./counter-sale/counter-sale.service";
import { CounterSaleTodayService } from "./counter-sale/counter-sale-today.service";
// SA-750r3: counter day close + Z report (separate controller: the counter-sale controller's constructor is pinned by its specs).
import { CounterDayCloseController } from "./counter-sale/day-close/day-close.controller";
import { CounterDayCloseService } from "./counter-sale/day-close/day-close.service";
import { CounterDrawerController } from "./counter-sale/drawer/counter-drawer.controller";
import { CounterDrawerService } from "./counter-sale/drawer/counter-drawer.service";
import { EmailModule } from "../email/email.module";
// SA-748: parked counter sales (POST|GET /orders/counter-sale/parked, .../:id/resume, DELETE .../:id) + the hourly sweep.
import { CounterParkController } from "./counter-sale/counter-park.controller";
import { CounterParkService } from "./counter-sale/counter-park.service";
import { CounterParkSweepService } from "./counter-sale/counter-park.sweep";
import { QuickKeysService } from "./counter-sale/quick-keys.service";
import { CounterSaleVoidController } from "./counter-sale/counter-sale-void.controller";
import { CounterSaleVoidService } from "./counter-sale/counter-sale-void.service";
import { CustomersModule } from "../customers/customers.module";
import { BillingModule } from "../billing/billing.module";
import { WalkInCustomerService } from "./counter-sale/walk-in-customer";
// Pickup mode: POST /orders/:id/pickup-complete hands an order-ahead PICKUP order over at the till.
import { PickupCompleteController } from "./counter-sale/pickup-complete.controller";
import { PickupCompleteService } from "./counter-sale/pickup-complete.service";
import {
  DefaultFulfilmentCapabilityReader,
  FULFILMENT_CAPABILITY_READER,
} from "./counter-sale/fulfilment-capability-reader";
// W-1043: POST /orders/:id/ready-for-pickup (the staff "Ready for pickup" button; awaits the one email).
import { ReadyForPickupController } from "./ready-for-pickup.controller";
import { ReadyForPickupService } from "./ready-for-pickup.service";
import { OrderBatchShipService } from "./order-batch-ship";
import { PackingSlipService } from "./packing-slip.service";
import { StorageModule } from "../storage/storage.module";

@Module({
  imports: [
    AuthModule,
    GatewaysModule,
    NotificationsModule,
    InvoicesModule,
    SystemConfigModule,
    InventoryModule,
    AuthorizationsModule,
    PromotionsModule,
    MessagingModule,
    CreditNotesModule,
    CommissionsModule,
    EntitlementsModule,
    RegulatedModule,
    SellingRestrictionsModule,
    ReturnsModule,
    PolicyModule,
    // WalkInCustomerService restores a removed walk-in through CustomersService.restoreCustomer.
    CustomersModule,
    // DefaultFulfilmentCapabilityReader needs AddonService (FeatureConfigService is global, and
    // FeatureOverrideService comes from EntitlementsModule). BillingModule never reaches OrdersModule: no cycle.
    BillingModule,
    StorageModule,
    // CounterDayCloseService sends the Z report through EmailService.
    EmailModule,
  ],
  controllers: [
    OrdersController,
    CounterSaleController,
    CounterSaleVoidController,
    InvoiceVoidSaleController,
    InvoiceIssueSaleController, // W-2627: issue a saved invoice-first draft
    CounterParkController,
    CounterDayCloseController,
    CounterDrawerController,
    PickupCompleteController,
    ReadyForPickupController,
  ],
  providers: [
    { provide: APP_INTERCEPTOR, useClass: CreditWatchInterceptor }, // W-1963 C2: the over-limit `credit` block, office staff only
    OrdersService,
    // IF-1S PR 3: an invoice-led sale's line edit from PATCH /invoices/:id becomes one order edit (attaches to InvoicesService).
    InvoiceSaleEditor,
    InvoiceSaleVoider, // IF-1S.5: void sale (its controller is InvoiceVoidSaleController)
    InvoiceSaleDeleter, // W-2883: deleting a deliver-later draft cancels its sale (attaches to InvoicesService)
    ChangeRequestsService,
    PolicyOversellReader,
    StockAvailabilityService,
    BuyerBackorderViewResolver,
    CounterSaleService,
    CounterSaleTodayService,
    CounterDayCloseService,
    CounterDrawerService,
    CounterParkService,
    CounterParkSweepService,
    QuickKeysService,
    CounterSaleVoidService,
    PickupCompleteService,
    ReadyForPickupService,
    WalkInCustomerService,
    { provide: FULFILMENT_CAPABILITY_READER, useClass: DefaultFulfilmentCapabilityReader },
    OrderBatchShipService,
    PackingSlipService,
  ],
  exports: [OrdersService, ChangeRequestsService, PolicyOversellReader, BuyerBackorderViewResolver],
})
export class OrdersModule {}
