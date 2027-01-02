import { flavorLabel } from "@routeflow/pricing";
import { cn } from "@routeflow/ui/web";
import type { DisplayProductLike } from "@/lib/product-display";

/** W-4049: a flavor under its family's name. Only drawn so: a screen reader and the tooltip get the full name. */
export function FlavorName({
  name,
  product,
  above,
  heading,
}: {
  name: string;
  product?: DisplayProductLike | null;
  /** The line right above: of the same family, it shows the family for both from `sm` up. */
  above?: DisplayProductLike | null;
  /** The family's name, when it already stands over this row (a search list). */
  heading?: string;
}) {
  const family = heading ?? product?.parent?.name;
  const flavor = product && flavorLabel(product, family);
  if (!flavor) return <>{name}</>;
  const isBelowFamily =
    !!above &&
    above.parentProductId === product.parentProductId &&
    !!flavorLabel(above, above.parent?.name);
  return (
    <span className="relative block" title={name}>
      <span className="sr-only">{name}</span>
      <span aria-hidden="true">
        {!heading && (
          <span
            className={cn("block text-xs font-normal text-navy/70", isBelowFamily && "sm:hidden")}
          >
            {family}
          </span>
        )}
        <span className={cn("block", !heading && "font-semibold")}>{flavor}</span>
      </span>
    </span>
  );
}
