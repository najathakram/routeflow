import { Module } from "@nestjs/common";
import { SellingRestrictionsModule } from "../selling-restrictions/selling-restrictions.module";
import { EstimatesController } from "./estimates.controller";
import { EstimatesService } from "./estimates.service";
import { EstimatePdfService } from "./estimate-pdf.service";
import { EstimateSendEmailService } from "./estimate-send-email";
import { EmailModule } from "../email/email.module";
import { StorageModule } from "../storage/storage.module";
import { PrismaModule } from "../prisma/prisma.module";
import { EntitlementsModule } from "../billing/entitlements.module";
import { NumberingModule } from "../import/numbering.module";
import { RegulatedModule } from "../regulated/regulated.module";

@Module({
  imports: [
    // F-05 (#2093): the choke point every line-writing service calls before it writes.
    SellingRestrictionsModule,
    PrismaModule,
    EntitlementsModule,
    // B100/F16b: reserveNext("INVOICE", …) mints invoice numbers through the
    // shared NumberingService (used by convertToInvoice).
    NumberingModule,
    // B659: convertToInvoice writes the regulated SALE ledger rows in its transaction.
    RegulatedModule,
    // W-2474: the estimate email and its PDF letterhead.
    EmailModule,
    StorageModule,
  ],
  controllers: [EstimatesController],
  providers: [EstimatesService, EstimatePdfService, EstimateSendEmailService],
  exports: [EstimatesService],
})
export class EstimatesModule {}
