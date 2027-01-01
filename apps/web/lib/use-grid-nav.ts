import * as React from "react";

/**
 * Keyboard movement in an editable grid (W-1484 S3n; spec §3.2). It knows no page: a grid spreads `useGridNav()` on its
 * container and `gridCell(row, col)` on each editable input or select. Only tagged cells move; buttons and links in the
 * grid keep their own keys.
 *
 * | Key | Does |
 * | Tab / Shift+Tab | not intercepted (native order) |
 * | Enter / Shift+Enter | moves down / up, same column; on the last row it stays. Never adds a row; never submits a form |
 * | Arrow Up / Down | moves a row, same column; a number box's own step is cancelled |
 * | Arrow Left / Right | moves a cell only while the cell is "fresh" (reached by keyboard, text selected); after typing or a click they move the caret |
 * | Escape | restores the cell to its value at focus; with nothing to restore the key goes on (a modal's own Escape) |
 *
 * A control that already used the key (`preventDefault`, e.g. a combobox picking an option) keeps it. A held quantity
 * cell (`useHeldQty`) commits on Enter and drops its text on Escape by itself; this hook only moves. A select and a
 * textarea keep their arrows (a select changes option; a textarea moves lines); a textarea keeps Enter too.
 * No clock and no document listener: everything runs in the grid's own React handlers.
 */

export interface GridCell {
  row: number;
  col: number;
}

export interface GridKey {
  key: string;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
}

export interface GridShape {
  rows: number;
  cols: number;
  /** The cell the key is in was reached by keyboard and nothing was typed or clicked since. */
  fresh: boolean;
  /** An editable cell exists at this place (a read-only or missing cell is skipped). */
  isCell: (at: GridCell) => boolean;
}

export type GridKeyAction = { kind: "move"; to: GridCell } | { kind: "revert" };

/** Nearest editable cell from `at` in one direction; `at` itself when there is none (clamped, never a new row). */
function step(at: GridCell, dRow: number, dCol: number, grid: GridShape): GridCell {
  for (
    let row = at.row + dRow, col = at.col + dCol;
    row >= 0 && row < grid.rows && col >= 0 && col < grid.cols;
    row += dRow, col += dCol
  ) {
    if (grid.isCell({ row, col })) return { row, col };
  }
  return at;
}

/** What a key does in a grid cell (pure; T5). null = not the grid's key: the browser or the control keeps it. */
export function gridKeyTarget(k: GridKey, at: GridCell, grid: GridShape): GridKeyAction | null {
  if (k.ctrlKey || k.altKey || k.metaKey) return null;
  switch (k.key) {
    case "Enter":
      return { kind: "move", to: step(at, k.shiftKey ? -1 : 1, 0, grid) };
    case "ArrowDown":
    case "ArrowUp":
      if (k.shiftKey) return null;
      return { kind: "move", to: step(at, k.key === "ArrowDown" ? 1 : -1, 0, grid) };
    case "ArrowLeft":
    case "ArrowRight":
      if (k.shiftKey || !grid.fresh) return null;
      return { kind: "move", to: step(at, 0, k.key === "ArrowRight" ? 1 : -1, grid) };
    case "Escape":
      return k.shiftKey ? null : { kind: "revert" };
    default:
      return null;
  }
}

const ROW = "data-grid-row";
const COL = "data-grid-col";

/** Spread on each editable cell. */
export const gridCell = (row: number, col: number) => ({ [ROW]: row, [COL]: col }) as const;

type Editable = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

function cellAt(el: EventTarget | null): { el: Editable; at: GridCell } | null {
  if (
    !(
      el instanceof HTMLInputElement ||
      el instanceof HTMLSelectElement ||
      el instanceof HTMLTextAreaElement
    ) ||
    !el.hasAttribute(ROW)
  )
    return null;
  return { el, at: { row: Number(el.getAttribute(ROW)), col: Number(el.getAttribute(COL)) } };
}

function selectText(el: Editable) {
  if (el instanceof HTMLSelectElement) return;
  try {
    el.select();
  } catch {
    /* an input type with no selection */
  }
}

/** Sets a React-controlled field's value the way typing does, so its onChange runs. */
export function restoreValue(el: Editable, value: string) {
  const proto =
    el instanceof HTMLSelectElement
      ? HTMLSelectElement.prototype
      : el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
  el.dispatchEvent(
    new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }),
  );
}

export interface GridNavProps {
  onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => void;
  onFocus: (e: React.FocusEvent<HTMLElement>) => void;
  onBlur: (e: React.FocusEvent<HTMLElement>) => void;
  onPointerDown: (e: React.PointerEvent<HTMLElement>) => void;
  onInput: (e: React.FormEvent<HTMLElement>) => void;
}

/** Spread on the grid's container (a table, or the stacked card list). */
export function useGridNav(): GridNavProps {
  const atFocus = React.useRef(new WeakMap<Element, string>());
  const pointed = React.useRef<Element | null>(null);

  return React.useMemo<GridNavProps>(
    () => ({
      onFocus: (e) => {
        const hit = cellAt(e.target);
        if (!hit) return;
        atFocus.current.set(hit.el, hit.el.value);
        if (pointed.current === hit.el) {
          delete hit.el.dataset.gridFresh;
        } else {
          hit.el.dataset.gridFresh = "1";
          selectText(hit.el);
        }
      },
      onBlur: (e) => {
        if (pointed.current === e.target) pointed.current = null;
      },
      onPointerDown: (e) => {
        const hit = cellAt(e.target);
        pointed.current = hit?.el ?? null;
        if (hit) delete hit.el.dataset.gridFresh;
      },
      onInput: (e) => {
        const hit = cellAt(e.target);
        if (hit) delete hit.el.dataset.gridFresh;
      },
      onKeyDown: (e) => {
        if (e.defaultPrevented || e.nativeEvent.isComposing) return;
        const hit = cellAt(e.target);
        if (!hit) return;
        const { el, at } = hit;
        const vertical = e.key === "ArrowUp" || e.key === "ArrowDown";
        if (el instanceof HTMLTextAreaElement && (vertical || e.key === "Enter")) return;
        if (el instanceof HTMLSelectElement && vertical) return;

        const cells = new Map<string, Editable>();
        let rows = 0;
        let cols = 0;
        e.currentTarget.querySelectorAll(`[${ROW}]`).forEach((node) => {
          const c = cellAt(node);
          if (!c || c.el.disabled) return;
          cells.set(`${c.at.row}:${c.at.col}`, c.el);
          rows = Math.max(rows, c.at.row + 1);
          cols = Math.max(cols, c.at.col + 1);
        });
        const action = gridKeyTarget(e, at, {
          rows,
          cols,
          fresh: el.dataset.gridFresh === "1",
          isCell: (c) => cells.has(`${c.row}:${c.col}`),
        });
        if (!action) return;

        if (action.kind === "revert") {
          const before = atFocus.current.get(el);
          // A held quantity cell drops its own text on Escape (useHeldQty); writing here too would re-hold it.
          const held = el.hasAttribute("data-qty-held");
          if (!held && (before === undefined || before === el.value)) return; // nothing to restore: Escape goes on
          e.preventDefault();
          e.stopPropagation();
          if (!held && before !== undefined) restoreValue(el, before);
          el.dataset.gridFresh = "1";
          selectText(el);
          return;
        }

        e.preventDefault(); // no number-box step, no form submit
        const to = cells.get(`${action.to.row}:${action.to.col}`);
        if (to && to !== el) {
          pointed.current = null;
          to.focus(); // onFocus marks it fresh and selects its text
        }
      },
    }),
    [],
  );
}
