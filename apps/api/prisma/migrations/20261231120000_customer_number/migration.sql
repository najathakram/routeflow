-- W-3827: every customer gets a short number ("1001"), unique inside its business.
--   adds  "Customer"."customerNumber"                 TEXT, null = no number
--   fills it once: per business, from 1001 on, in the order the customers were added ("createdAt", then "id"). Removed
--         customers are numbered too, so a restore never collides. The walk-in account and supplier-only contacts get none.
--   adds  "Customer_tenantId_customerNumber_key"      UNIQUE ("tenantId", "customerNumber")   (Prisma @@unique)
-- No other column changes, "updatedAt" included. The fill touches only rows without a number and goes on after the
-- highest one of the business, so running it twice changes nothing and no number is ever overwritten.
--
-- LOCK PROFILE: ONE transaction. ACCESS EXCLUSIVE on "Customer" from the ADD COLUMN to COMMIT, taken once and never
-- upgraded: customer reads and writes wait for the fill and the index build (see the PR for the time at 13,000 rows).
-- lock_timeout bounds the WAIT for the lock, not the hold.
-- ON A TIMEOUT nothing has changed. The folder is recorded as failed and the next deploy is refused with P3009. Then:
-- prod-migrate-resolve.mjs 20261231120000_customer_number (with its own owner yes), and run prod-migrate.mjs again.
-- NEVER `--applied`.
--
-- DEPLOY ORDER (L-184): backup, migrate, `schema-drift.mjs` exit 0 from this PR's tree, THEN merge. The code live before
-- the merge works with the new column, but a customer it adds in between gets no number (staff can type one).
-- ROLLBACK (only on an SA ruling, after the code that reads it is gone): ALTER TABLE "Customer" DROP COLUMN "customerNumber";

BEGIN;
SET LOCAL lock_timeout = '5s';
-- The fill joins the table to its own numbered copy: always by hash, so stale table statistics can never turn it into a
-- row-by-row comparison that holds the lock for minutes.
SET LOCAL enable_nestloop = off;

-- AlterTable
ALTER TABLE "Customer" ADD COLUMN "customerNumber" TEXT;

-- fill:start (customer-number.db.spec.ts runs this statement on its own rows)
UPDATE "Customer" c
SET "customerNumber" = (n."top" + n."place")::text
FROM (
  SELECT
    "id",
    "customerNumber",
    "isWalkIn" IS NOT TRUE AND NOT "supplierOnly" AS "counts",
    GREATEST(1000, MAX("customerNumber"::bigint) FILTER (WHERE "customerNumber" ~ '^[0-9]{1,9}$')
      OVER (PARTITION BY "tenantId")) AS "top",
    row_number() OVER (
      PARTITION BY "tenantId", "customerNumber" IS NULL AND "isWalkIn" IS NOT TRUE AND NOT "supplierOnly"
      ORDER BY "createdAt", "id"
    ) AS "place"
  FROM "Customer"
  WHERE "tenantId" IS NOT NULL
) n
WHERE c."id" = n."id" AND n."customerNumber" IS NULL AND n."counts";
-- fill:end

-- CreateIndex
-- reason: the CI wrap rule forbids CONCURRENTLY; the table is already locked and the numbers were just made unique
-- squawk-ignore require-concurrent-index-creation
CREATE UNIQUE INDEX "Customer_tenantId_customerNumber_key" ON "Customer"("tenantId", "customerNumber");

COMMIT;
