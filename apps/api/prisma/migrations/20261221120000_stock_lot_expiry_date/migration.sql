-- W-2481 (panel 2026-12-21 w2481-lot-expiry): "StockLot"."expiryDate", the expiry day typed when a purchase order is received.
-- One additive nullable DATE column: no default, no backfill, no index. Every existing lot reads NULL (no date recorded,
-- never "does not expire"). Nothing dropped, rewritten or back-filled.
--
-- LOCK PROFILE: ONE transaction, NO scan of any row. ADD COLUMN without a default is a catalog-only change; it takes a
-- brief ACCESS EXCLUSIVE lock on "StockLot", held to COMMIT (milliseconds). The only wait is for that lock, bounded by
-- lock_timeout 5s (readers queue behind it while it waits). A timeout rolls the file back (recorded FAILED; recover
-- with `prisma migrate resolve --rolled-back 20261221120000_stock_lot_expiry_date` through prod-migrate-resolve.mjs
-- with its own owner yes, then re-run; NEVER `--applied`).
--
-- DEPLOY ORDER (L-184): migrate FIRST, merge SECOND. The generated client selects "expiryDate" on every StockLot read,
-- so the code must never deploy before this folder is applied.
--
-- ROLLBACK (only on an SA ruling, after the code that reads it is gone): ALTER TABLE "StockLot" DROP COLUMN "expiryDate";

BEGIN;
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "StockLot" ADD COLUMN "expiryDate" DATE;

COMMIT;
