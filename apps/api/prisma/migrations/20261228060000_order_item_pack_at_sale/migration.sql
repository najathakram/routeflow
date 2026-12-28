-- W-3345 (panel 2026-12-28 pack-when-sold): "OrderItem"."packAtSale", the product's pack on the day the line was sold.
-- One additive nullable INTEGER column: no default, no backfill, no index, no check. Every existing line reads NULL (not
-- known) and is sized as before. 1 = the product had no pack then.
-- Nothing dropped, rewritten or back-filled.
--
-- LOCK PROFILE: ONE transaction, NO scan of any row. ADD COLUMN without a default is a catalog-only change; it takes a
-- brief ACCESS EXCLUSIVE lock on "OrderItem", held to COMMIT (milliseconds). The only wait is for that lock, bounded by
-- lock_timeout 5s (readers queue behind it while it waits). A timeout rolls the file back (recorded FAILED; recover with
-- `prisma migrate resolve --rolled-back 20261228060000_order_item_pack_at_sale` through prod-migrate-resolve.mjs with its
-- own owner yes, then re-run; NEVER `--applied`).
--
-- DEPLOY ORDER (L-184): migrate FIRST, merge SECOND. The generated client selects "packAtSale" on every OrderItem read, so
-- the code must never deploy before this folder is applied.
--
-- ROLLBACK (only on an SA ruling, after the code that reads it is gone): ALTER TABLE "OrderItem" DROP COLUMN "packAtSale";

BEGIN;
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "OrderItem" ADD COLUMN "packAtSale" INTEGER;

COMMIT;
