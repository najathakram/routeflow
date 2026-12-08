-- Sitting 2 collections tables (SA-1313 + A1, SA-1316, W-1491 R1). Migration only: three enum types, five new empty tables and three
-- nullable columns on "InvoicePayment". Nothing reads or writes any of it yet (shipped dark; the writers are later C1/C2 PRs).
--   "CollectionEntry"          W-1490/W-1493 append-only collections log. FKs: "Tenant" RESTRICT, "Customer" RESTRICT, "Invoice" RESTRICT
--                              (SA-1313: never Cascade; delete paths remove rows explicitly, a customer merge moves them).
--   "InvoiceFollowUpState"     one row per invoice ("invoiceId" UNIQUE), the projection of its entries. FKs: "Tenant", "Invoice" RESTRICT.
--   "CustomerCollectionState"  one row per customer ("customerId" UNIQUE): assigned collector, last contact. FKs: "Tenant", "Customer" RESTRICT.
--   "StaffAlertDay"            SA-1316 day claim for a staff alert job; UNIQUE ("tenantId","kind","forDay"). FK: "Tenant" RESTRICT.
--                              "kind" is TEXT pinned in code by STAFF_ALERT_KINDS (apps/api/src/common/staff-alert-kinds.ts).
--   "PaymentReviewDismissal"   W-1491 R1 staff "checked, not a problem" mark; exactly one target (CHECK). FKs: "Tenant" RESTRICT,
--                              "InvoicePayment" CASCADE and "AdvancePayment" CASCADE (a mark never blocks a payment delete). "category" is TEXT pinned by
--                              PAYMENT_REVIEW_CATEGORIES (apps/api/src/invoices/payment-review-categories.ts).
--   "InvoicePayment"           + "disputedAt" TIMESTAMP(3) NULL, "disputedById" TEXT NULL, "disputeReason" TEXT NULL (W-1491 owner Q3 (a):
--                              a flag only, a disputed payment still counts everywhere). No default, no backfill.
--   "CollectionEntry"."paymentId" TEXT NULL (W-1490 PR-0): the InvoicePayment.id a RECEIVED / PARTIALLY_RECEIVED answer points at; plain id, no FK.
--   "CollectionOutcome" carries the 6 call results then the 5 W-1490 answers (RECEIVED, PARTIALLY_RECEIVED, NOT_RECEIVED, ALREADY_RECORDED, REVIEW_LATER).
--   User ids ("userId", "lastById", "collectorUserId", "lastContactById", "disputedById") are plain TEXT with no FK (house convention).
--   Every plain index leads on "tenantId", except "CollectionEntry"("customerId") and ("invoiceId"): FK-support indexes so the
--   RESTRICT check on an Invoice / Customer delete never scans the ever-growing log (R-471; later would need CONCURRENTLY), and
--   "PaymentReviewDismissal"("paymentId") and ("advancePaymentId"): FK-support indexes for the CASCADE deletes.
--   The UNIQUE keys on "invoiceId", "customerId" are globally unique ids.
--   "PaymentReviewDismissal": CHECK num_nonnulls("paymentId","advancePaymentId") = 1 (exactly one target) and two partial UNIQUEs,
--   ("tenantId","paymentId","category") WHERE "paymentId" IS NOT NULL and ("tenantId","advancePaymentId","category") WHERE "advancePaymentId" IS NOT NULL.
--   CHECKs (raw SQL; Prisma does not model them), inline in the CREATE TABLE of the new empty tables:
--     "CollectionEntry_note_length"               char_length("note") <= 1000
--     "CollectionEntry_promiseAmount_valid"       NULL, or not NaN (SA-816 (d)1) and > 0
--     "InvoiceFollowUpState_lastNote_length"      NULL, or char_length("lastNote") <= 1000
--     "InvoiceFollowUpState_promiseAmount_valid"  NULL, or not NaN and > 0
--
-- Additive only: new types, new empty tables, three nullable columns (metadata-only ADD COLUMN, no rewrite). Nothing dropped, renamed,
-- rewritten or backfilled. No existing table gains an index or a constraint.
-- LOCK PROFILE: ONE transaction. The foreign keys of the empty new tables take SHARE ROW EXCLUSIVE on "Tenant", "Customer", "Invoice",
-- "InvoicePayment" and "AdvancePayment" (the new "PaymentReviewDismissal" FK; writes to those tables wait; reads go on), each held to COMMIT. The "InvoicePayment" ALTER TABLE ADD COLUMN runs LAST and
-- takes ACCESS EXCLUSIVE (blocks reads and writes of payments) from that statement to COMMIT, which is metadata only (no scan, no rewrite):
-- milliseconds once granted. Every lock wait is bounded by lock_timeout 5s; run in a quiet window. A timeout rolls the whole file back
-- (recorded FAILED; recover with `prisma migrate resolve --rolled-back 20261206000100_collections_tables` from apps/api, then re-run;
-- NEVER `--applied`).
-- DEPLOY ORDER (L-184): the generated client selects the three new "InvoicePayment" columns on every payment read, so merge only after the
-- owner sitting: fresh backup, `prod-migrate.mjs`, `schema-drift.mjs` exit 0, THEN merge.
-- Rollback (nothing references the objects yet):
--   ALTER TABLE "InvoicePayment" DROP COLUMN "disputedAt", DROP COLUMN "disputedById", DROP COLUMN "disputeReason";
--   DROP TABLE "PaymentReviewDismissal"; DROP TABLE "StaffAlertDay"; DROP TABLE "CustomerCollectionState";
--   DROP TABLE "InvoiceFollowUpState"; DROP TABLE "CollectionEntry";
--   DROP TYPE "ContactChannel"; DROP TYPE "CollectionOutcome"; DROP TYPE "CollectionEntryKind";

BEGIN;
SET LOCAL lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "CollectionEntryKind" AS ENUM ('ANSWER', 'SNOOZE_CLEARED', 'REMINDER_SENT', 'CONTACT', 'PROMISE', 'PROMISE_CLEARED', 'DISPUTE_OPENED', 'DISPUTE_RESOLVED', 'COLLECTOR_ASSIGNED', 'STATEMENT_SENT');

-- CreateEnum
CREATE TYPE "CollectionOutcome" AS ENUM ('NO_ANSWER', 'LEFT_MESSAGE', 'WILL_PAY', 'PAID_ALREADY', 'DISPUTED', 'OTHER', 'RECEIVED', 'PARTIALLY_RECEIVED', 'NOT_RECEIVED', 'ALREADY_RECORDED', 'REVIEW_LATER');

-- CreateEnum
CREATE TYPE "ContactChannel" AS ENUM ('CALL', 'EMAIL', 'SMS', 'VISIT');

-- CreateTable
CREATE TABLE "CollectionEntry" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "invoiceId" TEXT,
    "kind" "CollectionEntryKind" NOT NULL,
    "outcome" "CollectionOutcome",
    "channel" "ContactChannel",
    "note" TEXT NOT NULL DEFAULT '',
    "snoozedThrough" DATE,
    "promiseAmount" DECIMAL(10,2),
    "promiseDate" DATE,
    "userId" TEXT,
    "paymentId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CollectionEntry_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CollectionEntry_note_length" CHECK (char_length("note") <= 1000),
    CONSTRAINT "CollectionEntry_promiseAmount_valid" CHECK ("promiseAmount" IS NULL OR ("promiseAmount" <> 'NaN'::numeric AND "promiseAmount" > 0))
);

-- CreateTable
CREATE TABLE "InvoiceFollowUpState" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "lastOutcome" "CollectionOutcome",
    "lastNote" TEXT,
    "lastAt" TIMESTAMP(3),
    "lastById" TEXT,
    "snoozedThrough" DATE,
    "promiseAmount" DECIMAL(10,2),
    "promiseDate" DATE,
    "disputeOpenedAt" TIMESTAMP(3),
    "disputeReason" TEXT,

    CONSTRAINT "InvoiceFollowUpState_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "InvoiceFollowUpState_lastNote_length" CHECK ("lastNote" IS NULL OR char_length("lastNote") <= 1000),
    CONSTRAINT "InvoiceFollowUpState_promiseAmount_valid" CHECK ("promiseAmount" IS NULL OR ("promiseAmount" <> 'NaN'::numeric AND "promiseAmount" > 0))
);

-- CreateTable
CREATE TABLE "CustomerCollectionState" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "collectorUserId" TEXT,
    "lastContactAt" TIMESTAMP(3),
    "lastContactById" TEXT,

    CONSTRAINT "CustomerCollectionState_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StaffAlertDay" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "forDay" DATE NOT NULL,
    "claimedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "StaffAlertDay_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentReviewDismissal" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "paymentId" TEXT,
    "advancePaymentId" TEXT,
    "category" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PaymentReviewDismissal_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "PaymentReviewDismissal_one_target" CHECK (num_nonnulls("paymentId", "advancePaymentId") = 1)
);

-- CreateIndex
CREATE INDEX "CollectionEntry_tenantId_invoiceId_createdAt_idx" ON "CollectionEntry"("tenantId", "invoiceId", "createdAt");

-- CreateIndex
CREATE INDEX "CollectionEntry_tenantId_customerId_createdAt_idx" ON "CollectionEntry"("tenantId", "customerId", "createdAt");

-- CreateIndex (FK support, R-471: the RESTRICT check on an Invoice / Customer delete looks rows up by these columns alone)
CREATE INDEX "CollectionEntry_customerId_idx" ON "CollectionEntry"("customerId");

-- CreateIndex
CREATE INDEX "CollectionEntry_invoiceId_idx" ON "CollectionEntry"("invoiceId");

-- CreateIndex
CREATE UNIQUE INDEX "InvoiceFollowUpState_invoiceId_key" ON "InvoiceFollowUpState"("invoiceId");

-- CreateIndex
CREATE INDEX "InvoiceFollowUpState_tenantId_snoozedThrough_idx" ON "InvoiceFollowUpState"("tenantId", "snoozedThrough");

-- CreateIndex
CREATE UNIQUE INDEX "CustomerCollectionState_customerId_key" ON "CustomerCollectionState"("customerId");

-- CreateIndex
CREATE INDEX "CustomerCollectionState_tenantId_collectorUserId_idx" ON "CustomerCollectionState"("tenantId", "collectorUserId");

-- CreateIndex
CREATE UNIQUE INDEX "StaffAlertDay_tenantId_kind_forDay_key" ON "StaffAlertDay"("tenantId", "kind", "forDay");

-- CreateIndex
-- Partial uniques (raw SQL; Prisma does not model them): one mark per target and category, the target being an InvoicePayment or an AdvancePayment.
CREATE UNIQUE INDEX "PaymentReviewDismissal_payment_category_key" ON "PaymentReviewDismissal"("tenantId", "paymentId", "category") WHERE "paymentId" IS NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "PaymentReviewDismissal_advancePayment_category_key" ON "PaymentReviewDismissal"("tenantId", "advancePaymentId", "category") WHERE "advancePaymentId" IS NOT NULL;

-- CreateIndex
-- FK-support indexes: a payment / advance delete cascades into the marks without a scan.
CREATE INDEX "PaymentReviewDismissal_paymentId_idx" ON "PaymentReviewDismissal"("paymentId");

-- CreateIndex
CREATE INDEX "PaymentReviewDismissal_advancePaymentId_idx" ON "PaymentReviewDismissal"("advancePaymentId");

-- CreateIndex
CREATE INDEX "CollectionEntry_tenantId_paymentId_idx" ON "CollectionEntry"("tenantId", "paymentId");

-- CreateIndex
CREATE INDEX "PaymentReviewDismissal_tenantId_category_idx" ON "PaymentReviewDismissal"("tenantId", "category");

-- AddForeignKey
ALTER TABLE "CollectionEntry" ADD CONSTRAINT "CollectionEntry_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CollectionEntry" ADD CONSTRAINT "CollectionEntry_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CollectionEntry" ADD CONSTRAINT "CollectionEntry_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvoiceFollowUpState" ADD CONSTRAINT "InvoiceFollowUpState_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvoiceFollowUpState" ADD CONSTRAINT "InvoiceFollowUpState_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustomerCollectionState" ADD CONSTRAINT "CustomerCollectionState_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustomerCollectionState" ADD CONSTRAINT "CustomerCollectionState_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StaffAlertDay" ADD CONSTRAINT "StaffAlertDay_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentReviewDismissal" ADD CONSTRAINT "PaymentReviewDismissal_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentReviewDismissal" ADD CONSTRAINT "PaymentReviewDismissal_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "InvoicePayment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentReviewDismissal" ADD CONSTRAINT "PaymentReviewDismissal_advancePaymentId_fkey" FOREIGN KEY ("advancePaymentId") REFERENCES "AdvancePayment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- SA-816 (d)1: the standalone not-NaN CHECK the guard reads (the inline *_valid CHECKs above also bound the amount).
ALTER TABLE "CollectionEntry" ADD CONSTRAINT "CollectionEntry_promiseAmount_not_nan" CHECK ("promiseAmount" <> 'NaN'::numeric);
ALTER TABLE "InvoiceFollowUpState" ADD CONSTRAINT "InvoiceFollowUpState_promiseAmount_not_nan" CHECK ("promiseAmount" <> 'NaN'::numeric);

-- AlterTable (LAST: ACCESS EXCLUSIVE on "InvoicePayment" is held from here to COMMIT only)
ALTER TABLE "InvoicePayment" ADD COLUMN "disputedAt" TIMESTAMP(3), ADD COLUMN "disputedById" TEXT, ADD COLUMN "disputeReason" TEXT;

COMMIT;
