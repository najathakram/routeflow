import type { RowModel } from "./feature-rows";

/** True when `a` and `b` are within `max` single-letter edits (insert, delete or change a letter). */
function near(a: string, b: string, max: number): boolean {
  if (Math.abs(a.length - b.length) > max) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length] <= max;
}

const words = (s: string) =>
  s
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

/** Every word typed finds the name, the description, a registry synonym, or a word one or two letters off. */
export function matchesQuery(row: RowModel, query: string): boolean {
  const wanted = words(query);
  if (!wanted.length) return true;
  const hay = [...words(row.label), ...words(row.description), ...row.keywords.flatMap(words)];
  const text = [row.label, row.description, ...row.keywords].join(" ").toLowerCase();
  return wanted.every(
    (w) =>
      text.includes(w) || hay.some((h) => near(w, h, w.length >= 7 ? 2 : w.length >= 4 ? 1 : 0)),
  );
}
