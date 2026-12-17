-- W-1484 PR1 (panel 2026-12-17 w1484-inline-po): "PurchaseOrderItem"."note", an internal per-line note.
-- One additive nullable TEXT column: no default, no backfill, no index. Every existing line reads NULL (no note).
-- Nothing dropped, rewritten or back-filled.
--
-- LOCK PROFILE: ONE transaction, NO scan of any row. ADD COLUMN without a default is a catalog-only change; it takes a
-- brief ACCESS EXCLUSIVE lock on "PurchaseOrderItem", held to COMMIT (milliseconds). The only wait is for that lock,
-- bounded by lock_timeout 5s (readers queue behind it while it waits). A timeout rolls the file back (recorded FAILED;
-- recover with `prisma migrate resolve --rolled-back 20261217120000_po_line_note` through prod-migrate-resolve.mjs with
-- its own owner yes, then re-run; NEVER `--applied`).
--
-- DEPLOY ORDER (L-184): migrate FIRST, merge SECOND. The generated client selects "note" on every PurchaseOrderItem read,
-- so the code must never deploy before this folder is applied.
--
-- ROLLBACK (only on an SA ruling, after the code that reads it is gone): ALTER TABLE "PurchaseOrderItem" DROP COLUMN "note";

BEGIN;
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "PurchaseOrderItem" ADD COLUMN "note" TEXT;

COMMIT;
