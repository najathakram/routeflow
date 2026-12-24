/**
 * W-2984: a list of names short enough for a message on a phone: "Ann", "Ann and Ben", "Ann, Ben and Cy",
 * "Ann, Ben, Cy and 47 more". At most three names, plus a fourth only where it is no longer than "1 more".
 * `unnamed` are entries the caller has no name for: they join the count, so an id is never printed.
 */
export function shortNameList(names: readonly string[], unnamed = 0): string {
  const fourth = !unnamed && names.length === 4 && names[3].length <= "1 more".length;
  const shown = names.slice(0, fourth ? 4 : 3);
  const rest = names.length - shown.length + unnamed;
  if (rest) shown.push(`${rest} more`);
  if (shown.length < 2) return shown.join("");
  return `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
}
