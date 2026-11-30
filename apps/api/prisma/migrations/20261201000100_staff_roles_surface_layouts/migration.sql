-- W-1496 T3a-1 (SA-1548 D2 + D4, SA-1550; folder 1 of 2, SCHEMA ONLY): named staff roles, the saved-layout table and the COUNTER
-- permission group. Nothing in the app reads or writes any of it yet (T3b, T3c, T7c and T8b own the readers); the tables ship empty and dark.
--   "StaffRole"                new table, one named permission template per business. Unique ("tenantId","name") and ("tenantId","id")
--                              (the second is the target of the composite foreign key below), index ("tenantId"), FK to "Tenant" ON
--                              DELETE CASCADE, CHECK "StaffRole_capabilities_disjoint" (a capability is denied or granted, never both).
--                              "deniedGroups" defaults to {BAD_DEBT}, as a new OPERATOR does.
--   "User"                     += "staffRoleId" TEXT NULL and "staffRoleBasisName" TEXT NULL (nothing writes it yet), += "deniedCapabilities"
--                              and "grantedCapabilities" TEXT[] NOT NULL DEFAULT '{}' (constant default: metadata only, no rewrite; NOT
--                              NULL because old code serves between this migration and the deploy). Composite FK ("tenantId","staffRoleId")
--                              -> "StaffRole"("tenantId","id") ON DELETE RESTRICT (SA-1550 #4: a role of another business can never be
--                              linked, and deleting a linked role is refused; NEVER SET NULL, it would null "User"."tenantId"). CHECKs
--                              "User_capabilities_disjoint" and "User_staffRoleId_tenant_chk" (a MATCH SIMPLE key skips a NULL tenantId,
--                              so a linked user must have one). Index ("tenantId","staffRoleId").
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
-- Additive only: two new empty tables, five defaulted-or-nullable columns, two enums, one enum value. Nothing dropped or rewritten.
-- LOCK PROFILE: ONE transaction. A brief ACCESS EXCLUSIVE on "User" for the ADD COLUMNs (metadata only, no rewrite) and the non-concurrent
-- CREATE INDEX (a scan of "User", a table of thousands of rows; Squawk does not gate it here), SHARE ROW EXCLUSIVE on "User" and
-- "Tenant" for the foreign keys, a lock on the enum type for ADD VALUE; VALIDATE CONSTRAINT scans "User" once per constraint.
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
-- Rollback (nothing references the objects yet):
--   ALTER TABLE "User" DROP CONSTRAINT "User_tenantId_staffRoleId_fkey", DROP CONSTRAINT "User_capabilities_disjoint",
--     DROP CONSTRAINT "User_staffRoleId_tenant_chk";
--   DROP INDEX "User_tenantId_staffRoleId_idx";
--   ALTER TABLE "User" DROP COLUMN "staffRoleId", DROP COLUMN "staffRoleBasisName", DROP COLUMN "deniedCapabilities", DROP COLUMN "grantedCapabilities";
--   DROP TABLE "StaffRole"; DROP TABLE "SurfaceLayout"; DROP TYPE "SurfaceKind"; DROP TYPE "SurfaceScope";
--   (a Postgres enum value cannot be dropped; COUNTER stays, unused, which is harmless once folder 2's rollback has run.)

BEGIN;
SET LOCAL lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "SurfaceKind" AS ENUM ('NAV', 'DASHBOARD');

-- CreateEnum
CREATE TYPE "SurfaceScope" AS ENUM ('TENANT', 'ROLE', 'USER');

-- AlterEnum
ALTER TYPE "OperatorPermissionGroup" ADD VALUE 'COUNTER';

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "deniedCapabilities" TEXT[] NOT NULL DEFAULT '{}',
ADD COLUMN     "grantedCapabilities" TEXT[] NOT NULL DEFAULT '{}',
ADD COLUMN     "staffRoleBasisName" TEXT,
ADD COLUMN     "staffRoleId" TEXT;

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

-- CreateIndex
CREATE INDEX "User_tenantId_staffRoleId_idx" ON "User"("tenantId", "staffRoleId");

-- AddForeignKey
ALTER TABLE "SurfaceLayout" ADD CONSTRAINT "SurfaceLayout_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StaffRole" ADD CONSTRAINT "StaffRole_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey (NOT VALID, validated below)
ALTER TABLE "User" ADD CONSTRAINT "User_tenantId_staffRoleId_fkey" FOREIGN KEY ("tenantId", "staffRoleId") REFERENCES "StaffRole"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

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

COMMIT;
