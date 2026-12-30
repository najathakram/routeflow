import { variantNameSave } from "@routeflow/pricing";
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

/** The name people see once `body` is saved in `family`: the server's own rule, on the body the page sends. */
export function nameAfterSave(
  stored: StoredProductName | null,
  family: string,
  body: NameBody,
  moves = !stored?.parentProductId,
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
  return displayProductName({ ...names, parent: { name: family } });
}
