import type { KeyboardCoordinateGetter } from "@dnd-kit/core";

/**
 * Arrow keys on the dashboard grid move the held card ONE SLOT in list order: Down or Right to the next, Up or Left to the
 * previous, and nothing past either end. dnd-kit's own getter (sortableKeyboardCoordinates) picks "the closest card that
 * lies below / right of the held card's rectangle", and it lines the rectangle up by the size gap between the two cards, so
 * with cards of different heights and widths it can skip a slot or stall (a tall card dropped on a short one lands below
 * the next card's top and Down finds nothing). The new top-left puts the held card's centre on the target's centre.
 */
export interface KeyIntent {
  /** The card the key is heading for (so a report for any other card on the way can be ignored). */
  target: (id: string) => void;
  /** An arrow pressed at an end of the list: "Already first" or "Already last". */
  edge: (message: string) => void;
}

/** True for a drag-over report that is not the slot the last arrow key headed for (an in-between collision). */
export const isIntermediate = (intended: string | null, overId: string) =>
  intended !== null && intended !== overId;

export const indexKeyboardCoordinates =
  (ids: readonly string[], intent?: KeyIntent): KeyboardCoordinateGetter =>
  (event, { context: { active, over, collisionRect, droppableRects } }) => {
    const step =
      event.code === "ArrowDown" || event.code === "ArrowRight"
        ? 1
        : event.code === "ArrowUp" || event.code === "ArrowLeft"
          ? -1
          : 0;
    if (!step) return undefined;
    event.preventDefault();
    if (!active || !collisionRect) return undefined;
    const at = ids.indexOf(String(over?.id ?? active.id));
    const next = ids[at + step];
    const rect = next === undefined ? undefined : droppableRects.get(next);
    if (next === undefined) intent?.edge(step < 0 ? "Already first" : "Already last");
    if (!rect || next === undefined) return undefined;
    intent?.target(next);
    return {
      x: rect.left + rect.width / 2 - collisionRect.width / 2,
      y: rect.top + rect.height / 2 - collisionRect.height / 2,
    };
  };
