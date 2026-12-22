/** W-2705: the lines an edit changes, adds or removes, each as [before, after]. Comparisons only. */
export type LineFigures = { id?: string; name: string; qty: string; price: number; amount: number };
export type LineChange = [before?: LineFigures, after?: LineFigures];

export function lineChangesOf(before: LineFigures[], after: LineFigures[]): LineChange[] {
  const stored = new Map(before.map((l) => [l.id, l]));
  const kept = new Set(after.map((l) => l.id));
  return [
    ...after.map((l): LineChange => [stored.get(l.id), l]),
    ...before.filter((l) => !kept.has(l.id)).map((l): LineChange => [l]),
  ].filter(([was, now]) => JSON.stringify(was) !== JSON.stringify(now));
}
