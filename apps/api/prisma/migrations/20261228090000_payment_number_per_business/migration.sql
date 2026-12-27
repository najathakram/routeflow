-- W-3329: a payment number is unique per business, like every other document number.
--   adds  "InvoicePayment_tenantId_paymentNumber_key"  UNIQUE ("tenantId", "paymentNumber")   (Prisma @@unique)
--   drops "InvoicePayment_paymentNumber_key"           UNIQUE ("paymentNumber")
-- The number carries only the first 6 characters of the business id, so two businesses could mint the same one and the
-- second one's payment was refused. No row is rewritten. The build cannot fail on duplicates: today's numbers are unique
-- across all businesses, so they are unique inside each one.
--
-- LOCK PROFILE (lock_timeout bounds the WAIT, not the hold; every lock is released at COMMIT): the new index is built
-- FIRST under SHARE (payment writes wait, reads pass; 0.7 s on 200,000 rows locally); the drop then takes ACCESS
-- EXCLUSIVE for an instant. Prisma's generated order (drop first) would block reads during the build.
-- A timeout rolls the whole file back (recorded FAILED): recover with `prisma migrate resolve --rolled-back
-- 20261228090000_payment_number_per_business` (through prod-migrate-resolve.mjs, with its own owner yes), then re-run.
--
-- DEPLOY ORDER: migrate FIRST, `schema-drift.mjs` exit 0 from this PR's tree, merge SECOND. The code live before the merge
-- works with the new index.
-- GOING BACK: rolling back the code needs nothing. Restoring the old index works only while no two businesses hold the
-- same payment number.

BEGIN;
SET LOCAL lock_timeout = '5s';

-- CreateIndex
-- reason: the CI wrap rule forbids CONCURRENTLY; existing numbers are already unique everywhere; owner sitting, lock_timeout 5s
-- squawk-ignore require-concurrent-index-creation
CREATE UNIQUE INDEX "InvoicePayment_tenantId_paymentNumber_key" ON "InvoicePayment"("tenantId", "paymentNumber");

-- DropIndex
-- reason: replaced by the index above in the same transaction; CONCURRENTLY cannot run inside the wrap
-- squawk-ignore require-concurrent-index-deletion
DROP INDEX "InvoicePayment_paymentNumber_key";

COMMIT;
