-- W-1496 T3a-2 (SA-1550 point 6, SA-1548 D2; counter = SA-930 Q3; folder 2 of 2, DATA): COUNTER is denied wherever ORDERS is denied.
-- Folder 1 (20261201000100_staff_roles_surface_layouts) added the OperatorPermissionGroup value COUNTER; this file is the first USE of
-- it, so it must be a later transaction ("unsafe use of new value" otherwise).
-- FOLDER NAME: was 20261201000900, then 20261202000200 (12-02), now 20261206000300 so it sorts after every applied folder (prod has run up to 20261204 and 20261206000100); folder 1's
-- applied header still names it 20261201000900, and that file stays as applied.
--   One UPDATE of "User": every row whose deny list holds ORDERS and does not yet hold COUNTER gets COUNTER appended, and its
--   "permissionsVersion" is bumped, as every write to the deny list does (the compare-and-set token), so a stale permissions editor is
--   refused rather than silently overwriting the new list.
-- There is NO role filter on purpose (a row of any role that denies ORDERS is stamped, as the BAD_DEBT stamp reasoned). Idempotent: a row
-- that already denies COUNTER is left alone. The "deniedPermissionGroups" column default is NOT changed (it stays {BAD_DEBT}).
-- No row is deleted; no group a user holds or lacks is changed except COUNTER.
--
-- LOCK PROFILE: ONE transaction. Row locks only, on the "User" rows that deny ORDERS (a business's operators: tens, not millions); no DDL,
-- no table lock. `SET LOCAL lock_timeout = '5s'` bounds the waits; a timeout rolls the whole file back (recorded FAILED; recover with
-- `prisma migrate resolve --rolled-back 20261206000300_counter_group_stamp` from apps/api, then re-run; NEVER `--applied`).
-- DEPLOY ORDER (sitting):
--   1. backup;
--   2. prod-migrate folder 1 (20261201000100_staff_roles_surface_layouts) from the T3a-1 head;
--   3. merge both PRs (T3a-1 and this one);
--   4. wait until every deploy on the merge commit is SUCCESS;
--   5. apply this folder from the merged master sha (`prod-migrate.mjs`);
--   6. drift check exit 0.
-- NEVER run this folder before the code that knows COUNTER is serving: it writes the value into deny lists, and a client generated
-- without it throws P2023 on any "User" read whose list holds COUNTER (login and refresh included), as BAD_DEBT did. NEVER run
-- `prod-migrate.mjs` from a tree where folder 1 is unapplied.
-- This folder ships even if the census count is zero (ORDERS-denied rows may appear before the sitting; the stamp is also the record
-- that the rule exists). T3b's merge gate re-counts "ORDERS denied and COUNTER not denied" and needs 0.
-- The api must never be rolled back to a deploy that predates COUNTER while this folder stands: that recreates the P2023 fault.
-- Run this folder's rollback SQL (below) BEFORE any Railway rollback behind the deploy that carries COUNTER.
--
-- Rollback. REQUIRED before any Railway rollback behind the deploy that carries COUNTER (not optional cleanup):
--   BEGIN;
--   SET LOCAL lock_timeout = '5s';
--   UPDATE "User" SET "deniedPermissionGroups" = array_remove("deniedPermissionGroups", 'COUNTER'::"OperatorPermissionGroup"),
--          "permissionsVersion" = "permissionsVersion" + 1
--    WHERE 'COUNTER'::"OperatorPermissionGroup" = ANY("deniedPermissionGroups");
--   COMMIT;
-- The folder STAYS recorded as applied in "_prisma_migrations" (do NOT delete its row): a deleted row lets a later `prod-migrate.mjs`
-- re-apply this folder, possibly before the deploy that carries COUNTER is back, which recreates the P2023 fault. `prisma migrate
-- resolve --rolled-back` is only for a FAILED apply (above), never for this.
-- The rollback UPDATE also strips every COUNTER deny written after this folder ran. On this base nothing writes COUNTER: T0
-- (operator-permissions-write.ts) keeps COUNTER's stored state and nothing derives it from ORDERS (#5171), so only T3b writes it. If a
-- later deploy does write it, run the rollback UPDATE ONCE MORE when the old
-- deploy reaches SUCCESS, to strip those values (otherwise P2023 at login).
-- When the deploy that carries COUNTER is back after a rollback, run this folder's forward UPDATE (below) by hand, in the same
-- BEGIN / SET LOCAL lock_timeout / COMMIT wrapper: `migrate deploy` will not run a folder recorded as applied. It is safe to repeat.

BEGIN;
SET LOCAL lock_timeout = '5s';

-- Data
UPDATE "User"
   SET "deniedPermissionGroups" = array_append("deniedPermissionGroups", 'COUNTER'::"OperatorPermissionGroup"),
       "permissionsVersion" = "permissionsVersion" + 1
 WHERE 'ORDERS'::"OperatorPermissionGroup" = ANY("deniedPermissionGroups")
   AND NOT ('COUNTER'::"OperatorPermissionGroup" = ANY("deniedPermissionGroups"));

COMMIT;
