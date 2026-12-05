-- W-1469 H-4 (SA-1549 (b), BRIEF W-1503 row 19), DB Sitting 2, SCHEMA ONLY: who recorded a payment, and who voided it and why.
--   "PaymentRecordedVia"                new enum: STAFF | DRIVER | COUNTER | BUYER_ONLINE | IMPORT | SYSTEM
--   "InvoicePayment"."recordedById"     TEXT NULL (plain user id, no FK)
--   "InvoicePayment"."recordedVia"      "PaymentRecordedVia" NULL
--   "InvoicePayment"."voidedById"       TEXT NULL (plain user id, no FK)
--   "InvoicePayment"."voidReason"       TEXT NULL (values live in one app constant, so a new reason needs no sitting)
--   "AdvancePayment"."recordedById"     TEXT NULL (plain user id, no FK)
--   "AdvancePayment"."recordedVia"      "PaymentRecordedVia" NULL
-- No default, no back-fill, no index, no CHECK: rows written before this read "Not recorded". "InvoicePayment"."voidedAt"
-- already exists (20261122000100_void_date) and is not added again. Nothing reads or writes any of it until H-5.
-- The enum is a NEW type, so this transaction may use it in its own ADD COLUMNs (only ADD VALUE on an existing type is
-- unusable in the transaction that adds it).
--
-- Additive only. LOCK PROFILE: ONE transaction; a brief ACCESS EXCLUSIVE on "InvoicePayment" and "AdvancePayment" for
-- metadata-only ADD COLUMNs (no rewrite, no scan). `SET LOCAL lock_timeout = '5s'` bounds each wait; a timeout rolls the
-- whole file back (recorded FAILED; recover with `prisma migrate resolve --rolled-back
-- 20261201000300_payment_recorder_void_columns` from apps/api, then re-run; NEVER `--applied`).
-- DEPLOY ORDER (L-184): the generated client selects every column, so merge only inside the sitting: fresh backup,
-- `prod-migrate.mjs`, `schema-drift.mjs` exit 0, THEN merge.
-- Rollback (nothing references the objects yet):
--   ALTER TABLE "InvoicePayment" DROP COLUMN "recordedById", DROP COLUMN "recordedVia", DROP COLUMN "voidedById",
--     DROP COLUMN "voidReason";
--   ALTER TABLE "AdvancePayment" DROP COLUMN "recordedById", DROP COLUMN "recordedVia";
--   DROP TYPE "PaymentRecordedVia";

BEGIN;
SET LOCAL lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "PaymentRecordedVia" AS ENUM ('STAFF', 'DRIVER', 'COUNTER', 'BUYER_ONLINE', 'IMPORT', 'SYSTEM');

-- AlterTable
ALTER TABLE "InvoicePayment" ADD COLUMN     "recordedById" TEXT,
ADD COLUMN     "recordedVia" "PaymentRecordedVia",
ADD COLUMN     "voidedById" TEXT,
ADD COLUMN     "voidReason" TEXT;

-- AlterTable
ALTER TABLE "AdvancePayment" ADD COLUMN     "recordedById" TEXT,
ADD COLUMN     "recordedVia" "PaymentRecordedVia";

COMMIT;
