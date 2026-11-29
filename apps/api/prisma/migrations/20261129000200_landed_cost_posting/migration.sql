-- W-1483 P2 (SA-1341, SA-1540 3.3 / 3.4), folder 2 of 2: the landed-cost posting schema. Migration only: nothing reads or writes any of it yet.
--   "PurchaseOrderChargePostingMode"  CAPITALISED | EXPENSED_STANDARD | EXPENSED_NO_STOCK | EXPENSED_LEDGER_GAP
--   "StockMovement"."costValue"       DECIMAL(12,2) NULL. No default, no backfill. Old rows stay NULL and are not LANDED_COST.
--   "PurchaseOrderCharge"."postRequestedAt" / "postedAt"   TIMESTAMP(3) NULL. P4b's queue writes the first, its poster the second.
--   "PurchaseOrderChargePosting"      append-only: one row per posted allocation share (P4b writes it, P5 reads it). "tenantId" NOT NULL.
--                                     FKs: "Tenant" RESTRICT; chargeAllocationId -> "PurchaseOrderChargeAllocation" RESTRICT (a posted allocation
--                                     can never be deleted: the unposted-only rebuild at Post stays legal, and a PO with posted charges cannot
--                                     be cascade-deleted); "Product" RESTRICT; stockMovementId -> "StockMovement" RESTRICT; self reversesPostingId
--                                     RESTRICT; "User" SET NULL (created by).
--   CHECKs (raw SQL; Prisma does not model them):
--     "StockMovement_costValue_iff_landed"                (("type" = 'LANDED_COST') = ("costValue" IS NOT NULL))   NOT VALID, then VALIDATE
--     "StockMovement_costValue_not_nan"                   "costValue" <> 'NaN'::numeric                           NOT VALID, then VALIDATE
--     "PurchaseOrderCharge_posted_after_requested"        "postedAt" IS NULL OR "postRequestedAt" IS NOT NULL
--     "PurchaseOrderChargePosting_parts_sum_allocated"    "toStock" + "toOpenOrders" + "toCogs" = "allocated"
--     "PurchaseOrderChargePosting_not_self"               "reversesPostingId" <> "id"
--     "PurchaseOrderChargePosting_expensed_no_stock"      "toStock" = 0 OR "mode" = 'CAPITALISED'   (an expensed mode books nothing to stock)
--     SA-816 (d)1 NaN guards, one per NUMERIC column of the posting table (Postgres sorts NaN above every number and NaN = NaN is true, so the
--     sum CHECK alone lets an all-NaN row through): "PurchaseOrderChargePosting_<col>_not_nan" for allocated, toStock, toOpenOrders, toCogs,
--     received, inStock, openOrderPieces, alreadyInvoiced; each CHECK ("<col>" <> 'NaN'::numeric), ALTER TABLE right after CREATE TABLE
--     (the table is new and empty, so nothing is scanned).
--   Unique: "reversesPostingId" (one reversal per posting). Indexes: ("tenantId","effectiveAt") for P5's window read; one each on
--     "chargeAllocationId", "productId", "stockMovementId", "createdById".
--
-- Additive only: one enum, one new empty table, one nullable column on "StockMovement" (metadata-only ADD COLUMN, no rewrite) and two on
-- "PurchaseOrderCharge" (a small table). Nothing dropped, rewritten or backfilled. The CHECKs on "StockMovement" are added NOT VALID and then
-- VALIDATEd in this folder: every existing row has a NULL costValue and a type other than LANDED_COST, so every row satisfies both.
--
-- LOCK PROFILE: ONE transaction. SHARE ROW EXCLUSIVE on "Tenant", "PurchaseOrderChargeAllocation", "Product" and "User" for the foreign keys of the
-- empty new table (each held to COMMIT), ACCESS EXCLUSIVE on "PurchaseOrderCharge" (two columns and a CHECK, over a small table). The
-- "StockMovement" statements run LAST, in this order: ALTER TABLE ADD COLUMN takes ACCESS EXCLUSIVE (blocks every read and write of stock
-- movements), ADD CONSTRAINT ... CHECK NOT VALID keeps it, VALIDATE CONSTRAINT takes SHARE UPDATE EXCLUSIVE and seq-scans the table (once per
-- CHECK), and the foreign key from the new table takes SHARE ROW EXCLUSIVE. ALL of these locks are held until COMMIT, NOT "brief": NOT VALID
-- then VALIDATE in one transaction gives no lock relief, so stock movements are blocked from the ADD COLUMN until COMMIT (two table scans
-- plus the COMMIT; po_receipts measured one such scan at 109 ms on 2M rows and 173 ms on 3M rows, warm). The only wait is the one for the
-- ADD COLUMN lock, bounded by lock_timeout 5s (readers queue behind it while it waits). The sitting reads the real row count and runs
-- this in a quiet window. A timeout rolls the whole file back (recorded FAILED; recover with
-- `prisma migrate resolve --rolled-back 20261129000200_landed_cost_posting` from apps/api, then re-run; NEVER `--applied`).
-- DEPLOY ORDER (L-184): folder 1 ("20261129000100_landed_cost_enums") must be applied first, because the CHECK names LANDED_COST. The
-- generated client selects "StockMovement"."costValue" on every stock movement read, so merge only after the owner sitting: fresh backup,
-- `prod-migrate.mjs` (folder 1, then this one), `schema-drift.mjs` exit 0, THEN merge.
-- Rollback (nothing references the objects yet):
--   ALTER TABLE "StockMovement" DROP COLUMN "costValue"; ALTER TABLE "PurchaseOrderCharge" DROP COLUMN "postRequestedAt", DROP COLUMN "postedAt";
--   DROP TABLE "PurchaseOrderChargePosting"; DROP TYPE "PurchaseOrderChargePostingMode";

BEGIN;
SET LOCAL lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "PurchaseOrderChargePostingMode" AS ENUM ('CAPITALISED', 'EXPENSED_STANDARD', 'EXPENSED_NO_STOCK', 'EXPENSED_LEDGER_GAP');

-- AlterTable: a small table; the CHECK holds for every existing row (both columns are NULL)
ALTER TABLE "PurchaseOrderCharge" ADD COLUMN     "postRequestedAt" TIMESTAMP(3),
ADD COLUMN     "postedAt" TIMESTAMP(3);

ALTER TABLE "PurchaseOrderCharge" ADD CONSTRAINT "PurchaseOrderCharge_posted_after_requested" CHECK ("postedAt" IS NULL OR "postRequestedAt" IS NOT NULL);

-- CreateTable
CREATE TABLE "PurchaseOrderChargePosting" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "chargeAllocationId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "allocated" DECIMAL(12,2) NOT NULL,
    "toStock" DECIMAL(12,2) NOT NULL,
    "toOpenOrders" DECIMAL(12,2) NOT NULL,
    "toCogs" DECIMAL(12,2) NOT NULL,
    "received" DECIMAL(10,3) NOT NULL,
    "inStock" DECIMAL(10,3) NOT NULL,
    "openOrderPieces" DECIMAL(10,3) NOT NULL,
    "alreadyInvoiced" DECIMAL(10,3) NOT NULL,
    "mode" "PurchaseOrderChargePostingMode" NOT NULL,
    "stockMovementId" TEXT,
    "reversesPostingId" TEXT,
    "effectiveAt" TIMESTAMP(3) NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PurchaseOrderChargePosting_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "PurchaseOrderChargePosting_parts_sum_allocated" CHECK ("toStock" + "toOpenOrders" + "toCogs" = "allocated"),
    CONSTRAINT "PurchaseOrderChargePosting_not_self" CHECK ("reversesPostingId" <> "id"),
    CONSTRAINT "PurchaseOrderChargePosting_expensed_no_stock" CHECK ("toStock" = 0 OR "mode" = 'CAPITALISED')
);

-- SA-816 (d)1: NaN guards (the sum CHECK lets NaN = NaN through); the table is new and empty, so nothing is scanned
ALTER TABLE "PurchaseOrderChargePosting"
  ADD CONSTRAINT "PurchaseOrderChargePosting_allocated_not_nan" CHECK ("allocated" <> 'NaN'::numeric),
  ADD CONSTRAINT "PurchaseOrderChargePosting_toStock_not_nan" CHECK ("toStock" <> 'NaN'::numeric),
  ADD CONSTRAINT "PurchaseOrderChargePosting_toOpenOrders_not_nan" CHECK ("toOpenOrders" <> 'NaN'::numeric),
  ADD CONSTRAINT "PurchaseOrderChargePosting_toCogs_not_nan" CHECK ("toCogs" <> 'NaN'::numeric),
  ADD CONSTRAINT "PurchaseOrderChargePosting_received_not_nan" CHECK ("received" <> 'NaN'::numeric),
  ADD CONSTRAINT "PurchaseOrderChargePosting_inStock_not_nan" CHECK ("inStock" <> 'NaN'::numeric),
  ADD CONSTRAINT "PurchaseOrderChargePosting_openOrderPieces_not_nan" CHECK ("openOrderPieces" <> 'NaN'::numeric),
  ADD CONSTRAINT "PurchaseOrderChargePosting_alreadyInvoiced_not_nan" CHECK ("alreadyInvoiced" <> 'NaN'::numeric);

-- CreateIndex
CREATE UNIQUE INDEX "PurchaseOrderChargePosting_reversesPostingId_key" ON "PurchaseOrderChargePosting"("reversesPostingId");

-- CreateIndex
CREATE INDEX "PurchaseOrderChargePosting_tenantId_effectiveAt_idx" ON "PurchaseOrderChargePosting"("tenantId", "effectiveAt");

-- CreateIndex
CREATE INDEX "PurchaseOrderChargePosting_chargeAllocationId_idx" ON "PurchaseOrderChargePosting"("chargeAllocationId");

-- CreateIndex
CREATE INDEX "PurchaseOrderChargePosting_productId_idx" ON "PurchaseOrderChargePosting"("productId");

-- CreateIndex
CREATE INDEX "PurchaseOrderChargePosting_stockMovementId_idx" ON "PurchaseOrderChargePosting"("stockMovementId");

-- CreateIndex
CREATE INDEX "PurchaseOrderChargePosting_createdById_idx" ON "PurchaseOrderChargePosting"("createdById");

-- AddForeignKey
ALTER TABLE "PurchaseOrderChargePosting" ADD CONSTRAINT "PurchaseOrderChargePosting_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseOrderChargePosting" ADD CONSTRAINT "PurchaseOrderChargePosting_chargeAllocationId_fkey" FOREIGN KEY ("chargeAllocationId") REFERENCES "PurchaseOrderChargeAllocation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseOrderChargePosting" ADD CONSTRAINT "PurchaseOrderChargePosting_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseOrderChargePosting" ADD CONSTRAINT "PurchaseOrderChargePosting_reversesPostingId_fkey" FOREIGN KEY ("reversesPostingId") REFERENCES "PurchaseOrderChargePosting"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseOrderChargePosting" ADD CONSTRAINT "PurchaseOrderChargePosting_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- StockMovement LAST: every statement below takes a lock on "StockMovement" that is held until COMMIT, so they run after all the other work.
-- AlterTable: metadata only (nullable, no default); no rewrite and no backfill
ALTER TABLE "StockMovement" ADD COLUMN     "costValue" DECIMAL(12,2);

-- The two CHECKs: NOT VALID, then VALIDATE (every existing row has a NULL costValue and a type other than LANDED_COST)
ALTER TABLE "StockMovement" ADD CONSTRAINT "StockMovement_costValue_iff_landed" CHECK ((("type" = 'LANDED_COST') = ("costValue" IS NOT NULL))) NOT VALID;

ALTER TABLE "StockMovement" ADD CONSTRAINT "StockMovement_costValue_not_nan" CHECK ("costValue" <> 'NaN'::numeric) NOT VALID;

ALTER TABLE "StockMovement" VALIDATE CONSTRAINT "StockMovement_costValue_iff_landed";

ALTER TABLE "StockMovement" VALIDATE CONSTRAINT "StockMovement_costValue_not_nan";

-- AddForeignKey: the new table is empty, so nothing is scanned; it takes SHARE ROW EXCLUSIVE on "StockMovement"
ALTER TABLE "PurchaseOrderChargePosting" ADD CONSTRAINT "PurchaseOrderChargePosting_stockMovementId_fkey" FOREIGN KEY ("stockMovementId") REFERENCES "StockMovement"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

COMMIT;
