-- SA-1552 PR0 (one refund model: rows 07 and 29, W-1546), DB Sitting 3, SCHEMA ONLY. Nothing in the app reads or writes any of
-- it yet (PR1 adds the one writer and the one reader).
--   "CustomerRefundSourceKind"   new enum: RETURN | ADVANCE | CREDIT_NOTE
--   "CustomerRefundStatus"       new enum: REQUESTED | PAID | REJECTED | CANCELLED | VOID
--   "CustomerRefund"             new table, one row per payout of money to a customer (never a negative InvoicePayment).
--                                FKs to "Tenant", "Customer", "Return" (unique), "AdvancePayment", "CreditNote", "Invoice" and
--                                "Order", all ON DELETE RESTRICT. User ids and "againstDayCloseId" are plain ids (no FK).
--                                Seven CHECKs: amount > 0; amount not NaN (its own CHECK, the SA-816 form); threshold not
--                                NaN; exactly the source id that matches "sourceKind"; tender never CREDIT_NOTE or ADVANCE;
--                                tender unknown only on a RETURN refund; PAID carries "refundedAt". Unique (tenantId, idempotencyKey), (tenantId, refundNumber),
--                                returnId; nine indexes (every FK column has one, for the RESTRICT checks).
-- No existing table or type is altered: "OperatorPermissionGroup" and "PaymentIdempotencyKey" are not touched. The approval
-- threshold is a policy-registry money value (PR3a), not a column.
--
-- Additive only: a new empty table and two new types. Nothing dropped, rewritten or back-filled.
-- LOCK PROFILE: ONE transaction. Types, table, its seven CHECKs, indexes and FKs. The table is new and empty, so the CHECKs and
--   indexes check and build on no rows (no NOT VALID / VALIDATE pass is needed); each FK takes SHARE ROW EXCLUSIVE on its
--   referenced table ("Tenant", "Customer", "Return", "AdvancePayment", "CreditNote", "Invoice", "Order"), held to COMMIT:
--   writes to those tables wait for the few milliseconds the folder runs; reads are never blocked.
--   `SET LOCAL lock_timeout = '5s'` bounds every wait. A timeout rolls the whole folder back (recorded FAILED; recover with
--   `prisma migrate resolve --rolled-back 20261206000400_customer_refund` from apps/api, then re-run; NEVER `--applied`).
-- DEPLOY ORDER (L-184): Sitting 3. Fresh backup, `prod-migrate.mjs`, THEN merge, then `schema-drift.mjs` exit 0 after the
-- deploy. No existing table gains a column, so the code running before the merge is unaffected; the merge still waits for the folder.
-- Rollback (nothing references the objects yet):
--   DROP TABLE "CustomerRefund"; DROP TYPE "CustomerRefundStatus"; DROP TYPE "CustomerRefundSourceKind";

BEGIN;
SET LOCAL lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "CustomerRefundSourceKind" AS ENUM ('RETURN', 'ADVANCE', 'CREDIT_NOTE');

-- CreateEnum
CREATE TYPE "CustomerRefundStatus" AS ENUM ('REQUESTED', 'PAID', 'REJECTED', 'CANCELLED', 'VOID');

-- CreateTable
CREATE TABLE "CustomerRefund" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "sourceKind" "CustomerRefundSourceKind" NOT NULL,
    "returnId" TEXT,
    "advancePaymentId" TEXT,
    "creditNoteId" TEXT,
    "invoiceId" TEXT,
    "orderId" TEXT,
    "amount" DECIMAL(10,2) NOT NULL,
    "tender" "PaymentMethod",
    "reference" TEXT,
    "refundNumber" TEXT,
    "status" "CustomerRefundStatus" NOT NULL,
    "reason" TEXT NOT NULL,
    "reasonCode" TEXT,
    "requestedById" TEXT NOT NULL,
    "requestedAt" TIMESTAMP(3) NOT NULL,
    "thresholdAtRequest" DECIMAL(10,2),
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "decisionReason" TEXT,
    "paidById" TEXT,
    "refundedAt" TIMESTAMP(3),
    "registerKey" TEXT,
    "againstDayCloseId" TEXT,
    "voidedAt" TIMESTAMP(3),
    "voidedById" TEXT,
    "voidReason" TEXT,
    "idempotencyKey" TEXT,
    "requestHash" TEXT,

    CONSTRAINT "CustomerRefund_pkey" PRIMARY KEY ("id")
);

-- AddCheck (the table is new and empty: nothing to validate)
ALTER TABLE "CustomerRefund"
  ADD CONSTRAINT "CustomerRefund_amount_positive_chk"
    CHECK ("amount" > 0),
  ADD CONSTRAINT "CustomerRefund_amount_not_nan"
    CHECK ("amount" <> 'NaN'::numeric),
  ADD CONSTRAINT "CustomerRefund_threshold_not_nan_chk"
    CHECK ("thresholdAtRequest" <> 'NaN'::numeric),
  ADD CONSTRAINT "CustomerRefund_source_matches_kind_chk"
    CHECK (
      ("sourceKind" = 'RETURN' AND "returnId" IS NOT NULL AND "advancePaymentId" IS NULL AND "creditNoteId" IS NULL)
      OR ("sourceKind" = 'ADVANCE' AND "advancePaymentId" IS NOT NULL AND "returnId" IS NULL AND "creditNoteId" IS NULL)
      OR ("sourceKind" = 'CREDIT_NOTE' AND "creditNoteId" IS NOT NULL AND "returnId" IS NULL AND "advancePaymentId" IS NULL)
    ),
  ADD CONSTRAINT "CustomerRefund_tender_not_credit_chk"
    CHECK ("tender" IS NULL OR "tender" NOT IN ('CREDIT_NOTE', 'ADVANCE')),
  ADD CONSTRAINT "CustomerRefund_tender_known_chk"
    CHECK ("tender" IS NOT NULL OR "sourceKind" = 'RETURN'),
  ADD CONSTRAINT "CustomerRefund_paid_has_date_chk"
    CHECK ("status" <> 'PAID' OR "refundedAt" IS NOT NULL);

-- CreateIndex
CREATE UNIQUE INDEX "CustomerRefund_returnId_key" ON "CustomerRefund"("returnId");

-- CreateIndex
CREATE INDEX "CustomerRefund_tenantId_refundedAt_idx" ON "CustomerRefund"("tenantId", "refundedAt");

-- CreateIndex
CREATE INDEX "CustomerRefund_tenantId_registerKey_refundedAt_idx" ON "CustomerRefund"("tenantId", "registerKey", "refundedAt");

-- CreateIndex
CREATE INDEX "CustomerRefund_tenantId_status_idx" ON "CustomerRefund"("tenantId", "status");

-- CreateIndex
CREATE INDEX "CustomerRefund_customerId_idx" ON "CustomerRefund"("customerId");

-- CreateIndex
CREATE INDEX "CustomerRefund_advancePaymentId_idx" ON "CustomerRefund"("advancePaymentId");

-- CreateIndex
CREATE INDEX "CustomerRefund_creditNoteId_idx" ON "CustomerRefund"("creditNoteId");

-- CreateIndex
CREATE INDEX "CustomerRefund_againstDayCloseId_idx" ON "CustomerRefund"("againstDayCloseId");

-- CreateIndex
CREATE INDEX "CustomerRefund_invoiceId_idx" ON "CustomerRefund"("invoiceId");

-- CreateIndex
CREATE INDEX "CustomerRefund_orderId_idx" ON "CustomerRefund"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "CustomerRefund_tenantId_idempotencyKey_key" ON "CustomerRefund"("tenantId", "idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "CustomerRefund_tenantId_refundNumber_key" ON "CustomerRefund"("tenantId", "refundNumber");

-- AddForeignKey
ALTER TABLE "CustomerRefund" ADD CONSTRAINT "CustomerRefund_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustomerRefund" ADD CONSTRAINT "CustomerRefund_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustomerRefund" ADD CONSTRAINT "CustomerRefund_returnId_fkey" FOREIGN KEY ("returnId") REFERENCES "Return"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustomerRefund" ADD CONSTRAINT "CustomerRefund_advancePaymentId_fkey" FOREIGN KEY ("advancePaymentId") REFERENCES "AdvancePayment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustomerRefund" ADD CONSTRAINT "CustomerRefund_creditNoteId_fkey" FOREIGN KEY ("creditNoteId") REFERENCES "CreditNote"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustomerRefund" ADD CONSTRAINT "CustomerRefund_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustomerRefund" ADD CONSTRAINT "CustomerRefund_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

COMMIT;
