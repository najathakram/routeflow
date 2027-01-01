-- W-3743 (panel 2026-12-30 flavor-families): "Product"."nameIsWhole", true when "name" is the product's complete name,
-- also inside a family. One additive boolean, NOT NULL DEFAULT false: no backfill, no index. Every existing product
-- reads false (as before). Nothing dropped, rewritten or back-filled.
--
-- LOCK PROFILE: ONE transaction, NO scan of any row. ADD COLUMN with a constant default is a catalog-only change; it
-- takes a brief ACCESS EXCLUSIVE lock on "Product", held to COMMIT (milliseconds). The only wait is for that lock,
-- bounded by lock_timeout 5s (readers queue behind it while it waits). A timeout rolls the file back (recorded FAILED;
-- recover with `prisma migrate resolve --rolled-back 20261230110000_product_name_is_whole` through
-- prod-migrate-resolve.mjs with its own owner yes, then re-run; NEVER `--applied`).
--
-- DEPLOY ORDER (L-184): backup, migrate, THEN merge. Code from before this folder runs unchanged against the new
-- column; the code that reads it must never deploy before this folder is applied.
--
-- ROLLBACK (only on an SA ruling, after the code that reads it is gone): ALTER TABLE "Product" DROP COLUMN "nameIsWhole";

BEGIN;
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "Product" ADD COLUMN "nameIsWhole" BOOLEAN NOT NULL DEFAULT false;

COMMIT;
