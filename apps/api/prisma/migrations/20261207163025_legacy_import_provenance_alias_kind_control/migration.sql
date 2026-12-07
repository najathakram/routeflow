-- AlterEnum
ALTER TYPE "LegacySalesDocumentKind" ADD VALUE 'PAYMENT';

-- AlterEnum
ALTER TYPE "LegacySalesLineKind" ADD VALUE 'TAX';

-- AlterTable
ALTER TABLE "LegacyImportBatch" ADD COLUMN     "controlArTotal" DECIMAL(12,2),
ADD COLUMN     "controlCustomerCount" INTEGER;

-- AlterTable
ALTER TABLE "LegacyImportIssue" ADD COLUMN     "heldByBatchId" TEXT;

-- AlterTable
ALTER TABLE "LegacySalesDocument" ADD COLUMN     "openingBatchId" TEXT;

-- AlterTable
ALTER TABLE "LegacySalesLine" ADD COLUMN     "batchId" TEXT;

-- AlterTable
ALTER TABLE "SourceItemAlias" ADD COLUMN     "kind" "LegacySalesLineKind",
ADD COLUMN     "unitLabel" TEXT;

-- CreateIndex
CREATE INDEX "LegacyImportIssue_heldByBatchId_idx" ON "LegacyImportIssue"("heldByBatchId");

-- CreateIndex
CREATE INDEX "LegacySalesDocument_openingBatchId_idx" ON "LegacySalesDocument"("openingBatchId");

-- CreateIndex
CREATE INDEX "LegacySalesLine_batchId_idx" ON "LegacySalesLine"("batchId");

-- AddForeignKey
ALTER TABLE "LegacySalesDocument" ADD CONSTRAINT "LegacySalesDocument_openingBatchId_fkey" FOREIGN KEY ("openingBatchId") REFERENCES "LegacyImportBatch"("id") ON DELETE SET NULL ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "LegacySalesLine" ADD CONSTRAINT "LegacySalesLine_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "LegacyImportBatch"("id") ON DELETE SET NULL ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "LegacyImportIssue" ADD CONSTRAINT "LegacyImportIssue_heldByBatchId_fkey" FOREIGN KEY ("heldByBatchId") REFERENCES "LegacyImportBatch"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
