-- W-3965: when a sale line's price was chosen. Two empty columns; nothing reads or writes them yet.
-- Nullable, no default, no backfill, no index. Every existing row keeps NULL, and NULL means: the price is as old as the line
-- ("createdAt"). Written later in two cases only: another price on an existing line, and a copy of a line.
--
-- LOCK PROFILE: catalog-only changes, no row is read or rewritten, whatever the size of the table. ACCESS EXCLUSIVE on both
-- tables, held to COMMIT (milliseconds). The two locks are taken together or not at all (NOWAIT, retried for about 10 s):
-- waiting for the second while holding the first could deadlock with a save that uses both, and that save would be lost.
-- While it retries it holds nothing and nobody queues behind it.
-- ON A TIMEOUT (one of the tables was in use on every try) nothing has changed. The folder is recorded as failed and the next
-- deploy is refused with P3009. Then: prod-migrate-resolve.mjs 20270101140000_line_priced_at (with its own owner yes),
-- and run prod-migrate.mjs again. NEVER `--applied`.
--
-- DEPLOY ORDER (L-184): migrate FIRST, `schema-drift.mjs` exit 0 from this PR's tree, merge SECOND. The API live before the
-- merge does not know the columns and works with them there. The client of this PR selects them on every read, so it must
-- never meet a database without them.
-- ROLLBACK: not needed; empty columns do no harm. Only on an SA ruling, after the code that knows them is gone:
--   ALTER TABLE ... DROP COLUMN "pricedAt".

BEGIN;
SET LOCAL lock_timeout = '5s';

-- Both locks at once, or none (see LOCK PROFILE).
DO $$
BEGIN
  FOR attempt IN 1..100 LOOP
    BEGIN
      LOCK TABLE "OrderItem", "InvoiceItem" IN ACCESS EXCLUSIVE MODE NOWAIT;
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 100 THEN RAISE; END IF;
      PERFORM pg_sleep(0.1);
    END;
  END LOOP;
END $$;

-- AlterTable
ALTER TABLE "OrderItem" ADD COLUMN "pricedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "InvoiceItem" ADD COLUMN "pricedAt" TIMESTAMP(3);

COMMIT;
