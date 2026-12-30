-- W-3647 (panel 2026-12-30, amendment 1): "InvoiceItem"."lineDiscount", the bill's own discount on this line, in full.
-- One additive nullable DECIMAL(10,2) column: no default, no backfill, no index. Every existing row reads NULL (not
-- known). "discount" stays what the bill really took off. Nothing dropped, rewritten or back-filled. With it the house rule "not NaN"
-- for a decimal column (SA-816; numeric-not-nan-check.spec.ts).
--
-- LOCK PROFILE: ONE transaction, NO scan of any row. ADD COLUMN without a default and a CHECK that is NOT VALID are
-- catalog-only changes under one brief ACCESS EXCLUSIVE lock on "InvoiceItem", held to COMMIT (milliseconds). The only
-- wait is for that lock, bounded by lock_timeout 5s (readers queue behind it while it waits). A timeout rolls the file
-- back (recorded FAILED; recover with `prisma migrate resolve --rolled-back 20261230110000_invoice_line_discount` through
-- prod-migrate-resolve.mjs with its own owner yes, then re-run; NEVER `--applied`).
--
-- DEPLOY ORDER (L-184): backup, migrate, THEN merge. Code from before this folder runs unchanged against the new
-- column; a Prisma client that knows the column must never deploy before this folder is applied.
--
-- ROLLBACK (only on an SA ruling, after the code that reads it is gone):
-- ALTER TABLE "InvoiceItem" DROP COLUMN "lineDiscount"; (which drops its CHECK with it)

BEGIN;
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "InvoiceItem" ADD COLUMN "lineDiscount" DECIMAL(10,2);

-- reason: a new, all-null column; NOT VALID skips the scan, new rows are checked at once.
ALTER TABLE "InvoiceItem"
  ADD CONSTRAINT "InvoiceItem_lineDiscount_not_nan" CHECK ("lineDiscount" <> 'NaN'::numeric) NOT VALID;

COMMIT;
