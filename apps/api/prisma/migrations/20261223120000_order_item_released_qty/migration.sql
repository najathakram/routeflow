-- W-2853 (panel 2026-12-23 short-delivery-stock): "OrderItem"."releasedQty", the undelivered count of a line that went
-- back in stock when its stop closed, in the line's own unit (like "deliveredQty").
-- One additive nullable NUMERIC(10,3) column with its not-NaN CHECK (SA-816; NOT VALID, so no scan; every existing
-- row is NULL): no default, no backfill, no index. Every existing line reads NULL (nothing
-- went back by itself), so every figure of an order closed before this ships stays as it is.
-- Nothing dropped, rewritten or back-filled.
--
-- LOCK PROFILE: ONE transaction, NO scan of any row. ADD COLUMN without a default is a catalog-only change; it takes a
-- brief ACCESS EXCLUSIVE lock on "OrderItem", held to COMMIT (milliseconds). The only wait is for that lock, bounded by
-- lock_timeout 5s (readers queue behind it while it waits). A timeout rolls the file back (recorded FAILED; recover with
-- `prisma migrate resolve --rolled-back 20261223120000_order_item_released_qty` through prod-migrate-resolve.mjs with its
-- own owner yes, then re-run; NEVER `--applied`).
--
-- DEPLOY ORDER (L-184): migrate FIRST, merge SECOND. The generated client selects "releasedQty" on every OrderItem read,
-- so the code must never deploy before this folder is applied.
--
-- ROLLBACK (only on an SA ruling, after the code that reads it is gone): ALTER TABLE "OrderItem" DROP COLUMN "releasedQty";

BEGIN;
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "OrderItem" ADD COLUMN "releasedQty" DECIMAL(10,3);

ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_releasedQty_not_nan" CHECK ("releasedQty" <> 'NaN'::numeric) NOT VALID;

COMMIT;
