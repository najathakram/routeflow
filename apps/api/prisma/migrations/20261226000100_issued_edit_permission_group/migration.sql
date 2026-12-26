-- W-2915: the "Change sent invoices" permission group. ADD VALUE only: no row is written and no column changes.
-- Goes to production BEFORE the code that knows the value (a switch-off writes it into "User"."deniedPermissionGroups").
-- A client generated without the value fails to read a row that holds it, so switch it back on for everyone before
-- rolling the API back behind this change. A Postgres enum value cannot be dropped.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TYPE "OperatorPermissionGroup" ADD VALUE 'ISSUED_EDIT';

COMMIT;
