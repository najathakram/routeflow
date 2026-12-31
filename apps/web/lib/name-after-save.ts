import { sameName, stripParentPrefix, variantNameSave } from "@routeflow/pricing";
import { displayProductName } from "@routeflow/types";

/** What a product stores about its name now. */
export interface StoredProductName {
  name: string;
  variantName?: string | null;
  nameIsWhole?: boolean;
  parentProductId?: string | null;
}

/** The part of a save's body that decides the name. */
export interface NameBody {
  name?: string;
  variantName?: string;
}

/** W-3743: an old short product that stays in a family has no name of its own: the family's name and the flavor. */
export const nameIsBuilt = (
  product: StoredProductName,
  parentId: string | null | undefined,
): boolean => !!product.parentProductId && !product.nameIsWhole && !!parentId;

/**
 * What a page sends about the name of a product saved in the family `parentId`: a typed name, else a changed flavor (the
 * server then checks that it is free), never an unchanged name. A product that joins or moves without a flavor says so.
 */
export function nameBody(
  product: StoredProductName,
  parentId: string | null | undefined,
  flavorField = "",
  typedName?: string,
): NameBody {
  const flavor = flavorField.trim();
  const changed = flavor !== (product.variantName ?? "") && flavor ? flavor : undefined;
  const moves = parentId !== product.parentProductId;
  return {
    name: (nameIsBuilt(product, parentId) ? undefined : typedName) ?? changed,
    variantName: flavor || (moves ? "" : undefined),
  };
}

/** The active products of one family, out of the whole list. */
export const activeInFamily = <T extends StoredProductName & { isActive?: boolean }>(
  products: readonly T[],
  familyId: string | null | undefined,
): T[] =>
  products.filter((p) => !!familyId && p.parentProductId === familyId && p.isActive !== false);

/**
 * The name people see once `body` is saved in `family`: the server's own rule, on the body the page sends. `members` are
 * the family's active products: a product that joins with a name nobody typed, which one of them has, is stored short.
 */
export function nameAfterSave(
  stored: StoredProductName | null,
  family: string,
  body: NameBody,
  moves = !stored?.parentProductId,
  members: readonly StoredProductName[] = [],
): string {
  const { names } = variantNameSave(
    stored && {
      name: stored.name,
      variantName: stored.variantName ?? null,
      nameIsWhole: !!stored.nameIsWhole,
      parentProductId: stored.parentProductId ?? null,
    },
    family,
    body,
    moves,
  );
  const parent = { name: family };
  const shown = displayProductName({ ...names, parent });
  const typed = names.name !== stored?.name && sameName(body.name, names.name);
  if (!stored || !moves || !names.nameIsWhole || !names.variantName || typed) return shown;
  // As the server's check: case doesn't count, and an old short product has its name by its label.
  const is = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const label = stripParentPrefix(shown, family);
  const taken = members.some((m) => is(m.name, shown) || (!m.nameIsWhole && is(m.name, label)));
  return taken ? displayProductName({ name: names.variantName, parent }) : shown;
}
