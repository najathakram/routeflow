-- B1458 (W-1447 PR-A, SA-1536 #4): "ReturnItem"."neverBilledQty", the never-billed pieces of a STANDARD return item, frozen
-- at receive. One additive nullable column: no default, no backfill, no index. A null on every existing row means "all billed",
-- which is what master already does, so no old return moves.
--
-- LOCK PROFILE: ADD COLUMN without a default is a catalog-only change (no table rewrite); it takes a brief ACCESS EXCLUSIVE
-- lock on "ReturnItem" and fails only on lock_timeout.
--
-- DEPLOY ORDER (L-184): migrate FIRST, merge SECOND. The client that knows the column must never meet a database without it.
--
-- RECOVERY: prisma migrate resolve --rolled-back 20261129000000_return_item_never_billed_qty (through
--   prod-migrate-resolve.mjs, with its own owner yes), then the step again at least 15 minutes later. NEVER --applied.
--
-- ROLLBACK (only on an SA ruling): ALTER TABLE "ReturnItem" DROP COLUMN "neverBilledQty"; after the code that reads it is gone.

BEGIN;
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "ReturnItem" ADD COLUMN "neverBilledQty" DECIMAL(10,3);

COMMIT;
