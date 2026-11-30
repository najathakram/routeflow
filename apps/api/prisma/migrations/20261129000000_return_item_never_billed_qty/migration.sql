-- B1458 (W-1447 PR-A, SA-1536 #4): "ReturnItem"."neverBilledQty", the never-billed pieces of a STANDARD return item, frozen
-- at receive. One additive nullable column: no default, no backfill, no index. A null on every existing row means "all billed",
-- which is what master already does, so no old return moves.
--
-- CHECKS (SA-B CONF 7253541476 LOW, the house pattern SA-816 (d)1): "ReturnItem_neverBilledQty_not_nan" and
-- "ReturnItem_neverBilledQty_range" (null, or 0 <= neverBilledQty <= qty). Both NOT VALID: the column is new and all null,
-- so no row can fail, and NOT VALID skips the scan under this folder's ACCESS EXCLUSIVE lock (SA-1341 A1). New and updated
-- rows are enforced at once; a VALIDATE may follow in its own folder at a later sitting, or never.
--
-- LOCK PROFILE: ADD COLUMN without a default and ADD CONSTRAINT ... NOT VALID are catalog-only changes (no table rewrite, no
-- scan); they take a brief ACCESS EXCLUSIVE lock on "ReturnItem", held to COMMIT, and fail only on lock_timeout.
--
-- DEPLOY ORDER (L-184): migrate FIRST, merge SECOND. The client that knows the column must never meet a database without it.
--
-- RECOVERY: prisma migrate resolve --rolled-back 20261129000000_return_item_never_billed_qty (through
--   prod-migrate-resolve.mjs, with its own owner yes), then the step again at least 15 minutes later. NEVER --applied.
--
-- ROLLBACK (only on an SA ruling): ALTER TABLE "ReturnItem" DROP COLUMN "neverBilledQty" (which drops both CHECKs with it);
--   after the code that reads it is gone.

BEGIN;
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "ReturnItem" ADD COLUMN "neverBilledQty" DECIMAL(10,3);

-- reason: a new, all-null column; NOT VALID skips the scan, new rows are checked at once (SA-B 7253541476).
ALTER TABLE "ReturnItem"
  ADD CONSTRAINT "ReturnItem_neverBilledQty_not_nan" CHECK ("neverBilledQty" <> 'NaN'::numeric) NOT VALID,
  ADD CONSTRAINT "ReturnItem_neverBilledQty_range"
    CHECK ("neverBilledQty" IS NULL OR ("neverBilledQty" >= 0 AND "neverBilledQty" <= "qty")) NOT VALID;

COMMIT;
