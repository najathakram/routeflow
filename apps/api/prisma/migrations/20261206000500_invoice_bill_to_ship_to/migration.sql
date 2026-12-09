-- W-1723 IF-2h PR 1 (schema, DB sitting 12-08): the bill-to and ship-to address stored on each invoice.
-- Migration only: nothing reads or writes the columns until W-1723 PR 3 merges.
--   "Invoice"."billTo"  JSONB NULL
--   "Invoice"."shipTo"  JSONB NULL
-- No default, no backfill: every existing invoice stays NULL. The backfill (copy each customer's current default address,
-- once, never overwriting a set value) is W-1723 PR 2, a separate gated script in apps/api/scripts/, not a migration.
--
-- Additive only: two nullable columns, metadata-only ADD COLUMN (no rewrite, no scan). Nothing dropped or rewritten.
--
-- LOCK PROFILE: ONE transaction, NO scan of any existing row. ACCESS EXCLUSIVE on "Invoice" for a metadata change only,
-- held to COMMIT, which follows at once. The only wait is for the table lock, bounded by lock_timeout 5s. A timeout rolls
-- the file back (recover with `prisma migrate resolve --rolled-back 20261206000500_invoice_bill_to_ship_to` through
-- prod-migrate-resolve.mjs with its own owner yes, then re-run; NEVER `--applied`).
--
-- DEPLOY ORDER (L-184): apply, then `schema-drift.mjs` exit 0, THEN merge: the generated client selects both columns on
-- every Invoice read, so the code must never deploy before this folder is applied.
--
-- ROLLBACK (only on an SA ruling, and only while no row is stamped):
--   ALTER TABLE "Invoice" DROP COLUMN "billTo", DROP COLUMN "shipTo";

BEGIN;
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "Invoice" ADD COLUMN "billTo" JSONB,
ADD COLUMN "shipTo" JSONB;

COMMIT;
