import * as React from "react";
import { render, screen, fireEvent } from "@testing-library/react";
import { gridCell, gridKeyTarget, useGridNav, type GridCell, type GridShape } from "./use-grid-nav";
import { useHeldQty } from "@/components/use-held-qty";

// W-1484 S3n: spec §3.2 keyboard map. T5 is the pure part; the rest drive the hook on a small grid in the DOM.

const shape = (rows: number, cols: number, fresh = false, missing: GridCell[] = []): GridShape => ({
  rows,
  cols,
  fresh,
  isCell: (c) => !missing.some((m) => m.row === c.row && m.col === c.col),
});

describe("gridKeyTarget (T5)", () => {
  it("ArrowDown on row 0 goes to row 1, same column", () => {
    expect(gridKeyTarget({ key: "ArrowDown" }, { row: 0, col: 2 }, shape(3, 4))).toEqual({
      kind: "move",
      to: { row: 1, col: 2 },
    });
  });

  it("Enter on the last row stays in the same cell (never a new row)", () => {
    expect(gridKeyTarget({ key: "Enter" }, { row: 2, col: 1 }, shape(3, 4))).toEqual({
      kind: "move",
      to: { row: 2, col: 1 },
    });
  });

  it("Shift+Enter goes up; ArrowUp on row 0 stays", () => {
    expect(
      gridKeyTarget({ key: "Enter", shiftKey: true }, { row: 2, col: 1 }, shape(3, 4)),
    ).toEqual({
      kind: "move",
      to: { row: 1, col: 1 },
    });
    expect(gridKeyTarget({ key: "ArrowUp" }, { row: 0, col: 1 }, shape(3, 4))).toEqual({
      kind: "move",
      to: { row: 0, col: 1 },
    });
  });

  it("Left and Right move only while the cell is fresh, and stop at the edge", () => {
    expect(gridKeyTarget({ key: "ArrowRight" }, { row: 0, col: 1 }, shape(2, 3, false))).toBeNull();
    expect(gridKeyTarget({ key: "ArrowRight" }, { row: 0, col: 1 }, shape(2, 3, true))).toEqual({
      kind: "move",
      to: { row: 0, col: 2 },
    });
    expect(gridKeyTarget({ key: "ArrowRight" }, { row: 0, col: 2 }, shape(2, 3, true))).toEqual({
      kind: "move",
      to: { row: 0, col: 2 },
    });
  });

  it("skips a read-only cell (a received line's locked quantity) to the next editable one", () => {
    expect(
      gridKeyTarget(
        { key: "ArrowDown" },
        { row: 0, col: 1 },
        shape(3, 2, false, [{ row: 1, col: 1 }]),
      ),
    ).toEqual({ kind: "move", to: { row: 2, col: 1 } });
  });

  it("Escape restores; modified keys and other keys are not the grid's", () => {
    expect(gridKeyTarget({ key: "Escape" }, { row: 0, col: 0 }, shape(1, 1))).toEqual({
      kind: "revert",
    });
    expect(gridKeyTarget({ key: "s", ctrlKey: true }, { row: 0, col: 0 }, shape(1, 1))).toBeNull();
    expect(
      gridKeyTarget({ key: "ArrowDown", altKey: true }, { row: 0, col: 0 }, shape(2, 1)),
    ).toBeNull();
    expect(
      gridKeyTarget({ key: "ArrowDown", shiftKey: true }, { row: 0, col: 0 }, shape(2, 1)),
    ).toBeNull();
    expect(gridKeyTarget({ key: "Tab" }, { row: 0, col: 0 }, shape(2, 1))).toBeNull();
    expect(gridKeyTarget({ key: "7" }, { row: 0, col: 0 }, shape(2, 1))).toBeNull();
  });
});

interface Line {
  qty: number;
  cost: string;
}

function HeldQtyCell({
  line,
  row,
  onQty,
}: {
  line: Line;
  row: number;
  onQty: (n: number) => void;
}) {
  const held = useHeldQty(line.qty, (n) => onQty(Number.isNaN(n) ? line.qty : n), {
    commit: "enter",
  });
  return (
    <input type="number" aria-label={`Qty line ${row + 1}`} {...held!} {...gridCell(row, 0)} />
  );
}

/** A two-column grid like the PO lines table: a held quantity and a plain cost, plus a Remove button per row. */
function TestGrid({
  initial,
  onSubmit,
  lockedQtyRows = [],
}: {
  initial: Line[];
  onSubmit?: () => void;
  lockedQtyRows?: number[];
}) {
  const [lines, setLines] = React.useState(initial);
  const nav = useGridNav();
  const put = (i: number, patch: Partial<Line>) =>
    setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit?.();
      }}
    >
      <table {...nav}>
        <tbody>
          {lines.map((l, i) => (
            <tr key={i}>
              <td>
                {lockedQtyRows.includes(i) ? (
                  <input
                    aria-label={`Qty line ${i + 1}`}
                    value={l.qty}
                    disabled
                    readOnly
                    {...gridCell(i, 0)}
                  />
                ) : (
                  <HeldQtyCell line={l} row={i} onQty={(n) => put(i, { qty: n })} />
                )}
              </td>
              <td>
                <input
                  aria-label={`Cost line ${i + 1}`}
                  value={l.cost}
                  onChange={(e) => put(i, { cost: e.target.value })}
                  {...gridCell(i, 1)}
                />
              </td>
              <td>
                <button type="button">Remove</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <output data-testid="lines">{JSON.stringify(lines)}</output>
    </form>
  );
}

const LINES: Line[] = [
  { qty: 5, cost: "2.50" },
  { qty: 3, cost: "1.00" },
  { qty: 7, cost: "4.00" },
];

const cell = (name: string) => screen.getByLabelText(name) as HTMLInputElement;

describe("useGridNav on a grid", () => {
  it("ArrowDown in a number box keeps its value and moves to the next row (T6 shape)", () => {
    render(<TestGrid initial={LINES} />);
    const qty1 = cell("Qty line 1");
    qty1.focus();
    const notPrevented = fireEvent.keyDown(qty1, { key: "ArrowDown" });
    expect(notPrevented).toBe(false); // the number box's own step is cancelled
    expect(qty1.value).toBe("5");
    expect(document.activeElement).toBe(cell("Qty line 2"));
  });

  it("a cell reached by keyboard has its text selected and is fresh", () => {
    render(<TestGrid initial={LINES} />);
    cell("Cost line 1").focus();
    fireEvent.keyDown(cell("Cost line 1"), { key: "ArrowDown" });
    const cost2 = cell("Cost line 2");
    expect(document.activeElement).toBe(cost2);
    expect(cost2.dataset.gridFresh).toBe("1");
    expect([cost2.selectionStart, cost2.selectionEnd]).toEqual([0, cost2.value.length]);
  });

  it("Left and Right move cells while fresh, and move the caret after typing", () => {
    render(<TestGrid initial={LINES} />);
    const cost1 = cell("Cost line 1");
    cost1.focus();
    fireEvent.keyDown(cost1, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(cell("Qty line 1"));
    fireEvent.keyDown(cell("Qty line 1"), { key: "ArrowRight" });
    expect(document.activeElement).toBe(cost1);

    fireEvent.input(cost1, { target: { value: "2.75" } });
    expect(cost1.dataset.gridFresh).toBeUndefined();
    expect(fireEvent.keyDown(cost1, { key: "ArrowLeft" })).toBe(true); // the caret's key, not the grid's
    expect(document.activeElement).toBe(cost1);
  });

  it("a click makes the cell not fresh, so Left and Right stay with the caret", () => {
    render(<TestGrid initial={LINES} />);
    const cost2 = cell("Cost line 2");
    fireEvent.pointerDown(cost2);
    cost2.focus();
    expect(cost2.dataset.gridFresh).toBeUndefined();
    expect(fireEvent.keyDown(cost2, { key: "ArrowLeft" })).toBe(true);
    expect(document.activeElement).toBe(cost2);
  });

  it("Enter commits the held quantity, moves down, and never submits the form (T7 shape)", () => {
    const onSubmit = jest.fn();
    render(<TestGrid initial={LINES} onSubmit={onSubmit} />);
    const qty1 = cell("Qty line 1");
    qty1.focus();
    fireEvent.change(qty1, { target: { value: "9" } });
    expect(fireEvent.keyDown(qty1, { key: "Enter" })).toBe(false);
    expect(JSON.parse(screen.getByTestId("lines").textContent!)[0].qty).toBe(9);
    expect(document.activeElement).toBe(cell("Qty line 2"));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("Enter on the last row stays in the cell; the grid keeps its three rows", () => {
    render(<TestGrid initial={LINES} />);
    const cost3 = cell("Cost line 3");
    cost3.focus();
    expect(fireEvent.keyDown(cost3, { key: "Enter" })).toBe(false);
    expect(document.activeElement).toBe(cost3);
    expect(screen.getAllByRole("row")).toHaveLength(3);
  });

  it("Escape restores a typed cost to its value at focus and keeps the session (no propagation)", () => {
    const outer = jest.fn();
    render(
      <div onKeyDown={outer}>
        <TestGrid initial={LINES} />
      </div>,
    );
    const cost1 = cell("Cost line 1");
    cost1.focus();
    fireEvent.change(cost1, { target: { value: "9.99" } });
    expect(cost1.value).toBe("9.99");
    expect(fireEvent.keyDown(cost1, { key: "Escape" })).toBe(false);
    expect(cost1.value).toBe("2.50");
    expect(JSON.parse(screen.getByTestId("lines").textContent!)[0].cost).toBe("2.50");
    expect(outer).not.toHaveBeenCalled();
    expect(cost1.dataset.gridFresh).toBe("1");
  });

  it("Escape on a held quantity drops the typed text and does not re-hold it", () => {
    render(<TestGrid initial={LINES} />);
    const qty1 = cell("Qty line 1");
    qty1.focus();
    fireEvent.change(qty1, { target: { value: "9" } });
    expect(qty1.hasAttribute("data-qty-held")).toBe(true);
    fireEvent.keyDown(qty1, { key: "Escape" });
    expect(qty1.value).toBe("5");
    expect(qty1.hasAttribute("data-qty-held")).toBe(false);
    expect(JSON.parse(screen.getByTestId("lines").textContent!)[0].qty).toBe(5);
  });

  it("Escape with nothing to restore goes on to the page (a modal can still close)", () => {
    const outer = jest.fn();
    render(
      <div onKeyDown={outer}>
        <TestGrid initial={LINES} />
      </div>,
    );
    const cost1 = cell("Cost line 1");
    cost1.focus();
    expect(fireEvent.keyDown(cost1, { key: "Escape" })).toBe(true);
    expect(outer).toHaveBeenCalledTimes(1);
  });

  it("a disabled (received, locked) cell is skipped", () => {
    render(<TestGrid initial={LINES} lockedQtyRows={[1]} />);
    const qty1 = cell("Qty line 1");
    qty1.focus();
    fireEvent.keyDown(qty1, { key: "ArrowDown" });
    expect(document.activeElement).toBe(cell("Qty line 3"));
  });

  it("keys on a button in the grid, and a key a control already used, are left alone", () => {
    render(<TestGrid initial={LINES} />);
    const remove = screen.getAllByRole("button", { name: "Remove" })[0]!;
    remove.focus();
    expect(fireEvent.keyDown(remove, { key: "Enter" })).toBe(true);
    expect(document.activeElement).toBe(remove);

    const cost1 = cell("Cost line 1");
    cost1.focus();
    const used = new KeyboardEvent("keydown", {
      key: "ArrowDown",
      bubbles: true,
      cancelable: true,
    });
    used.preventDefault();
    cost1.dispatchEvent(used);
    expect(document.activeElement).toBe(cost1);
  });

  it("Ctrl or Meta keys pass through (Ctrl+S belongs to the editor)", () => {
    render(<TestGrid initial={LINES} />);
    const cost1 = cell("Cost line 1");
    cost1.focus();
    expect(fireEvent.keyDown(cost1, { key: "s", ctrlKey: true })).toBe(true);
    expect(fireEvent.keyDown(cost1, { key: "ArrowDown", metaKey: true })).toBe(true);
    expect(document.activeElement).toBe(cost1);
  });
});
