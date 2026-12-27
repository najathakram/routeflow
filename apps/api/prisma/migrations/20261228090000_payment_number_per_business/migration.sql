-- W-3329: a payment number is unique per business, like every other document number.
--   adds  "InvoicePayment_tenantId_paymentNumber_key"  UNIQUE ("tenantId", "paymentNumber")   (Prisma @@unique)
--   drops "InvoicePayment_paymentNumber_key"           UNIQUE ("paymentNumber")
-- The number carries only the first 6 characters of the business id, so two businesses could mint the same one and the
-- second one's payment was refused. No row is rewritten. The build cannot fail on duplicates: today's numbers are unique
-- across all businesses, so they are unique inside each one.
--
-- LOCK PROFILE (lock_timeout bounds the WAIT, not the hold; every lock is released at COMMIT): ACCESS EXCLUSIVE on
-- "InvoicePayment" is taken once, BEFORE the build, so payment reads and writes both wait until COMMIT: 0.4 to 0.5 s at
-- 200,000 rows locally. Building under SHARE and upgrading at the drop deadlocked (40P01) with a payment that had read the
-- table and was about to write: that payment was lost. Now such a payment finishes first and the migration waits for it.
-- ON A TIMEOUT (a transaction held "InvoicePayment" for over 5 s) nothing has changed and the old index is in place. The
-- operator sees "current transaction is aborted, commands ignored until end of transaction block", not "lock timeout", and
-- the next deploy is refused with P3009. Then: prod-migrate-resolve.mjs 20261228090000_payment_number_per_business (with
-- its own owner yes), and run prod-migrate.mjs again. NEVER `--applied`.
--
-- DEPLOY ORDER: migrate FIRST, `schema-drift.mjs` exit 0 from this PR's tree, merge SECOND. The code live before the merge
-- works with the new index.
-- GOING BACK: rolling back the code needs nothing. Restoring the old index works only while no two businesses hold the
-- same payment number.

BEGIN;
SET LOCAL lock_timeout = '5s';

-- Taken before any work, so the lock is never upgraded (see LOCK PROFILE).
LOCK TABLE "InvoicePayment" IN ACCESS EXCLUSIVE MODE;

-- CreateIndex
-- reason: the CI wrap rule forbids CONCURRENTLY; existing numbers are already unique everywhere; owner sitting, lock_timeout 5s
-- squawk-ignore require-concurrent-index-creation
CREATE UNIQUE INDEX "InvoicePayment_tenantId_paymentNumber_key" ON "InvoicePayment"("tenantId", "paymentNumber");

-- DropIndex
-- reason: replaced by the index above in the same transaction; CONCURRENTLY cannot run inside the wrap
-- squawk-ignore require-concurrent-index-deletion
DROP INDEX "InvoicePayment_paymentNumber_key";

COMMIT;
