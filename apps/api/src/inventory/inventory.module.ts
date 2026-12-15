import { Module } from "@nestjs/common";
import { StockAlertsModule } from "../stock-alerts/stock-alerts.module";
// EntitlementsModule depends only on the global PrismaService — it supplies
// PlanFlagGuard for the forecasting handlers' @RequirePlanFlag("flag.forecasting") gate.
import { EntitlementsModule } from "../billing/entitlements.module";
// BillingModule exports AddonService, which the landed-cost routes' AddonGuard resolves from this scope.
import { BillingModule } from "../billing/billing.module";
import { EmailModule } from "../email/email.module";
import { StorageModule } from "../storage/storage.module";
import { InventoryService } from "./inventory.service";
import { InventoryController } from "./inventory.controller";
import { StockResetController } from "./stock-reset.controller";
import { StockResetApplyService } from "./stock-reset-apply";
import { StockResetService } from "./stock-reset.service";
import { InventoryMovementsExportService } from "./inventory-movements-export.service";
import { LowStockDigestService } from "./low-stock-digest.service";
import { PurchaseOrderPdfService } from "./purchase-order-pdf.service";
import { PurchaseOrderSendEmailService } from "./purchase-order-send-email";

@Module({
  imports: [StockAlertsModule, EntitlementsModule, BillingModule, EmailModule, StorageModule],
  controllers: [InventoryController, StockResetController],
  providers: [
    InventoryService,
    LowStockDigestService,
    InventoryMovementsExportService,
    PurchaseOrderPdfService,
    PurchaseOrderSendEmailService,
    StockResetService,
    StockResetApplyService,
  ],
  exports: [InventoryService],
})
export class InventoryModule {}
