import { markSoldPack } from "../products/sold-pack";

/**
 * Phase 4 (W4): partition an order's billable lines into invoice groups by regulated category. The "standard" group
 * (uncategorised lines + any category whose invoiceTreatment is NOT SEPARATE_INVOICE — those fold into the main invoice
 * for now) comes first, then one group per SEPARATE_INVOICE category, sorted by name for deterministic `-R1/-R2`
 * numbering.
 *
 * When no SEPARATE_INVOICE-category lines are present the result is a SINGLE group, so callers produce exactly one
 * invoice — byte-identical to pre-split behaviour. Category resolution is the OrderItem sale-time snapshot, verbatim
 * (row 373: no live-product fallback, so the group always matches the category the copy carries).
 *
 * Moved verbatim out of `InvoicesService.groupOrderLinesForInvoicing` (IF-1S PR 3 prefactor: the service sat at its
 * size-ratchet ceiling); the service keeps a one-line delegate, so every caller is unchanged.
 */
export async function groupOrderLinesForInvoicing<T extends { li: any; remainingQty: number }>(
  remainingItems: T[],
  db: any,
  warn: (message: string) => void,
): Promise<Array<{ trackedCategoryId: string | null; category: any; items: T[] }>> {
  // The SAME category the copy carries (row 373): the line's own snapshot, never the live product.
  const resolveCat = (li: any): string | null => li.trackedCategoryId ?? null;

  const catIds = [
    ...new Set(remainingItems.map(({ li }) => resolveCat(li)).filter(Boolean)),
  ] as string[];
  const categories: any[] =
    catIds.length > 0 ? await db.trackedCategory.findMany({ where: { id: { in: catIds } } }) : [];
  const catMap = new Map<string, any>(categories.map((c: any) => [c.id, c]));
  const isSeparate = (id: string | null): boolean =>
    !!id && catMap.get(id)?.invoiceTreatment === "SEPARATE_INVOICE";

  // W-3068: the callers read the lines with today's pack; the copy and the state report take the pack each was sold in
  const orderLines = remainingItems.map(({ li }) => li);
  await markSoldPack(db, orderLines);
  const standard: T[] = [];
  const byCat = new Map<string, T[]>();
  let sawFolded = false;
  for (const entry of remainingItems) {
    const id = resolveCat(entry.li);
    if (isSeparate(id)) {
      const arr = byCat.get(id!) ?? [];
      arr.push(entry);
      byCat.set(id!, arr);
    } else {
      if (id) sawFolded = true; // a regulated category that isn't SEPARATE_INVOICE
      standard.push(entry);
    }
  }
  if (sawFolded) {
    warn(
      "Regulated lines with a non-SEPARATE_INVOICE treatment were folded into the standard invoice (SEPARATE_SECTION / LINE_TAX presentation is a deferred follow-up).",
    );
  }

  const groups: Array<{ trackedCategoryId: string | null; category: any; items: T[] }> = [];
  if (standard.length > 0)
    groups.push({ trackedCategoryId: null, category: null, items: standard });
  for (const { trackedCategoryId, category, items } of [...byCat.entries()]
    .map(([id, items]) => ({ trackedCategoryId: id, category: catMap.get(id), items }))
    .sort((a, b) => String(a.category?.name ?? "").localeCompare(String(b.category?.name ?? ""))))
    groups.push({ trackedCategoryId, category, items });

  // remainingItems is always non-empty here, so groups is non-empty; guard anyway.
  if (groups.length === 0)
    groups.push({ trackedCategoryId: null, category: null, items: remainingItems });
  return groups;
}
