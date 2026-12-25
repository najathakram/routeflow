-- W-3058 (panel 2026-12-25 w3058-price-own-plan): "TenantSubscription"."priceOverridePlanKey", the only plan a special
-- price counts on. One additive nullable TEXT column: no default, no backfill, no index. Every existing row reads NULL,
-- which means "whatever plan the business is on", exactly as today.
-- Nothing dropped, rewritten or back-filled.
--
-- LOCK PROFILE: ONE transaction, NO scan of any row. ADD COLUMN without a default is a catalog-only change; it takes a
-- brief ACCESS EXCLUSIVE lock on "TenantSubscription", held to COMMIT (milliseconds). The only wait is for that lock,
-- bounded by lock_timeout 5s (readers queue behind it while it waits). A timeout rolls the file back (recorded FAILED;
-- recover with `prisma migrate resolve --rolled-back 20261225061347_price_override_plan_key` through
-- prod-migrate-resolve.mjs with its own owner yes, then re-run; NEVER `--applied`).
--
-- DEPLOY ORDER (L-184): migrate FIRST, merge SECOND. The generated client selects the column on every full
-- TenantSubscription read, so the code must never deploy before this folder is applied.
--
-- ROLLBACK of the code: older code ignores the column and counts a set-aside price on any plan again. Before rolling
-- back, and again before rolling forward, list the rows that carry a mark:
--   SELECT "tenantId", "planKey", "priceOverridePlanKey" FROM "TenantSubscription" WHERE "priceOverridePlanKey" IS NOT NULL
--     AND ("priceOverrideMonthly" IS NOT NULL OR "priceOverrideAnnual" IS NOT NULL);
-- ROLLBACK of the column (only on an SA ruling, after the code that reads it is gone):
--   ALTER TABLE "TenantSubscription" DROP COLUMN "priceOverridePlanKey";

BEGIN;
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "TenantSubscription" ADD COLUMN "priceOverridePlanKey" TEXT;

COMMIT;
