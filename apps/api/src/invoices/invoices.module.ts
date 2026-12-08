import { Module } from "@nestjs/common";
import { SellingRestrictionsModule } from "../selling-restrictions/selling-restrictions.module";
import { InvoicesController } from "./invoices.controller";
import { InvoicesService } from "./invoices.service";
import { OverdueSweepService } from "./overdue-sweep.service";
import { DueAlertService } from "./due-alert.service";
import { OutOfStepReportJob } from "./out-of-step-report.job";
import { PaymentKeyStatusController } from "./payment-key-status.controller";
import { PaymentKeyStatusService } from "./payment-key-status.service";
import { PaymentAllocationController } from "./payment-allocation.controller";
import { PaymentAllocationService } from "./payment-allocation.service";
import { InvoicePdfService } from "./invoice-pdf.service";
import { PrismaModule } from "../prisma/prisma.module";
import { GatewaysModule } from "../gateways/gateways.module";
import { StorageModule } from "../storage/storage.module";
import { EmailModule } from "../email/email.module";
import { SystemConfigModule } from "../system-config/system-config.module";
import { RegulatedModule } from "../regulated/regulated.module";
import { AuthorizationsModule } from "../authorizations/authorizations.module";
import { CreditNotesModule } from "../credit-notes/credit-notes.module";
import { MessagingModule } from "../messaging/messaging.module";
import { EntitlementsModule } from "../billing/entitlements.module";
import { CommissionsModule } from "../sales-agents/commissions.module";
import { NumberingModule } from "../import/numbering.module";
import { PolicyModule } from "../policy/policy.module";

import { UpdateFromOrderService } from "./update-from-order";
import { InvoiceCustomerMove } from "./invoice-customer-move";
@Module({
  imports: [
    // F-05 (#2093): the choke point every line-writing service calls before it writes.
    SellingRestrictionsModule,
    PrismaModule,
    GatewaysModule,
    StorageModule,
    EmailModule,
    SystemConfigModule,
    RegulatedModule,
    AuthorizationsModule,
    CreditNotesModule,
    MessagingModule,
    EntitlementsModule,
    CommissionsModule,
    // B100/F16b: reserveNext("INVOICE", …) mints invoice numbers through the
    // shared NumberingService.
    NumberingModule,
    PolicyModule, // W-1474 R3: the payment-method list for the staff forms
  ],
  // Order matters (W-1869): InvoicesController's `GET payments/:paymentId` would take `GET payments/methods`
  // as an id, so every controller with a literal `payments/<word>` route is registered before it.
  controllers: [PaymentAllocationController, PaymentKeyStatusController, InvoicesController],
  providers: [
    InvoicesService,
    InvoicePdfService,
    OverdueSweepService,
    DueAlertService, // W-1489: daily staff digest of invoices coming due or late (dark until a tenant picks a cadence)
    OutOfStepReportJob,
    PaymentKeyStatusService,
    PaymentAllocationService,
    UpdateFromOrderService,
    InvoiceCustomerMove, // W-1850: POST /invoices/:id/change-customer
  ],
  exports: [InvoicesService, InvoicePdfService, UpdateFromOrderService],
})
export class InvoicesModule {}
