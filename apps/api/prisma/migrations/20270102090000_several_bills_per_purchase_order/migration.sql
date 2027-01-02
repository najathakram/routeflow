-- W-3633: a purchase order may have several supplier bills (first delivery, first bill; the rest, the next bill).
--   adds  "VendorBill_purchaseOrderId_idx"  plain index ("purchaseOrderId")    (Prisma @@index)
--   drops "VendorBill_purchaseOrderId_key"  UNIQUE ("purchaseOrderId")
-- The foreign key stays and no row is rewritten. Nobody can save a second live bill yet: the API refuses it under the
-- purchase order's row lock (PO_ALREADY_BILLED), and that check never needed the unique index.
--
-- LOCK PROFILE (lock_timeout bounds the WAIT, not the hold; every lock is released at COMMIT): ACCESS EXCLUSIVE on
-- "VendorBill" is taken once, BEFORE the build, so supplier bill reads and writes both wait until COMMIT. Taken first, it
-- is never upgraded halfway, which could deadlock with a bill being saved (see 20261228090000).
-- ON A TIMEOUT (a transaction held "VendorBill" for over 5 s) nothing has changed and the old index is in place. The
-- operator sees "current transaction is aborted, commands ignored until end of transaction block", not "lock timeout", and
-- the next deploy is refused with P3009. Then: prod-migrate-resolve.mjs 20270102090000_several_bills_per_purchase_order
-- (with its own owner yes), and run prod-migrate.mjs again. NEVER `--applied`.
--
-- DEPLOY ORDER: migrate FIRST, `schema-drift.mjs` exit 0 from this PR's tree, merge SECOND. The code live before the merge
-- works without the unique index, and the new code works with it.
-- GOING BACK: rolling back the code needs nothing. The old index can come back only while no order has two linked bills.

BEGIN;
SET LOCAL lock_timeout = '5s';

-- Taken before any work, so the lock is never upgraded (see LOCK PROFILE).
LOCK TABLE "VendorBill" IN ACCESS EXCLUSIVE MODE;

-- CreateIndex
-- reason: the CI wrap rule forbids CONCURRENTLY; owner sitting, lock_timeout 5s
-- squawk-ignore require-concurrent-index-creation
CREATE INDEX "VendorBill_purchaseOrderId_idx" ON "VendorBill"("purchaseOrderId");

-- DropIndex
-- reason: replaced by the plain index above in the same transaction; an order may have several bills (W-3633)
-- squawk-ignore require-concurrent-index-deletion
DROP INDEX "VendorBill_purchaseOrderId_key";

COMMIT;
