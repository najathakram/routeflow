import { BullModule } from "@nestjs/bull";
import { Module } from "@nestjs/common";
import { PrismaModule } from "../prisma/prisma.module";
import { LegacyBatchService } from "./stage/legacy-batch.service";
import { LegacyImportController } from "./stage/legacy-import.controller";
import { LEGACY_IMPORT_QUEUE } from "./stage/stage-constants";
import { StageJobService } from "./stage/stage-job.service";
import { StageProcessor } from "./stage/stage-processor";
import { StageRunner } from "./stage/stage-runner";
import { StageWriter } from "./stage/stage-writer";

/**
 * W-1437 A3: history-import staging (SA-1295 stage 1). StorageService and TenantContextService come from their global
 * modules, as they do for the product import.
 */
@Module({
  imports: [BullModule.registerQueue({ name: LEGACY_IMPORT_QUEUE }), PrismaModule],
  controllers: [LegacyImportController],
  providers: [LegacyBatchService, StageJobService, StageRunner, StageProcessor, StageWriter],
})
export class LegacyImportModule {}
