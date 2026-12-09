import { packsConflict } from "@routeflow/pricing";

/** W-1871: a product's pack as the server reads it: null/undefined = loose (null), a number as is (0 stays 0: `packKey` reads it as unknown). */
export const packOf = (raw: unknown): number | null => (raw == null ? null : Number(raw));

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
  pack?: number | null,
): number | null | undefined {
  const h = history?.[productId];
  // a line found with no pack is a loose product's line (null), not an unknown pack
  const line = lines.find((li) => li.productId === productId);
  const now = pack !== undefined ? pack : line ? (line.unitsPerBox ?? null) : undefined;
  return packsConflict(h?.lastUnitsPerBox, now) ? undefined : h?.stickyPrice;
}
