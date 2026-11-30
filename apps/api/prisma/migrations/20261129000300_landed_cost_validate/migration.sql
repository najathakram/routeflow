-- W-1483 P2 (SA-1341 Amendment 1), folder 3 of 3: VALIDATE the two "StockMovement" CHECKs that folder 2
-- ("20261129000200_landed_cost_posting") added NOT VALID. Nothing else is in this folder.
--   "StockMovement_costValue_iff_landed"   (("type" = 'LANDED_COST') = ("costValue" IS NOT NULL))
--   "StockMovement_costValue_not_nan"      "costValue" <> 'NaN'::numeric
-- Every existing row has a NULL costValue and a type other than LANDED_COST, so both hold for every row.
--
-- LOCK PROFILE: its OWN transaction, so no ACCESS EXCLUSIVE from an ADD COLUMN is held while the scan runs. VALIDATE CONSTRAINT takes
-- SHARE UPDATE EXCLUSIVE on "StockMovement": reads and writes of stock movements continue during each scan (only DDL, VACUUM and
-- another VALIDATE wait). `SET LOCAL lock_timeout = '5s'` bounds the one wait for that lock. A timeout rolls this file back (recorded
-- FAILED) and leaves folders 1 and 2 applied, with the constraints already enforced on every new row; recover with
-- `prisma migrate resolve --rolled-back 20261129000300_landed_cost_validate` (through prod-migrate-resolve.mjs, with its own owner yes),
-- then re-run this folder alone. NEVER `--applied`.
--
-- DEPLOY ORDER (L-184): the sitting runs folders 1, 2 and 3 in one `prod-migrate.mjs` pass, then `schema-drift.mjs` exit 0, THEN merge.
-- ROLLBACK: none needed; a validated CHECK is dropped with the column (see folder 2's rollback).

BEGIN;
SET LOCAL lock_timeout = '5s';

-- ValidateConstraint
ALTER TABLE "StockMovement" VALIDATE CONSTRAINT "StockMovement_costValue_iff_landed";

-- ValidateConstraint
ALTER TABLE "StockMovement" VALIDATE CONSTRAINT "StockMovement_costValue_not_nan";

COMMIT;
