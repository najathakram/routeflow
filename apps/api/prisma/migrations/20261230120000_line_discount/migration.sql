-- W-3647 (panel 2026-12-30 line-discount-one-amount, amendment 1): "lineDiscount", a line's own discount in full, on
-- "OrderItem" (the whole line's) and on "InvoiceItem" (that bill's part of it).
-- Two additive nullable DECIMAL(10,2) columns: no default, no backfill, no index. Every existing row reads NULL (not
-- known), and the code of this change reads such a row from its amount, as before. From this change on every order or
-- invoice save writes them. "InvoiceItem"."discount" stays what the bill really took off. Nothing dropped or rewritten.
-- With them the house rule "not NaN" for a decimal column (SA-816; numeric-not-nan-check.spec.ts).
--
-- LOCK PROFILE: ONE transaction, NO scan of any row. ADD COLUMN without a default and a CHECK that is NOT VALID are
-- catalog-only changes under one brief ACCESS EXCLUSIVE lock on each table, held to COMMIT (milliseconds). The only
-- wait is for those locks, each bounded by lock_timeout 5s (readers queue behind it while it waits). A timeout rolls the
-- file back (recorded FAILED; recover with `prisma migrate resolve --rolled-back 20261230120000_line_discount` through
-- prod-migrate-resolve.mjs with its own owner yes, then re-run; NEVER `--applied`).
--
-- DEPLOY ORDER (L-184): backup, migrate, THEN merge. Code from before this folder runs unchanged against the new
-- columns; a Prisma client that knows them must never deploy before this folder is applied.
--
-- ROLLBACK (only on an SA ruling, after the code that reads them is gone):
-- ALTER TABLE "OrderItem" DROP COLUMN "lineDiscount"; ALTER TABLE "InvoiceItem" DROP COLUMN "lineDiscount"; (each drops
-- its CHECK with it)

BEGIN;
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "OrderItem" ADD COLUMN "lineDiscount" DECIMAL(10,2);
ALTER TABLE "InvoiceItem" ADD COLUMN "lineDiscount" DECIMAL(10,2);

-- reason: new, all-null columns; NOT VALID skips the scan, new rows are checked at once.
ALTER TABLE "OrderItem"
  ADD CONSTRAINT "OrderItem_lineDiscount_not_nan" CHECK ("lineDiscount" <> 'NaN'::numeric) NOT VALID;
ALTER TABLE "InvoiceItem"
  ADD CONSTRAINT "InvoiceItem_lineDiscount_not_nan" CHECK ("lineDiscount" <> 'NaN'::numeric) NOT VALID;

COMMIT;
