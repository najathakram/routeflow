-- W-1477 S2b (backlog row 11), Sitting 3, folder 1 of 2: "PurchaseOrderStatus" += CANCELLED.
-- Nothing else is in this folder. A value added in a transaction cannot be used in it, and nothing here uses it.
-- No CHECK or index names the new value.
--
-- LOCK PROFILE: a lock on the enum type only, no table, no DML blocked. Fails only on lock_timeout.
--
-- DEPLOY ORDER (L-184): migrate FIRST, merge SECOND, with folder 2 of this sitting.
--
-- RECOVERY: prisma migrate resolve --rolled-back 20261202000000_po_status_cancelled (through
--   prod-migrate-resolve.mjs, with its own owner yes), then the step again at least 15 minutes later. NEVER --applied.
--
-- ROLLBACK (only on an SA ruling): none. An enum value cannot be dropped; it stays, harmless.

BEGIN;
SET LOCAL lock_timeout = '5s';

-- AlterEnum
ALTER TYPE "PurchaseOrderStatus" ADD VALUE 'CANCELLED';

COMMIT;
