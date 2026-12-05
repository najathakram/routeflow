-- W-1469 H-4a (BRIEF W-1503, lead ruling 11-30 09:23Z), DB Sitting 2, SCHEMA ONLY: "OperatorPermissionGroup" += PAYMENT_SPLIT (last,
-- after COUNTER from 20261201000100). Nothing else is in this folder. A value added in a transaction cannot be used in it, and nothing
-- here uses it. No CHECK, default or stamp names the new value: the "deniedPermissionGroups" and "StaffRole"."deniedGroups" defaults
-- stay {BAD_DEBT}. The group is denied to every operator at the check, not by a stored row: with no grant record it is denied
-- (OPERATOR_GRANT_REQUIRED_GROUPS in `groupsFromDenied`, R-559), and it is not editable (`GROUP_INTRODUCED.PAYMENT_SPLIT`) until A3.
-- The one server write to a deny list pushes `operatorEntryStamp`, which never stamps a grant-required group, so no row can hold the
-- value, and a client generated without it never reads it (no P2023 window, unlike COUNTER's stamp folder).
--
-- LOCK PROFILE: a lock on the enum type only, no table, no DML blocked. Fails only on lock_timeout.
--
-- DEPLOY ORDER (L-184): Sitting 2, after 20261201000100 (it adds COUNTER, which this value follows) and 20261201000300. Fresh backup,
-- `prod-migrate.mjs`, merge, then `schema-drift.mjs` exit 0.
--
-- RECOVERY: `prisma migrate resolve --rolled-back 20261201000400_payment_split_permission_group` from apps/api (only for a FAILED
--   apply), then re-run. NEVER `--applied`. One retry.
--
-- ROLLBACK: none. An enum value cannot be dropped; it stays, unused and harmless.

BEGIN;
SET LOCAL lock_timeout = '5s';

-- AlterEnum
ALTER TYPE "OperatorPermissionGroup" ADD VALUE 'PAYMENT_SPLIT';

COMMIT;
