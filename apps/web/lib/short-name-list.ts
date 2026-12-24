/**
 * W-2984: a list of names short enough for a message on a phone: "Ann", "Ann and Ben", "Ann, Ben and Cy",
 * "Ann, Ben, Cy and 47 more". At most three names, plus a fourth only where it is no longer than "1 more".
 */
export function shortNameList(names: readonly string[]): string {
  const max = names.length === 4 && names[3].length <= "1 more".length ? 4 : 3;
  if (names.length > max) return `${names.slice(0, max).join(", ")} and ${names.length - max} more`;
  if (names.length < 2) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}
