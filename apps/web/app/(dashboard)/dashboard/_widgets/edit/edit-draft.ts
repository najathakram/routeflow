import type { LayoutDoc } from "@routeflow/types";

/**
 * W-1497 PR-C: the draft behind edit mode. Pure. It starts from the RESOLVED doc, ids the person cannot see right now
 * (add-on off, tile denied) included at their saved places, so Done never drops them (A13). Hide goes into `hidden`, never
 * just out of `widgets`. Every change keeps a one-step history for Undo (and Ctrl/Cmd+Z).
 */
interface Snap {
  widgets: string[];
  hidden: string[];
  reset: boolean;
}
export interface Draft extends Snap {
  past: Snap[];
}

const snap = (d: Draft): Snap => ({ widgets: d.widgets, hidden: d.hidden, reset: d.reset });
const next = (d: Draft, over: Partial<Snap>): Draft => ({
  ...d,
  reset: false,
  ...over,
  past: [...d.past, snap(d)],
});

export function startDraft(resolved: LayoutDoc): Draft {
  return { widgets: [...resolved.widgets], hidden: [...resolved.hidden], reset: false, past: [] };
}

/** What is on the page: the draft's list without the ids that are not drawn for this person now. */
export const visibleOf = (d: Draft, isDrawn: (id: string) => boolean): string[] =>
  d.widgets.filter(isDrawn);

/** Move a drawn id to `toIndex` among the drawn ones; ids that are not drawn keep their own slots. */
export function moveVisible(
  d: Draft,
  isDrawn: (id: string) => boolean,
  id: string,
  toIndex: number,
): Draft {
  const vis = visibleOf(d, isDrawn);
  const from = vis.indexOf(id);
  if (from < 0 || toIndex < 0 || toIndex >= vis.length || from === toIndex) return d;
  const order = [...vis];
  order.splice(toIndex, 0, ...order.splice(from, 1));
  let n = 0;
  return next(d, { widgets: d.widgets.map((w) => (isDrawn(w) ? (order[n++] as string) : w)) });
}

export const hideWidget = (d: Draft, id: string): Draft =>
  d.widgets.includes(id)
    ? next(d, {
        widgets: d.widgets.filter((w) => w !== id),
        hidden: [...d.hidden.filter((h) => h !== id), id],
      })
    : d;

/** Add (or un-hide) a widget: it goes last, and leaves `hidden`. Past the doc cap a new id is refused, never trimmed. */
export const showWidget = (d: Draft, id: string): Draft =>
  d.widgets.includes(id) ||
  (!d.hidden.includes(id) && d.widgets.length + d.hidden.length >= MAX_DOC_IDS)
    ? d
    : next(d, { widgets: [...d.widgets, id], hidden: d.hidden.filter((h) => h !== id) });

/** Reset is a draft step: the default shows; the tombstone is sent only on Done. */
export const resetDraft = (d: Draft, effectiveDefault: LayoutDoc, hasSavedRow = true): Draft => ({
  ...next(d, { widgets: [...effectiveDefault.widgets], hidden: [...effectiveDefault.hidden] }),
  // no saved row: nothing to clear, so Done sends nothing (the draft just equals the default)
  reset: hasSavedRow,
});

export function undoDraft(d: Draft): Draft {
  const prev = d.past[d.past.length - 1];
  return prev ? { ...prev, past: d.past.slice(0, -1) } : d;
}

/** PR-A's doc cap: 32 ids in all (widgets + hidden), 64 chars each. */
export const MAX_DOC_IDS = 32;

const same = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i]);

export const isChanged = (d: Draft, base: LayoutDoc): boolean =>
  d.reset || !same(d.widgets, base.widgets) || !same(d.hidden, base.hidden);

/** What Done sends: nothing (no change), the reset request (`doc: null`), or the new doc. */
export function toWrite(
  d: Draft,
  base: LayoutDoc,
): null | { doc: null } | { doc: { widgets: string[]; hidden: string[] } } {
  if (d.reset) return { doc: null };
  if (!isChanged(d, base)) return null;
  return { doc: { widgets: d.widgets, hidden: d.hidden } };
}
