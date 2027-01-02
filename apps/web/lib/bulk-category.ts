import type { BulkSetCategoryResult, UndoSetCategoryResult } from "@routeflow/types";
import { productsText } from "@/lib/rule-chooser";

/** The first 5 names, "and 12 more". */
const named = (names: string[]) =>
  names.slice(0, 5).join(", ") + (names.length > 5 ? ` and ${names.length - 5} more` : "");

/** What the press did, in the toast's words. */
export function setCategoryCopy({ changed, unchanged, regulated, gone }: BulkSetCategoryResult) {
  const why = "because it comes from their regulated type";
  const parts = [
    unchanged && `${unchanged} had it already.`,
    regulated.length && `${regulated.length} kept theirs, ${why}: ${named(regulated)}.`,
    gone && `${gone} ${gone === 1 ? "is" : "are"} no longer in your list.`,
  ];
  return {
    title: changed ? `Category set on ${productsText(changed)}.` : "No category changed.",
    description: parts.filter(Boolean).join(" ") || undefined,
  };
}

export const undoCategoryCopy = ({ changed, kept }: UndoSetCategoryResult) => ({
  variant: changed ? ("success" as const) : ("info" as const),
  title: `${productsText(changed)} put back.`,
  description: kept.length ? `Changed since, so left as it is: ${named(kept)}.` : undefined,
});
