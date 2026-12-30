import { nameAfterSave, type StoredProductName } from "@routeflow/types";

/**
 * W-3743: the one line under every flavor field that says the product's name before it is saved. `canType` is for the
 * product page, where the name has its own field above: nothing changed says nothing, an unchanged name says so, and a
 * typed name that will not be kept is never silent.
 */
export function NameAfterSave({
  stored = null,
  family,
  typedName,
  flavor,
  canType = false,
  enters,
}: {
  /** Null for a product that doesn't exist yet. */
  stored?: StoredProductName | null;
  family: string | null | undefined;
  /** Only a name the person typed. */
  typedName?: string;
  flavor: string;
  canType?: boolean;
  /** Moves here from another family. */
  enters?: boolean;
}) {
  if (!family || !flavor.trim()) return null;
  const after = nameAfterSave(stored, family, { name: typedName, variantName: flavor }, enters);
  const sameFlavor = stored?.parentProductId && flavor.trim() === stored.variantName;
  if (canType && sameFlavor && after === (typedName?.trim() ?? stored.name)) return null;
  return (
    <p data-testid="name-after-save" className="mt-1 break-words text-xs text-navy/70">
      {canType && !typedName && after === stored?.name ? (
        "The name stays as it is. You can change it above."
      ) : (
        <>
          Name will be: <span className="font-medium text-navy">{after}</span>
        </>
      )}
    </p>
  );
}
