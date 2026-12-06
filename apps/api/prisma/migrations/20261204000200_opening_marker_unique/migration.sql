-- IF-3b PR1, folder 2 of 2: one opening marker per business per table.
--   "AdvancePayment_tenantId_legacyDocumentId_key"  UNIQUE ("tenantId", "legacyDocumentId")   (Prisma @@unique)
--   "Invoice_tenantId_legacyDocumentId_key"         UNIQUE ("tenantId", "legacyDocumentId")   (Prisma @@unique)
-- Per business, not a plain column unique (owner box, option A): one business's document number never blocks another's.
-- Every existing row has "legacyDocumentId" NULL (folder 1 added it with no backfill), so both indexes start with no
-- duplicate: the builds cannot fail on uniqueness, only on lock_timeout.
--
-- NOT CONCURRENTLY (deviation from the decision record's "built CONCURRENTLY in its own non-transactional folder", reported
-- to the lead): scripts/lint-migrations.mjs (base mode, the CI gate) requires every new migration to be exactly one
-- BEGIN; SET LOCAL lock_timeout ...; COMMIT; wrap, and CREATE INDEX CONCURRENTLY cannot run inside a transaction block. No
-- migration in this repo has ever executed CONCURRENTLY; the house pattern is a plain build inside the wrap, under
-- lock_timeout, timed and applied by the owner in the sitting (20261026090000_stock_movement_reference_idx,
-- 20261126000100_import_external_ref_confirmed_unique).
--
-- LOCK PROFILE (lock_timeout bounds the WAIT, not the hold; every lock is released at COMMIT): each CREATE UNIQUE INDEX takes
-- SHARE and scans its table once to build; INSERT, UPDATE and DELETE on that table wait until COMMIT, reads pass.
-- "AdvancePayment" is built first and "Invoice" last, so the hottest table's write block is its own build plus COMMIT;
-- "AdvancePayment" writes also wait through the "Invoice" build. The hold is sized by the two tables' row counts, read in
-- the sitting's pre-check and quoted with the timing.
-- A timeout rolls this file back (recorded FAILED) and leaves folder 1 applied with nothing marked; recover with
-- `prisma migrate resolve --rolled-back 20261204000200_opening_marker_unique` (through prod-migrate-resolve.mjs, with its own
-- owner yes), then re-run this folder alone at least 15 minutes later. NEVER `--applied`. One retry.
--
-- DEPLOY ORDER (L-184): migrate FIRST (folders 1 and 2 in one prod-migrate.mjs pass), `schema-drift.mjs` exit 0, merge SECOND.
-- ROLLBACK (only on an SA ruling): DROP INDEX "Invoice_tenantId_legacyDocumentId_key";
--   DROP INDEX "AdvancePayment_tenantId_legacyDocumentId_key".

BEGIN;
SET LOCAL lock_timeout = '5s';

-- CreateIndex
-- reason: the CI wrap rule forbids CONCURRENTLY; every value is NULL so the build cannot fail on uniqueness; owner sitting, lock_timeout 5s
-- squawk-ignore require-concurrent-index-creation
CREATE UNIQUE INDEX "AdvancePayment_tenantId_legacyDocumentId_key" ON "AdvancePayment"("tenantId", "legacyDocumentId");

-- CreateIndex
-- reason: the CI wrap rule forbids CONCURRENTLY; every value is NULL so the build cannot fail on uniqueness; owner sitting, lock_timeout 5s
-- squawk-ignore require-concurrent-index-creation
CREATE UNIQUE INDEX "Invoice_tenantId_legacyDocumentId_key" ON "Invoice"("tenantId", "legacyDocumentId");

COMMIT;
