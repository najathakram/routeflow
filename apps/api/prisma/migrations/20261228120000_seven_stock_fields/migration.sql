-- W-3345: seven empty columns for the stock design (decision record of 2026-12-28). Nothing reads or writes them yet.
-- All nullable, no default, no backfill, no index. Every existing row keeps NULL, and NULL means "as today":
--   "OrderItem"."packAtSale"       the product's pack on the day of the sale. NULL = not known (old line): sized as before.
--   "OrderItem"."outPieces"        pieces of this line off the shelf for this sale. NULL = read from qty and deliveredQty as today.
--   "OrderItem"."backPieces"       pieces put back by a cut nobody explained, not yet named by a return. NULL = none.
--   "OrderItem"."saidBackPieces"   the same, put back by an answer. NULL = none.
--   "OrderItem"."keptPieces"       pieces off the bill that the customer has. NULL = none.
--   "ReturnItem"."alreadyBack"     for which other line some of the pieces count. NULL = all count for the item's own line.
--   "VendorBillItem"."alreadyIn"   on which paper the goods came in already. NULL = the bill books its goods in full.
--
-- CHECKS: "<> 'NaN'" on the four DECIMAL columns, the house rule for every new one (SA-816 (d)1). NOT VALID: the columns are
-- all NULL, so there is nothing to scan; new and changed rows are checked at once.
--
-- LOCK PROFILE: catalog-only changes, no row is read or rewritten, whatever the size of the table. ACCESS EXCLUSIVE on the
-- three tables, held to COMMIT (milliseconds). The three locks are taken together or not at all (NOWAIT, retried for about
-- 10 s): waiting for the second while holding the first could deadlock with a save that uses both, and that save would be
-- lost. While it retries it holds nothing and nobody queues behind it.
-- ON A TIMEOUT (one of the tables was in use on every try) nothing has changed. The folder is recorded as failed and the next
-- deploy is refused with P3009. Then: prod-migrate-resolve.mjs 20261228120000_seven_stock_fields (with its own owner yes),
-- and run prod-migrate.mjs again. NEVER `--applied`.
--
-- DEPLOY ORDER (L-184): migrate FIRST, `schema-drift.mjs` exit 0 from this PR's tree, merge SECOND. The API live before the
-- merge does not know the columns and works with them there. The client of this PR selects them on every read, so it must
-- never meet a database without them.
-- ROLLBACK: not needed; empty columns do no harm. Only on an SA ruling, after the code that knows them is gone:
--   ALTER TABLE ... DROP COLUMN ... (which drops its CHECK with it).

BEGIN;
SET LOCAL lock_timeout = '5s';

-- All three locks at once, or none (see LOCK PROFILE).
DO $$
BEGIN
  FOR attempt IN 1..100 LOOP
    BEGIN
      LOCK TABLE "OrderItem", "ReturnItem", "VendorBillItem" IN ACCESS EXCLUSIVE MODE NOWAIT;
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 100 THEN RAISE; END IF;
      PERFORM pg_sleep(0.1);
    END;
  END LOOP;
END $$;

-- AlterTable
ALTER TABLE "OrderItem"
  ADD COLUMN "packAtSale" INTEGER,
  ADD COLUMN "outPieces" DECIMAL(10,3),
  ADD COLUMN "backPieces" DECIMAL(10,3),
  ADD COLUMN "saidBackPieces" DECIMAL(10,3),
  ADD COLUMN "keptPieces" DECIMAL(10,3);

-- AlterTable
ALTER TABLE "ReturnItem" ADD COLUMN "alreadyBack" JSONB;

-- AlterTable
ALTER TABLE "VendorBillItem" ADD COLUMN "alreadyIn" JSONB;

-- reason: new, all-null columns; NOT VALID skips the scan, new rows are checked at once.
ALTER TABLE "OrderItem"
  ADD CONSTRAINT "OrderItem_outPieces_not_nan" CHECK ("outPieces" <> 'NaN'::numeric) NOT VALID,
  ADD CONSTRAINT "OrderItem_backPieces_not_nan" CHECK ("backPieces" <> 'NaN'::numeric) NOT VALID,
  ADD CONSTRAINT "OrderItem_saidBackPieces_not_nan" CHECK ("saidBackPieces" <> 'NaN'::numeric) NOT VALID,
  ADD CONSTRAINT "OrderItem_keptPieces_not_nan" CHECK ("keptPieces" <> 'NaN'::numeric) NOT VALID;

COMMIT;
