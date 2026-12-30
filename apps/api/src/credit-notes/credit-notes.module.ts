import { Module } from "@nestjs/common";
import { CreditNotesController } from "./credit-notes.controller";
import { CreditNotesService } from "./credit-notes.service";
import { CreditNoteReissueService } from "./credit-note-reissue.service";
import { PrismaModule } from "../prisma/prisma.module";
import { GatewaysModule } from "../gateways/gateways.module";
import { RegulatedModule } from "../regulated/regulated.module";
import { CommissionsModule } from "../sales-agents/commissions.module";
import { NumberingModule } from "../import/numbering.module";
import { EntitlementsModule } from "../billing/entitlements.module";
import { EmailModule } from "../email/email.module";
import { StorageModule } from "../storage/storage.module";
import { CreditMemoPaperService } from "./credit-memo-paper.service";

@Module({
  imports: [
    PrismaModule,
    GatewaysModule,
    RegulatedModule,
    CommissionsModule,
    // REG-B267/cause-ruling.md §2 D2: reserveNext("CREDIT_NOTE", …) mints credit
    // note numbers through the shared NumberingService.
    NumberingModule,
    EntitlementsModule,
    // W-3658: the credit memo email and its PDF letterhead (logo).
    EmailModule,
    StorageModule,
  ],
  controllers: [CreditNotesController],
  providers: [CreditNotesService, CreditNoteReissueService, CreditMemoPaperService],
  exports: [CreditNotesService],
})
export class CreditNotesModule {}
