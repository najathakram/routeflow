import { randomUUID } from "crypto";
import type { FamilyRenameDto } from "@routeflow/types";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import type { CatalogTx } from "./product-catalog-sync";
import { productDisplayName, sameName } from "./product-display-name";
import { lockProductName } from "./product-name-rules";
import { LINK_STATE_SELECT, linkState, type LinkState } from "./product-parent";
import { followFamily, stripParentPrefix, type VariantName } from "./product-variant-name";

/** The entityType of a rename's own history row: its Undo reads it, the settings card's "last press" doesn't. */
export const RENAME_ENTITY = "ProductRename";

export type Flavor = VariantName & { id: string; isActive: boolean };
type Rename = { tenantId: string; familyId: string; from: string; to: string };

/** The flavors with a complete name of their own. Any other one is shown under the family's name, so it follows by itself. */
export const wholeNamed = <T extends VariantName>(flavors: T[] | undefined): T[] =>
  (flavors ?? []).filter((f) => f.nameIsWhole && !sameName(f.name, f.variantName));

/** W-3743: the new name of each flavor that follows its family, and the active ones that keep theirs. */
export function planFamilyRename<T extends Flavor>(
  flavors: T[],
  { familyId, from, to }: Omit<Rename, "tenantId">,
  outside: string[] = [],
) {
  const holder = new Map(outside.map((name) => [name.toLowerCase(), ""]));
  for (const f of flavors) {
    if (!f.isActive) continue;
    // an old short row is judged by its label, as its own save does
    const variantName = f.nameIsWhole ? f.variantName : null;
    const shown = productDisplayName({ ...f, variantName, parentProductId: familyId }, to);
    holder.set(f.name.toLowerCase(), f.id).set(shown.toLowerCase(), f.id);
  }
  const changed: Array<{ flavor: T; name: string }> = [];
  const kept: T[] = [];
  for (const flavor of wholeNamed(flavors)) {
    const name = followFamily(flavor.name, from, to);
    if (name === flavor.name) continue;
    const key = name?.toLowerCase() ?? "";
    const isTaken = flavor.isActive && (holder.get(key) ?? flavor.id) !== flavor.id;
    if (name !== null && !isTaken) {
      changed.push({ flavor, name });
      if (flavor.isActive) holder.set(key, flavor.id);
    } else if (flavor.isActive) kept.push(flavor);
  }
  return { changed, kept };
}

/** Before any row lock (house order): the locks of the names these flavors would take, by the label other writers lock. */
export async function lockFlavorNames(tx: CatalogTx, input: Rename, flavors: Flavor[]) {
  const { changed } = planFamilyRename(flavors, input);
  const names = changed.map((c) => stripParentPrefix(c.name, input.from).toLowerCase());
  for (const name of [...new Set(names)].sort()) {
    // eslint-disable-next-line no-await-in-loop -- sorted, reentrant name locks
    await lockProductName(tx, input.tenantId, input.familyId, name);
  }
}

/** The names other active products show, among those the flavors would take (a short row by its own family's name). */
async function heldOutside(tx: CatalogTx, { tenantId, familyId }: Rename, flavors: Flavor[]) {
  const names = flavors.flatMap((f) => [f.name, f.variantName ?? f.name]);
  const rows: Array<LinkState & { parent: { name: string } | null }> = await tx.product.findMany({
    where: {
      tenantId,
      isActive: true,
      id: { not: familyId },
      name: { in: names, mode: "insensitive" },
    },
    select: { ...LINK_STATE_SELECT, parent: { select: { name: true } } },
  });
  return rows.map((p) => productDisplayName(p, p.parent?.name));
}

/** After the family's own write, under its lock. A flavor somebody changes meanwhile keeps that name; none stops the rename. */
export async function renameFlavors(
  tx: CatalogTx,
  input: Rename & { userId: string | null; family: { before: LinkState; after: LinkState } },
): Promise<FamilyRenameDto> {
  const { tenantId, familyId, userId, family } = input;
  const flavors: (Flavor & LinkState)[] = await tx.product.findMany({
    where: { tenantId, parentProductId: familyId },
    select: { id: true, isActive: true, ...LINK_STATE_SELECT },
    orderBy: { id: "asc" },
  });
  const wanted = planFamilyRename(flavors, input).changed.map((c) => ({
    ...c.flavor,
    name: c.name,
  }));
  const outside = await heldOutside(tx, input, wanted);
  const { changed, kept } = planFamilyRename(flavors, input, outside);
  const steps = [{ id: familyId, ...family }];
  for (const { flavor, name } of changed) {
    // eslint-disable-next-line no-await-in-loop -- one write a changed row, in id order (house lock order)
    const { count } = await tx.product.updateMany({
      where: { id: flavor.id, tenantId, parentProductId: familyId, name: flavor.name },
      data: { name },
    });
    if (count) {
      const before = linkState(flavor);
      steps.push({ id: flavor.id, before, after: { ...before, name } });
    } else kept.push(flavor);
  }
  const answer = { changed: steps.length - 1, kept: kept.map(({ id, name }) => ({ id, name })) };
  if (!answer.changed) return { linkId: null, ...answer };
  const linkId = randomUUID();
  const action = AUDIT_ACTIONS.PRODUCT_FAMILY_RENAMED;
  const row = (entityType: string, entityId: string, meta: object) => {
    return { tenantId, userId, action, entityType, entityId, meta };
  };
  const productIds = steps.map((s) => s.id);
  const press = row(RENAME_ENTITY, linkId, { familyId, made: false, productIds });
  const each = steps.map(({ id, ...was }) => row("Product", id, { linkId, labelIds: [], ...was }));
  await tx.auditLog.createMany({ data: [press, ...each] });
  return { linkId, ...answer };
}
