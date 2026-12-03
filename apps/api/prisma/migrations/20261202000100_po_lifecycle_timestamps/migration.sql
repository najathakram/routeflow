-- W-1477 S2b (backlog row 11), Sitting 3, folder 2 of 2: "PurchaseOrder"."sentAt", "closedAt", "cancelledAt".
-- Three additive nullable columns: no default, no backfill, no index. Each is stamped by its own transition (send, close,
-- cancel) from the day the code ships; a null on every existing row means "not recorded", and the detail page shows nothing.
--
-- LOCK PROFILE: ADD COLUMN without a default is a catalog-only change (no table rewrite, no scan); it takes a brief
-- ACCESS EXCLUSIVE lock on "PurchaseOrder", held to COMMIT, and fails only on lock_timeout.
--
-- DEPLOY ORDER (L-184): migrate FIRST, merge SECOND. The client that knows the columns must never meet a database without them.
--
-- RECOVERY: prisma migrate resolve --rolled-back 20261202000100_po_lifecycle_timestamps (through
--   prod-migrate-resolve.mjs, with its own owner yes), then the step again at least 15 minutes later. NEVER --applied.
--
-- ROLLBACK (only on an SA ruling): ALTER TABLE "PurchaseOrder" DROP COLUMN "sentAt", DROP COLUMN "closedAt",
--   DROP COLUMN "cancelledAt"; after the code that reads them is gone.

BEGIN;
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "PurchaseOrder" ADD COLUMN "sentAt" TIMESTAMP(3),
ADD COLUMN "closedAt" TIMESTAMP(3),
ADD COLUMN "cancelledAt" TIMESTAMP(3);

COMMIT;
