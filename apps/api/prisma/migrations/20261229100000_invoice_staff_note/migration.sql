-- W-3530 (panel 2026-12-29 totals-and-note): "Invoice"."staffNote", the staff's private note on an invoice.
-- One additive nullable TEXT column: no default, no backfill, no index. Every existing invoice reads NULL (no note).
-- Nothing dropped, rewritten or back-filled.
--
-- LOCK PROFILE: ONE transaction, NO scan of any row. ADD COLUMN without a default is a catalog-only change; it takes a
-- brief ACCESS EXCLUSIVE lock on "Invoice", held to COMMIT (milliseconds). The only wait is for that lock, bounded by
-- lock_timeout 5s (readers queue behind it while it waits). A timeout rolls the file back (recorded FAILED; recover
-- with `prisma migrate resolve --rolled-back 20261229100000_invoice_staff_note` through prod-migrate-resolve.mjs with
-- its own owner yes, then re-run; NEVER `--applied`).
--
-- DEPLOY ORDER (L-184): backup, migrate, THEN merge. Code from before this folder runs unchanged against the new
-- column; the code that reads it must never deploy before this folder is applied.
--
-- ROLLBACK (only on an SA ruling, after the code that reads it is gone): ALTER TABLE "Invoice" DROP COLUMN "staffNote";

BEGIN;
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "Invoice" ADD COLUMN "staffNote" TEXT;

COMMIT;
