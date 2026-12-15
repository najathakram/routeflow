import { useProductsByIds } from "@/lib/api/products";
import { scanLinePackChoice, type PackChoice, type PackChoiceInput } from "./scan-line-pack-choice";

interface PackRow {
  productId: string;
  catalogUnitsPerBox?: number | null;
  packSize?: number | null;
  packChoice?: PackChoice;
  ppbDraft?: number | null;
  splits?: { productId: string; qty: string }[];
}

/**
 * W-2149: the linked products' packs for scan review. A scanned match carries no
 * unitsPerBox, so read them. While loading, on error, or for a product the server
 * did not return, a linked line stays undecided: a missing product is never loose.
 */
export function useScanPackChoice(productIds: string[]) {
  const q = useProductsByIds(productIds);
  const packs = new Map(q.data.map((p) => [p.id as string, p.unitsPerBox as number | null]));
  const inputOf = (item: PackRow, productId = item.productId): PackChoiceInput => {
    const own = productId === item.productId && item.catalogUnitsPerBox !== undefined;
    return {
      productUnitsPerBox: own ? item.catalogUnitsPerBox : packs.get(productId),
      productUnknown: !!productId && !own && !packs.has(productId),
      packSize: item.packSize,
      choice: item.packChoice,
      ppb: item.ppbDraft,
    };
  };
  /** One input per bill line the row will save (each split part with qty). */
  const inputsOf = (item: PackRow): PackChoiceInput[] =>
    item.splits?.length
      ? item.splits.filter((s) => parseFloat(s.qty) > 0).map((s) => inputOf(item, s.productId))
      : [inputOf(item)];
  const hintOf = (item: PackRow) =>
    inputsOf(item)
      .map((i) => scanLinePackChoice(i).hint)
      .find((h) => h !== null) ?? null;
  return { inputOf, inputsOf, hintOf, loadFailed: q.isError };
}
