-- W-1483 P2 (SA-1341, SA-1540 3.3), folder 1 of 3: "MovementType" += LANDED_COST and "PurchaseOrderChargeBasis" += MANUAL.
-- Nothing else is in this folder, and nothing writes either value yet (P3 writes LANDED_COST; MANUAL stays refused by the charge writer
-- until its own follow-up). A value added in a transaction cannot be used in it, and folder 2 ("20261129000200_landed_cost_posting")
-- names LANDED_COST in a CHECK, so the values are added, committed and applied here, alone.
--
-- LOCK PROFILE: a lock on each enum type only, no table, no DML blocked. Fails only on lock_timeout.
--
-- DEPLOY ORDER (L-184): migrate FIRST, merge SECOND, with folders 2 and 3: this folder, then folders 2 and 3 (one pass), then `schema-drift.mjs` exit 0.
--
-- RECOVERY: prisma migrate resolve --rolled-back 20261129000100_landed_cost_enums (through prod-migrate-resolve.mjs, with its own
--   owner yes), then the sitting's steps again at least 15 minutes later. Folders 2 and 3 are never run before this one is applied. NEVER --applied.
--
-- ROLLBACK (only on an SA ruling): none. An enum value cannot be dropped; it stays, harmless.

BEGIN;
SET LOCAL lock_timeout = '5s';

-- AlterEnum
ALTER TYPE "MovementType" ADD VALUE 'LANDED_COST';

-- AlterEnum
ALTER TYPE "PurchaseOrderChargeBasis" ADD VALUE 'MANUAL';

COMMIT;
