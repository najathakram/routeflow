-- W-1496 T3a-1 (SA-1548 D2 + D4, SA-1550; folder 1 of 2, SCHEMA ONLY): named staff roles, the saved-layout table and the COUNTER
-- permission group. Nothing in the app reads or writes any of it yet (T3b, T3c, T7c and T8b own the readers); the tables ship empty and dark.
--   "StaffRole"                new table, one named permission template per business. Unique ("tenantId","name") and ("tenantId","id")
--                              (the second is the target of the composite foreign key below), index ("tenantId"), FK to "Tenant" ON
--                              DELETE CASCADE, CHECK "StaffRole_capabilities_disjoint" (a capability is denied or granted, never both).
--                              "deniedGroups" defaults to {BAD_DEBT}, as a new OPERATOR does.
--   "User"                     += "staffRoleId" TEXT NULL and "staffRoleBasisName" TEXT NULL (nothing writes it yet), += "deniedCapabilities"
--                              and "grantedCapabilities" TEXT[] NOT NULL DEFAULT '{}' (constant default: metadata only, no rewrite; NOT
--                              NULL because old code serves between this migration and the deploy). Composite FK ("tenantId","staffRoleId")
--                              -> "StaffRole"("tenantId","id") ON DELETE RESTRICT ON UPDATE RESTRICT (SA-1550 #4: a role of another business can never be
--                              linked, deleting a linked role is refused, and changing a linked role's "tenantId" is refused so it can never move a user to
--                              another business; NEVER SET NULL or CASCADE, either would rewrite "User"."tenantId"). CHECKs
--                              "User_capabilities_disjoint" and "User_staffRoleId_tenant_chk" (a MATCH SIMPLE key skips a NULL tenantId,
--                              so a linked user must have one). Index ("tenantId","staffRoleId").
--                              Trigger "User_staffRole_tenant_lock" (BEFORE INSERT OR UPDATE OF "tenantId","staffRoleId", function
--                              "user_staff_role_tenant_lock"): a user is created unlinked (an INSERT with a "staffRoleId" is refused:
--                              a relation connect on create takes "tenantId" from the role, which no row check can tell from a create
--                              in that business); a user's "tenantId" never changes while a role link is set before or
--                              after the write, and is never set to NULL by a direct write (pg_trigger_depth() = 1); only the
--                              "Tenant" ON DELETE SET NULL cascade, which runs one trigger level down, may clear it. The FK key shares "tenantId", so a Prisma relation write on "staffRole" (connect,
--                              disconnect) sets both columns at once, which the composite FK alone cannot tell from a legal row. The
--                              link is written only as the scalar "staffRoleId" (pinned by staff-role-link-writes.pin.spec.ts).
--                              T3c (the first writer) creates a user, then links it with the scalar UPDATE, in ONE transaction.
--                              No writer creates a linked user today (seeds, scripts, e2e fixtures and factories checked 12-01).
--   "SurfaceKind", "SurfaceScope"  new enums. "SurfaceLayout" new table, unique ("tenantId","surface","scope","scopeId"), FK to "Tenant"
--                              ON DELETE CASCADE, "scopeId" plain text (no FK), CHECK "SurfaceLayout_tenant_scope_chk" (a TENANT row's
--                              scopeId is its tenantId), "doc" JSONB.
--   "OperatorPermissionGroup"  += COUNTER (last). The "deniedPermissionGroups" column default stays {BAD_DEBT}.
-- Prisma cannot model a CHECK; the four CHECKs are added by hand (the drift check ignores them, as it does InvoiceWriteOffEvent's). The
-- CHECKs and the composite FK go in NOT VALID and are VALIDATEd in the same file (every pre-existing row satisfies them).
-- The new enum value is only ADDED here. Using it (copying an ORDERS deny onto COUNTER) is folder 2,
-- 20261201000900_counter_group_stamp (another PR), because a value added in a transaction cannot be used until that transaction commits
-- ("unsafe use of new value").
--
-- Prisma cannot model a trigger either; the drift check ignores it, as it does the legacy-import tenant guard's.
--
-- Additive only: two new empty tables, five defaulted-or-nullable columns, two enums, one enum value, one trigger function and its
-- trigger. Nothing dropped or rewritten.
-- LOCK PROFILE: ONE transaction. Every statement on "User" is grouped at the end (after both new tables, their indexes and their
-- "Tenant" foreign keys), but the ACCESS EXCLUSIVE lock the ADD COLUMNs take on "User" is held until COMMIT, across the non-concurrent
-- CREATE INDEX, the foreign-key add and every VALIDATE CONSTRAINT scan of "User" (Squawk does not gate any of it here). The ADD COLUMNs
-- are metadata only (no rewrite); at thousands of rows the whole hold is sub-second. SHARE ROW EXCLUSIVE on "Tenant" for the two
-- foreign keys, a lock on the enum type for ADD VALUE.
-- `SET LOCAL lock_timeout = '5s'` bounds every wait; a timeout rolls the whole file back (recorded FAILED; recover with
-- `prisma migrate resolve --rolled-back 20261201000100_staff_roles_surface_layouts` from apps/api, then re-run; NEVER `--applied`).
-- DEPLOY ORDER (sitting; this folder goes to prod FIRST, folder 2 LAST):
--   1. backup, then prod-migrate folder 1 from the T3a-1 head;
--   2. merge both PRs;
--   3. wait until all deploys are SUCCESS;
--   4. apply folder 2 (20261201000900_counter_group_stamp) from merged master;
--   5. drift check exit 0.
-- Folder 2 never runs before the code that knows COUNTER is serving: it writes the value into OPERATOR deny lists, and a client
-- generated without it throws P2023 on every read of that column (login and refresh included), as BAD_DEBT did. This PR alone is safe:
-- nothing reads the value yet. Run folder 2's rollback SQL BEFORE any Railway rollback behind the deploy that carries COUNTER.
--
-- A hard delete of a "Tenant" fails closed while any user holds a role link: "User"."tenantId" is ON DELETE SET NULL, and the SET NULL
-- trips "User_staffRole_tenant_lock" (and "User_staffRoleId_tenant_chk"). Its unlinked users are cleared as before (the cascade is not
-- a direct write). Production deleteTenant is a soft delete; T3c and any cleanup path must clear the links first.
--
-- Rollback (nothing references the objects yet). Two cases:
--   (a) the apply FAILED (for example a lock_timeout): from apps/api run
--       `prisma migrate resolve --rolled-back 20261201000100_staff_roles_surface_layouts`, then re-run. NEVER `--applied`.
--       (`--rolled-back` works only for a FAILED apply; it refuses a folder that applied successfully.)
--   (b) deliberately reversing an APPLIED folder 1. Only possible while folder 2 (20261201000900) has not run and no deploy that
--       carries COUNTER is serving. Order: roll the api back FIRST, to a deploy that does not know the new columns (code that selects
--       whole "User" rows would fail after the drop), then run this as one transaction:
--   BEGIN; SET LOCAL lock_timeout = '5s';
--   DROP TRIGGER "User_staffRole_tenant_lock" ON "User"; DROP FUNCTION "user_staff_role_tenant_lock"();
--   ALTER TABLE "User" DROP CONSTRAINT "User_tenantId_staffRoleId_fkey", DROP CONSTRAINT "User_capabilities_disjoint",
--     DROP CONSTRAINT "User_staffRoleId_tenant_chk";
--   DROP INDEX "User_tenantId_staffRoleId_idx";
--   ALTER TABLE "User" DROP COLUMN "staffRoleId", DROP COLUMN "staffRoleBasisName", DROP COLUMN "deniedCapabilities", DROP COLUMN "grantedCapabilities";
--   DROP TABLE "StaffRole"; DROP TABLE "SurfaceLayout"; DROP TYPE "SurfaceKind"; DROP TYPE "SurfaceScope";
--   DELETE FROM "_prisma_migrations" WHERE migration_name = '20261201000100_staff_roles_surface_layouts';
--   COMMIT;
--   (a Postgres enum value cannot be dropped; COUNTER stays, unused, which is harmless once folder 2's rollback has run.)

BEGIN;
SET LOCAL lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "SurfaceKind" AS ENUM ('NAV', 'DASHBOARD');

-- CreateEnum
CREATE TYPE "SurfaceScope" AS ENUM ('TENANT', 'ROLE', 'USER');

-- AlterEnum
ALTER TYPE "OperatorPermissionGroup" ADD VALUE 'COUNTER';

-- CreateTable
CREATE TABLE "SurfaceLayout" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "surface" "SurfaceKind" NOT NULL,
    "scope" "SurfaceScope" NOT NULL,
    "scopeId" TEXT NOT NULL,
    "doc" JSONB NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SurfaceLayout_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StaffRole" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "deniedGroups" "OperatorPermissionGroup"[] NOT NULL DEFAULT ARRAY['BAD_DEBT']::"OperatorPermissionGroup"[],
    "deniedCapabilities" TEXT[] NOT NULL DEFAULT '{}',
    "grantedCapabilities" TEXT[] NOT NULL DEFAULT '{}',
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StaffRole_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SurfaceLayout_tenantId_surface_scope_scopeId_key" ON "SurfaceLayout"("tenantId", "surface", "scope", "scopeId");

-- CreateIndex
CREATE INDEX "StaffRole_tenantId_idx" ON "StaffRole"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "StaffRole_tenantId_name_key" ON "StaffRole"("tenantId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "StaffRole_tenantId_id_key" ON "StaffRole"("tenantId", "id");

-- AddForeignKey
ALTER TABLE "SurfaceLayout" ADD CONSTRAINT "SurfaceLayout_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StaffRole" ADD CONSTRAINT "StaffRole_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "deniedCapabilities" TEXT[] NOT NULL DEFAULT '{}',
ADD COLUMN     "grantedCapabilities" TEXT[] NOT NULL DEFAULT '{}',
ADD COLUMN     "staffRoleBasisName" TEXT,
ADD COLUMN     "staffRoleId" TEXT;

-- CreateIndex
CREATE INDEX "User_tenantId_staffRoleId_idx" ON "User"("tenantId", "staffRoleId");

-- AddForeignKey (NOT VALID, validated below)
ALTER TABLE "User" ADD CONSTRAINT "User_tenantId_staffRoleId_fkey" FOREIGN KEY ("tenantId", "staffRoleId") REFERENCES "StaffRole"("tenantId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT NOT VALID;

-- Hand-added CHECKs (Prisma cannot model them), NOT VALID then validated below.
ALTER TABLE "StaffRole" ADD CONSTRAINT "StaffRole_capabilities_disjoint" CHECK (NOT ("deniedCapabilities" && "grantedCapabilities")) NOT VALID;

ALTER TABLE "User" ADD CONSTRAINT "User_capabilities_disjoint" CHECK (NOT ("deniedCapabilities" && "grantedCapabilities")) NOT VALID;

ALTER TABLE "User" ADD CONSTRAINT "User_staffRoleId_tenant_chk" CHECK ("staffRoleId" IS NULL OR "tenantId" IS NOT NULL) NOT VALID;

ALTER TABLE "SurfaceLayout" ADD CONSTRAINT "SurfaceLayout_tenant_scope_chk" CHECK ("scope" <> 'TENANT' OR "scopeId" = "tenantId") NOT VALID;

-- Validate (every pre-existing row satisfies them: the lists and the link are new and empty)
ALTER TABLE "User" VALIDATE CONSTRAINT "User_tenantId_staffRoleId_fkey";
ALTER TABLE "StaffRole" VALIDATE CONSTRAINT "StaffRole_capabilities_disjoint";
ALTER TABLE "User" VALIDATE CONSTRAINT "User_capabilities_disjoint";
ALTER TABLE "User" VALIDATE CONSTRAINT "User_staffRoleId_tenant_chk";
ALTER TABLE "SurfaceLayout" VALIDATE CONSTRAINT "SurfaceLayout_tenant_scope_chk";

-- A user is created unlinked (an INSERT that carries a link is refused; link it afterwards with the scalar UPDATE). A user's business
-- never changes while a role link is set before or after the write, and no direct write sets it to NULL (a
-- relation disconnect on an unlinked user would); the Tenant delete cascade runs at trigger depth 2 and passes (see the header). Fires
-- only when an UPDATE names "tenantId" or "staffRoleId"; the scalar link write and the scalar clear keep "tenantId" and pass. The text
-- names the guard only.
CREATE FUNCTION "user_staff_role_tenant_lock"() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."staffRoleId" IS NOT NULL THEN
      RAISE EXCEPTION 'user_staff_role_tenant_lock' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."tenantId" IS DISTINCT FROM OLD."tenantId"
     AND (OLD."staffRoleId" IS NOT NULL OR NEW."staffRoleId" IS NOT NULL) THEN
    RAISE EXCEPTION 'user_staff_role_tenant_lock' USING ERRCODE = '23514';
  END IF;
  IF OLD."tenantId" IS NOT NULL AND NEW."tenantId" IS NULL AND pg_trigger_depth() = 1 THEN
    RAISE EXCEPTION 'user_staff_role_tenant_lock' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "User_staffRole_tenant_lock" BEFORE INSERT OR UPDATE OF "tenantId", "staffRoleId" ON "User" FOR EACH ROW EXECUTE FUNCTION "user_staff_role_tenant_lock"();

COMMIT;
