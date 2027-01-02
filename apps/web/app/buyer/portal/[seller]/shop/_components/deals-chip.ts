/**
 * UX guide B18: a "Deals" row that matches the whole catalog filters nothing.
 * `dealsWhere` returns `{}` for a store-wide (ALL-scope) promotion, so the
 * API says `allOnDeal`. Equal numbers don't say it: a main product counts under
 * Deals for one variant. The API count stays true; both web chip sites
 * (rail + mobile chip strip) ask this one predicate whether to show the row.
 * A URL that already selects `collection=deals` still lists every deal.
 */
export function showsDealsChip(counts: {
  collections: { deals: number; allOnDeal: boolean };
}): boolean {
  return counts.collections.deals > 0 && !counts.collections.allOnDeal;
}
