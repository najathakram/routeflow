-- IF-3b PR1 (panel 2026-12-03 if3b-post-opening-items, ruling 1a; owner box "DB sitting for IF-3b-PR1"), folder 1 of 2:
-- the opening marker columns. Migration only: nothing reads or writes them until the IF-3b posting PRs merge.
--   "Invoice"."legacyDocumentId"         TEXT NULL. No default, no backfill: every existing invoice stays NULL (unmarked).
--   "AdvancePayment"."legacyDocumentId"  TEXT NULL. Same.
-- No new CHECK: the decision's "a marker implies a business" is already true of every row, because both tables carry the
-- validated "Invoice_tenantId_nn" / "AdvancePayment_tenantId_nn" ("tenantId" IS NOT NULL, 20260920220100_t6_tenantid_check_
-- validate). So folder 2's per-business unique has no NULL-business hole; opening-marker-unique.db.spec.ts pins that.
--
-- Additive only: two nullable columns, metadata-only ADD COLUMN (no rewrite, no scan). Nothing dropped, rewritten or
-- backfilled.
--
-- LOCK PROFILE: ONE transaction, NO scan of any existing row. Each ADD COLUMN takes ACCESS EXCLUSIVE on its table for a
-- metadata change only, held to COMMIT, which follows at once (milliseconds). The only wait is for each table's lock, bounded
-- by lock_timeout 5s (readers queue behind it while it waits). The unique indexes are NOT here: built in this transaction
-- they would scan under that ACCESS EXCLUSIVE and block every invoice read. A timeout rolls the whole file back (recorded
-- FAILED; recover with `prisma migrate resolve --rolled-back 20261204000100_opening_marker_columns` through
-- prod-migrate-resolve.mjs with its own owner yes, then re-run; NEVER `--applied`).
--
-- DEPLOY ORDER (L-184): the sitting applies folders 1 and 2 in one `prod-migrate.mjs` pass, then `schema-drift.mjs` exit 0,
-- THEN merge. The generated client selects "legacyDocumentId" on every Invoice and AdvancePayment read, so the code must
-- never deploy before this folder is applied.
--
-- ROLLBACK (only on an SA ruling, and only while no row is marked):
--   ALTER TABLE "Invoice" DROP COLUMN "legacyDocumentId"; ALTER TABLE "AdvancePayment" DROP COLUMN "legacyDocumentId";
--   (each drops folder 2's unique index with it).

BEGIN;
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "Invoice" ADD COLUMN "legacyDocumentId" TEXT;

-- AlterTable
ALTER TABLE "AdvancePayment" ADD COLUMN "legacyDocumentId" TEXT;

COMMIT;
