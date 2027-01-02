import type { BulkSetCategoryResult, UndoSetCategoryResult } from "@routeflow/types";
import { productsText } from "@/lib/rule-chooser";

/** The first 5 names, "and 12 more". */
const named = (names: string[]) =>
  names.slice(0, 5).join(", ") + (names.length > 5 ? ` and ${names.length - 5} more` : "");

const text = (parts: unknown[]) => parts.filter(Boolean).join(" ") || undefined;

/** What the press did, in the toast's words. `made`: a category that wasn't there. */
export function setCategoryCopy(data: BulkSetCategoryResult, made?: string) {
  const { changed, unchanged, regulated, gone } = data;
  const why = "because it comes from their regulated type";
  return {
    title: changed ? `Category set on ${productsText(changed)}.` : "No category changed.",
    description: text([
      changed && made && `New category “${made}”.`,
      unchanged && `${unchanged} had it already.`,
      regulated.length && `${regulated.length} kept theirs, ${why}: ${named(regulated)}.`,
      gone && `${gone} ${gone === 1 ? "is" : "are"} no longer in your list.`,
    ]),
  };
}

export const undoCategoryCopy = ({ changed, kept, label }: UndoSetCategoryResult) => ({
  variant: changed ? ("success" as const) : ("info" as const),
  title: `${productsText(changed)} put back.`,
  description: text([
    kept.length && `Changed since, so left as it is: ${named(kept)}.`,
    label && `The label “${label.name}” stays on ${label.on} of them.`,
    label?.admin && "An account admin can take it off.",
  ]),
});
