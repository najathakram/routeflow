import { uniqueViolationConstraints } from "../common/prisma-unique";
import { ConflictException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import type { CatalogTx } from "./product-catalog-sync";
import { selfJoined } from "./product-parent";
import { stripParentPrefix } from "./product-variant-name";
import { sameAnyCase } from "../common/any-case";

/**
 * SA-603a (a) / SA-603b: a product name is unique among ACTIVE products of its scope (standalone, or siblings of one
 * parent), case-insensitively. An inactive product never blocks a name. The check runs under an xact advisory lock keyed
 * `(tenantId, parentScope, lower(name))` so two concurrent creates cannot both pass; the two active-only partial unique
 * indexes are the DB backstop (P2002 on either maps to the same 409 via `mapNameUniqueViolation`).
 */
const NAME_LOCK_FAMILY = "product-name";

/** The names of the two active-only partial uniques the Sitting-B bundle creates (SA-603b). */
const NAME_CONSTRAINT_NAMES: ReadonlySet<string> = new Set([
  "Product_tenant_root_name_active_key",
  "Product_tenant_parent_name_active_key",
]);

export function nameTakenMessage(name: string, hasParent: boolean): string {
  return hasParent
    ? `A variant named "${name}" already exists for this product`
    : `A product named "${name}" already exists`;
}

/**
 * W-3743: who already has this name. `name` is the shown name; an old short row holds it by its stored label ("Mint"), as
 * it always did, whatever flavor stands beside that.
 */
export function sameNameWhere(
  parentProductId: string | null,
  name: string,
  family: string | null | undefined,
) {
  const label = parentProductId ? stripParentPrefix(name, family) : name;
  if (label === name) return { isActive: true, parentProductId, name: sameAnyCase(name) };
  return {
    isActive: true,
    parentProductId,
    OR: [{ name: sameAnyCase(name) }, { name: sameAnyCase(label), nameIsWhole: false }],
  };
}

export interface NameInput {
  tenantId: string;
  parentProductId: string | null;
  name: string; // as people see it
  family?: string | null;
  /** A product being made: a flavor that joined its family by itself holds its whole name too, as when it stood alone. */
  isNew?: boolean;
}

/** Who has this name, or null. `excludeIds`: rows that don't count. */
export async function nameHolder(
  tx: CatalogTx,
  input: NameInput & { excludeIds?: readonly string[] },
): Promise<{ id: string; name: string } | null> {
  const { tenantId, parentProductId, name, family, excludeIds } = input;
  const scope = { tenantId, ...(excludeIds?.length ? { id: { notIn: [...excludeIds] } } : {}) };
  const same = { ...scope, ...sameNameWhere(parentProductId, name, family) };
  const select = { id: true, name: true, parentProductId: true };
  if (!input.isNew || parentProductId) return tx.product.findFirst({ where: same, select });
  const flavor = { parentProductId: { not: null }, nameIsWhole: true };
  const holder = await tx.product.findFirst({
    where: { ...same, parentProductId: undefined, OR: [{ parentProductId: null }, flavor] },
    orderBy: { parentProductId: { sort: "asc", nulls: "first" } },
    select,
  });
  if (!holder?.parentProductId) return holder;
  const flavors = await tx.product.findMany({ where: { ...same, ...flavor }, select });
  const joined = await selfJoined(
    tx,
    tenantId,
    flavors.map((p: { id: string }) => p.id),
  );
  return flavors.find((p: { id: string }) => joined.has(p.id)) ?? null;
}

export async function lockProductName(
  tx: CatalogTx,
  tenantId: string,
  parentProductId: string | null,
  name: string,
): Promise<void> {
  const key = `${tenantId}:${parentProductId ?? ""}:${name.toLowerCase()}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${NAME_LOCK_FAMILY}), hashtext(${key}))`;
}

/**
 * Under the name lock: does another ACTIVE product of this scope hold `name`? `excludeId` is the product being
 * updated/reactivated. Throws 409 NAME_TAKEN naming the holder.
 */
export async function assertNameFree(
  tx: CatalogTx,
  input: NameInput & { excludeId: string | null; reactivating?: boolean },
): Promise<void> {
  const { tenantId, parentProductId, excludeId } = input;
  // Locked and reported by the label, as before; "<family> - <label>" is the same name.
  const name = parentProductId ? stripParentPrefix(input.name, input.family) : input.name;
  await lockProductName(tx, tenantId, parentProductId, name);
  const holder = await nameHolder(tx, { ...input, excludeIds: excludeId ? [excludeId] : [] });
  if (!holder) return;
  throw new ConflictException({
    code: API_ERROR_CODES.NAME_TAKEN,
    message: input.reactivating
      ? `Can't reactivate: an active product named "${name}" already exists. Rename one of them first.`
      : nameTakenMessage(name, parentProductId != null),
    // Uniform with CODE_TAKEN (SA/lead ruling): the same flat keys, the field being "name".
    field: "name",
    value: name,
    productId: holder.id,
    productName: holder.name,
  });
}

/** A P2002 on either active-name partial unique (driver-adapter or native shape) -> the same 409; else rethrown. */
export function mapNameUniqueViolation(e: unknown, name: string, hasParent: boolean): never {
  const names = uniqueViolationConstraints(e)?.names ?? []; // exact names only (B1186: one reader)
  if (names.some((n) => NAME_CONSTRAINT_NAMES.has(n))) {
    throw new ConflictException({
      code: API_ERROR_CODES.NAME_TAKEN,
      message: nameTakenMessage(name, hasParent),
      field: "name",
      value: name,
    });
  }
  throw e;
}
