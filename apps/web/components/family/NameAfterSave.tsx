import { nameAfterSave, type NameBody, type StoredProductName } from "@/lib/name-after-save";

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
  body = { variantName: flavor.trim() },
  canType = false,
  enters,
  members,
}: {
  /** Null for a product that doesn't exist yet. */
  stored?: StoredProductName | null;
  family: string | null | undefined;
  /** Only a name the person typed. */
  typedName?: string;
  flavor: string;
  /** What the save sends about the name, when that is more than the flavor. */
  body?: NameBody;
  canType?: boolean;
  /** Joins this family, or moves here from another. */
  enters?: boolean;
  /** The family's active products: one of them may already have the name. */
  members?: readonly StoredProductName[];
}) {
  // A blank flavor can still change the name: when the product joins or moves, or beside a typed name.
  if (!family || (!flavor.trim() && !enters && !canType)) return null;
  const after = nameAfterSave(stored, family, body, enters, members);
  const sameFlavor =
    enters !== true && stored?.parentProductId && flavor.trim() === (stored.variantName ?? "");
  if (!after || (canType && sameFlavor && after === (typedName?.trim() ?? stored.name)))
    return null;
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
