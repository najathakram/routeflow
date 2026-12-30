import { uniqueViolationConstraints } from "../common/prisma-unique";
import { ConflictException } from "@nestjs/common";
import { writeAuditEvent } from "../audit/audit-event";
import { requestAuditActor } from "../audit/request-actor";
import { API_ERROR_CODES } from "../common/api-error-codes";
import type { CatalogTx } from "./product-catalog-sync";
import { stripParentPrefix } from "./product-variant-name";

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
 * it always did, whatever flavor stands beside that. A complete name that names another flavor than its own holds nothing.
 */
export function sameNameWhere(
  parentProductId: string | null,
  name: string,
  family: string | null | undefined,
) {
  const is = (v: string) => ({ equals: v, mode: "insensitive" as const });
  const label = parentProductId ? stripParentPrefix(name, family) : name;
  if (label === name) return { isActive: true, parentProductId, name: is(name) };
  return {
    isActive: true,
    parentProductId,
    OR: [
      {
        name: is(name),
        OR: [{ nameIsWhole: false }, { variantName: null }, { variantName: is(label) }],
      },
      { name: is(label), nameIsWhole: false },
    ],
  };
}

export interface NameInput {
  tenantId: string;
  parentProductId: string | null;
  name: string; // as people see it
  family?: string | null;
}

/** W-3743: a product whose kept name another product now takes gets its own flavor's name, and a line in its history. */
export async function giveWay(
  tx: CatalogTx,
  tenantId: string,
  kept: { id: string; name: string },
  name: string,
): Promise<void> {
  await tx.product.update({ where: { id: kept.id }, data: { name } });
  await writeAuditEvent(tx, {
    tenantId,
    action: "product.name-changed",
    entity: { type: "Product", id: kept.id },
    actor: requestAuditActor(),
    before: { name: kept.name },
    after: { name },
    refs: [],
  });
}

/**
 * Who stands in the way of this name, or null. A complete name that names another flavor than its own makes way as
 * "<family> - <its own flavor>" (`write`: here, in the caller's transaction), unless that is taken too. `excludeIds`:
 * rows the same save writes itself, never renamed here; `given`: the names it writes, so none is given away twice.
 */
export async function nameHolder(
  tx: CatalogTx,
  input: NameInput & { excludeIds?: readonly string[]; given?: readonly string[] },
  write: boolean,
  busy: readonly string[] = input.excludeIds ?? [],
): Promise<{ id: string; name: string } | null> {
  const { tenantId, parentProductId, name, family, excludeIds, given } = input;
  const scope = { tenantId, ...(excludeIds?.length ? { id: { notIn: [...excludeIds] } } : {}) };
  const select = { id: true, name: true, variantName: true, nameIsWhole: true };
  const where = { ...scope, ...sameNameWhere(parentProductId, name, family) };
  const holder = await tx.product.findFirst({ where, select });
  if (holder || !parentProductId || stripParentPrefix(name, family) === name) return holder;
  const whole = { equals: name, mode: "insensitive" };
  const kept = await tx.product.findFirst({
    where: { ...scope, parentProductId, isActive: true, nameIsWhole: true, name: whole },
    select,
  });
  if (!kept || busy.includes(kept.id)) return kept;
  const own = { tenantId, parentProductId, family, name: `${family} - ${kept.variantName}` };
  if (given?.some((w) => w.toLowerCase() === own.name.toLowerCase())) return kept;
  if (await nameHolder(tx, own, write, [...busy, kept.id])) return kept;
  if (write) await giveWay(tx, tenantId, kept, own.name);
  return null;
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
  const holder = await nameHolder(tx, { ...input, excludeIds: excludeId ? [excludeId] : [] }, true);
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
