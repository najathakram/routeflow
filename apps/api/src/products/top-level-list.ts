import { firstSignableImageKey, signableImageKeys } from "./product-image-keys";

/**
 * W-4027: `GET /products?topLevel=true`, the staff list with one row per main product and its variants inside.
 * `match` is the list's own where (`buildProductListWhere`), so a filter means the same with and without it.
 */

/**
 * A main product shows if it or one of its variants matches. A variant whose main product can't carry it (gone, of
 * another tenant, or itself a variant) keeps a row of its own, so no product is out of reach.
 */
export function topLevelWhere(match: Record<string, unknown>, tenantId: string) {
  const own = { AND: [{ tenantId }, match] };
  return {
    AND: [
      { OR: [{ parentProductId: null }, { NOT: { parent: { tenantId, parentProductId: null } } }] },
      { OR: [own, { parentProductId: null, variants: { some: own } }] },
    ],
  };
}

/** A list of active products shows active variants; any other list shows them all. */
export const topLevelVariants = (match: Record<string, unknown>, tenantId: string) => ({
  where: { tenantId, ...(match.isActive === true ? { isActive: true } : {}) },
  orderBy: [{ variantName: "asc" as const }, { name: "asc" as const }, { id: "asc" as const }],
});

/** Marks what the search and filters matched (`matches`), and puts a main product's matching variants first. */
export async function markTopLevelRows(
  db: any,
  rows: any[],
  match: Record<string, unknown>,
  tenantId: string,
  presign: (key: string) => Promise<string>,
): Promise<any[]> {
  const ids = rows.flatMap((p) => [p.id, ...p.variants.map((v: any) => v.id)]);
  const hits: { id: string }[] = ids.length
    ? await db.product.findMany({
        where: { AND: [{ tenantId, id: { in: ids } }, match] },
        select: { id: true },
      })
    : [];
  const matched = new Set(hits.map((h) => h.id));
  const variantRow = async (v: any) => {
    const key = firstSignableImageKey(v.id, v.imageKeys);
    return {
      ...v,
      imageKeys: signableImageKeys(v.id, v.imageKeys),
      thumbnailUrl: key ? await presign(key) : null,
      matches: matched.has(v.id),
    };
  };
  return Promise.all(
    rows.map(async (p) => {
      // the variants of a variant have rows of their own, see `topLevelWhere`
      const variants = p.parentProductId ? [] : await Promise.all(p.variants.map(variantRow));
      variants.sort((a, b) => Number(b.matches) - Number(a.matches));
      return { ...p, matches: matched.has(p.id), variants };
    }),
  );
}
