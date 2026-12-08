import { packsConflict } from "@routeflow/pricing";

/**
 * W-1871: the sticky price remembered for a product, unless it was sold at ANOTHER known pack size than the product has now
 * (`packsConflict`): that price is not remembered, as the server books it. With no `pack` given, the pack of the product's
 * own line is read (`lines`); an unknown pack on either side reads as before.
 */
export function rememberedAtPack(
  history:
    | Record<string, { stickyPrice?: number | null; lastUnitsPerBox?: number | null } | undefined>
    | undefined,
  lines: ReadonlyArray<{ productId?: string | null; unitsPerBox?: number | null }>,
  productId: string,
  pack?: number,
): number | null | undefined {
  const h = history?.[productId];
  const now = pack ?? lines.find((li) => li.productId === productId)?.unitsPerBox;
  return packsConflict(h?.lastUnitsPerBox, now) ? undefined : h?.stickyPrice;
}
