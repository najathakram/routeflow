-- W-1485 / SA-1308 PR-1: line grouping by category, the two stored facts.
--   Invoice.lineGrouping          TEXT NULL  the grouping mode frozen when the invoice is created (null = none)
--   InvoiceItem.productCategoryLabel TEXT NULL  the category heading snapshotted when the line is created
--
-- ADDITIVE ONLY: both columns are nullable with no default, no enum, no CHECK, no data write, no backfill. Every existing
-- invoice and line stays null and renders exactly as before. Nothing reads either column for display until PR-2.
-- LOCK PROFILE: ONE transaction. ADD COLUMN with no default is metadata-only (no rewrite, no scan); the ACCESS EXCLUSIVE
-- lock on "Invoice" and "InvoiceItem" is brief. `SET LOCAL lock_timeout = '5s'` bounds each wait; a timeout rolls the
-- whole file back (recover with `prisma migrate resolve --rolled-back 20261129000400_invoice_line_grouping` from
-- apps/api, then re-run; NEVER `--applied`).
-- DEPLOY ORDER (L-184): apply to prod in the owner-approved sitting (fresh backup, `prod-migrate.mjs`), `schema-drift.mjs`
-- exit 0, and ONLY THEN merge the code that writes these columns.
--
-- Rollback (nothing else references them):
--   ALTER TABLE "InvoiceItem" DROP COLUMN "productCategoryLabel";
--   ALTER TABLE "Invoice" DROP COLUMN "lineGrouping";

BEGIN;
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "Invoice" ADD COLUMN "lineGrouping" TEXT;

-- AlterTable
ALTER TABLE "InvoiceItem" ADD COLUMN "productCategoryLabel" TEXT;

COMMIT;
