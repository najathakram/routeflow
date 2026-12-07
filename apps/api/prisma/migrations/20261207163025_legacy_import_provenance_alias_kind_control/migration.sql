-- W-1437 PR-8: QuickBooks importer schema, additive only. No backfill, no unique change, no rewrite of any row.
--   "LegacySalesDocumentKind" += PAYMENT;  "LegacySalesLineKind" += TAX (nothing here uses the new values).
--   "LegacySalesDocument"."openingBatchId", "LegacySalesLine"."batchId", "LegacyImportIssue"."heldByBatchId": nullable, FK to
--     "LegacyImportBatch"("id") ON DELETE SET NULL (single-column: a composite SET NULL would null "tenantId").
--   "SourceItemAlias"."kind" (LegacySalesLineKind) and "unitLabel": nullable.
--   "LegacyImportBatch"."controlArTotal" DECIMAL(12,2) and "controlCustomerCount": nullable.
--
-- LOCK PROFILE: ADD COLUMN nullable with no default is metadata-only (brief ACCESS EXCLUSIVE per table). Each ADD FOREIGN KEY
-- takes SHARE ROW EXCLUSIVE on the child and the batch table and validates against all-NULL columns; each CREATE INDEX takes
-- SHARE and scans its table once. Writes to these staging tables wait until COMMIT; reads pass. Fails only on lock_timeout.
--
-- DEPLOY ORDER (L-184): fresh backup, migrate FIRST (prod-migrate.mjs, owner yes), schema-drift.mjs exit 0, merge SECOND.
-- RECOVERY: prisma migrate resolve --rolled-back 20261207163025_legacy_import_provenance_alias_kind_control (through
--   prod-migrate-resolve.mjs, with its own owner yes), then re-run at least 15 minutes later. NEVER --applied.
-- ROLLBACK (only on an SA ruling): DROP the three FKs, three indexes and the columns; the two enum values stay, harmless.

BEGIN;
SET LOCAL lock_timeout = '5s';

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

COMMIT;
