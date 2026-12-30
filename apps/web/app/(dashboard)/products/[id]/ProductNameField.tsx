import { nameAfterSave, type StoredProductName } from "@routeflow/types";

/** W-3743: an old short product that stays in a family has no name of its own: the family's name and the flavor. */
export const nameIsBuilt = (product: StoredProductName, parentId: string | undefined): boolean =>
  !!product.parentProductId && !product.nameIsWhole && !!parentId;

/** The flavor to send as the name too, so a taken one is refused; undefined when the flavor didn't change. */
export const changedFlavor = (product: StoredProductName, flavor = ""): string | undefined =>
  flavor.trim() === (product.variantName ?? "") ? undefined : flavor.trim() || undefined;

/** The name in edit mode: a normal field, or grey for a product whose name is built from its family. */
export function ProductNameField({
  product,
  parentId,
  family,
  flavor,
  value,
  onChange,
}: {
  product: StoredProductName;
  parentId: string | undefined;
  family: string | null;
  flavor: string;
  value: string;
  onChange: (name: string) => void;
}) {
  if (!nameIsBuilt(product, parentId))
    return (
      <input
        aria-label="Product name"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="w-full rounded border border-surface-border px-2 py-1 text-lg font-bold text-navy focus:outline-none focus:ring-2 focus:ring-brand-500 max-sm:min-h-11"
      />
    );
  return (
    <div>
      <p className="w-full select-none break-words rounded border border-surface-border bg-surface-raised px-2 py-1 text-lg font-bold text-navy/70">
        {nameAfterSave(product, family ?? "", { variantName: flavor })}
      </p>
      <p className="mt-0.5 text-xs italic text-navy/70">Name auto-composed from parent + flavor</p>
    </div>
  );
}
