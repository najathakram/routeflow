-- W-1437 PR-8: QuickBooks importer schema, additive only. No backfill, no unique change, no rewrite of any row.
--   "LegacySalesDocumentKind" += PAYMENT;  "LegacySalesLineKind" += TAX (nothing here uses the new values).
--   "LegacySalesDocument"."openingBatchId", "LegacySalesLine"."batchId", "LegacyImportIssue"."heldByBatchId": nullable, composite FK
--     ("tenantId", col) -> "LegacyImportBatch"("tenantId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY
--     DEFERRED (lead amendment 12-07, R-2578; SA ruling-pr8-line-fk). The three FKs are checked at COMMIT: a batch hard delete
--     succeeds when every pointer to it is gone by commit (its own cascaded rows included) and is refused while a row outside
--     its cascade still points at it; no silent unlink, no cross-tenant pointer. The target is the existing unique
--     "LegacyImportBatch_tenantId_id_key"; MATCH SIMPLE, so a NULL column is not checked. Prisma and db:drift cannot see
--     DEFERRABLE, so the deferral is pinned by import-history-guard.pin.spec.ts, sitting-s1295-1-check.mjs and DB-10.
--   "SourceItemAlias"."kind" (LegacySalesLineKind) and "unitLabel": nullable.
--   "LegacyImportBatch"."controlArTotal" DECIMAL(12,2) and "controlCustomerCount": nullable.
--
-- LOCK PROFILE: one transaction; ACCESS EXCLUSIVE is held on all five tables ("LegacyImportBatch", "LegacyImportIssue",
-- "LegacySalesDocument", "LegacySalesLine", "SourceItemAlias") from the first ALTER on each until COMMIT, so reads wait too, not
-- only writes. The ADD COLUMNs are metadata-only; the cost is the three CREATE INDEX builds and the three FK validations, each a
-- single scan. Measured by reviewer R-2579 on PG16: the index builds took 63-557 ms on 80k, 240k and 20k rows. Fails only on
-- lock_timeout (5s).
--
-- DEPLOY ORDER (L-184): fresh backup, migrate FIRST (prod-migrate.mjs, owner yes), schema-drift.mjs exit 0, merge SECOND.
-- RECOVERY: prisma migrate resolve --rolled-back 20261207163025_legacy_import_provenance_alias_kind_control (through
--   prod-migrate-resolve.mjs, with its own owner yes), then re-run at least 15 minutes later. NEVER --applied.
-- ROLLBACK (only on an SA ruling): DROP the NaN CHECK, the three FKs, three indexes and the columns; the two enum values stay, harmless.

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
ALTER TABLE "LegacySalesDocument" ADD CONSTRAINT "LegacySalesDocument_tenantId_openingBatchId_fkey" FOREIGN KEY ("tenantId", "openingBatchId") REFERENCES "LegacyImportBatch"("tenantId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED;

-- AddForeignKey
ALTER TABLE "LegacySalesLine" ADD CONSTRAINT "LegacySalesLine_tenantId_batchId_fkey" FOREIGN KEY ("tenantId", "batchId") REFERENCES "LegacyImportBatch"("tenantId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED;

-- AddForeignKey
ALTER TABLE "LegacyImportIssue" ADD CONSTRAINT "LegacyImportIssue_tenantId_heldByBatchId_fkey" FOREIGN KEY ("tenantId", "heldByBatchId") REFERENCES "LegacyImportBatch"("tenantId", "id") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED;

-- SA-816 (d)1: the NaN backstop on the new NUMERIC column. The column is new and all NULL, so VALIDATE scans nothing of note.
ALTER TABLE "LegacyImportBatch" ADD CONSTRAINT "LegacyImportBatch_controlArTotal_not_nan" CHECK ("controlArTotal" <> 'NaN'::numeric) NOT VALID;
ALTER TABLE "LegacyImportBatch" VALIDATE CONSTRAINT "LegacyImportBatch_controlArTotal_not_nan";

COMMIT;
