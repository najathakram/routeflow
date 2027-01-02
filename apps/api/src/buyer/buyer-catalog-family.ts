import type { BuyerProduct } from "@routeflow/types";

/**
 * W-4027: one page of the shop, counted in rows. A row is a main product with every variant the buyer may see (the
 * list is already filtered and sorted) and stands where its first member sorts. The answer stays a flat list with a
 * family's members side by side; a member standing alone is an ordinary product again.
 */
export function pageByFamily(products: BuyerProduct[], page: number, limit: number) {
  const rows = new Map<string, BuyerProduct[]>();
  for (const p of products) {
    const key = p.family?.id ?? p.id;
    const row = rows.get(key);
    if (row) row.push(p);
    else rows.set(key, [p]);
  }
  const start = (page - 1) * limit;
  const data = [...rows.values()]
    .slice(start, start + limit)
    .flatMap((row) =>
      row.length === 1
        ? [{ ...row[0], family: undefined }]
        : row.map((p, i) => (i === 0 ? p : { ...p, imageUrls: p.imageUrls.slice(0, 1) })),
    );
  return {
    data,
    meta: {
      total: rows.size,
      products: products.length,
      page,
      limit,
      totalPages: Math.ceil(rows.size / limit),
    },
  };
}
