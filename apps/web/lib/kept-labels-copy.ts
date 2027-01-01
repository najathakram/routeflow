import { displayProductName } from "@routeflow/types";

/**
 * H2: moving a variant to another parent (or unlinking it) keeps the labels it carried through the old parent as its own,
 * so a selling restriction never silently stops applying. The API reports the kept label NAMES (`keptLabels`); this is the
 * fixed sentence around them. Label names are the tenant's own data; no server message text is ever shown.
 */
export function keptLabelsNote(labels: readonly string[] | null | undefined): string | null {
  if (!labels || labels.length === 0) return null;
  const quoted = labels.map((l) => `"${l}"`).join(", ");
  return `Kept the label${labels.length === 1 ? "" : "s"} ${quoted} on this product.`;
}

/** What the api says it kept when a product moved into, between or out of a family. */
export interface MoveResult {
  name?: string;
  variantName?: string | null;
  nameIsWhole?: boolean;
  keptLabels?: string[];
  /** W-3743: the product took another name, its flavor's: the whole one is taken, or didn't say the flavor. */
  keptShortName?: boolean;
}

/** `family`: the name of the family it is in now, so the note says the name the lists show. */
export function moveNote(
  data: MoveResult | null | undefined,
  family?: string | null,
): string | null {
  const parent = family ? { name: family } : null;
  const name = displayProductName({ ...data, name: data?.name ?? "", parent });
  const shortName = data?.keptShortName ? `This product is now called "${name}".` : null;
  return [shortName, keptLabelsNote(data?.keptLabels)].filter(Boolean).join(" ") || null;
}

/** The bulk "group as variants" result: one sentence counting the products that kept something. */
export function keptLabelsNoteForBulk(
  kept: ReadonlyArray<{ id: string; labels: string[] }> | null | undefined,
): string | null {
  if (!kept || kept.length === 0) return null;
  return kept.length === 1
    ? "1 product kept a label it had through its old parent."
    : `${kept.length} products kept labels they had through their old parent.`;
}

/** The whole note after "Group as variants": how many names changed, then the kept labels. */
export function groupNote(result: {
  keptShortNames?: readonly string[];
  keptLabels?: Parameters<typeof keptLabelsNoteForBulk>[0];
}): string | null {
  const renamed = result.keptShortNames?.length ?? 0;
  const names = renamed
    ? `${renamed} product${renamed === 1 ? " has" : "s have"} a new name.`
    : null;
  return [names, keptLabelsNoteForBulk(result.keptLabels)].filter(Boolean).join(" ") || null;
}
