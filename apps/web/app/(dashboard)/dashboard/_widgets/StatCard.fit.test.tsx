import * as React from "react";
import { render, screen } from "@testing-library/react";
import { StatCard } from "@routeflow/ui";

/**
 * jsdom cannot measure layout, so this pins the MECHANISM only: a one-word figure wider than its column
 * is set on one line and shrunk to the column (never below 14px); a card with an icon whose figure cannot
 * fit beside the icon at 14px moves the figure to the card's full width; past that it breaks only after a
 * comma. The real proof is the geometry probe (390 / 768 / 1024 / 1440 px) in the PR body.
 * `need` is the figure's width on one line at its class size, `col` the column it sits in, `card` the card.
 */
const FONT = 24;
const fake = ({ col, need, card = 500 }: { col: number; need: number; card?: number }) => {
  jest.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    const width =
      this.style.width === "max-content" ? need : this.hasAttribute("data-stat-card") ? card : col;
    return { width } as DOMRect;
  });
  jest.spyOn(window, "getComputedStyle").mockReturnValue({
    fontSize: `${FONT}px`,
    paddingLeft: "16px",
    paddingRight: "16px",
    borderLeftWidth: "0px",
    borderRightWidth: "0px",
  } as CSSStyleDeclaration);
};

beforeEach(() => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
});
afterEach(() => jest.restoreAllMocks());

describe.each([
  ["default", false],
  ["stacked", true],
])("StatCard %s layout: a long money figure", (_name, stacked) => {
  it("is kept on one line and shrunk to its column, not truncated", () => {
    fake({ col: 100, need: 150 });
    render(<StatCard stacked={stacked} label="Total" value="$12,345,678.90" />);
    const figure = screen.getByText("$12,345,678.90");
    expect(figure.style.whiteSpace).toBe("nowrap");
    expect(figure.style.fontSize).toBe("16px");
    expect(figure.className).not.toMatch(/truncate|ellipsis|overflow-hidden/);
  });

  it("never goes below 14px: past that it breaks only after a comma, never between digits", () => {
    fake({ col: 100, need: 200 });
    render(<StatCard stacked={stacked} label="Total" value="$12,345,678.90" />);
    const figure = screen.getByText("$12,345,678.90");
    expect(figure.style.fontSize).toBe("14px");
    expect(figure.style.whiteSpace).toBe("");
    expect(figure.style.overflowWrap).toBe("");
    expect(figure.querySelectorAll("wbr")).toHaveLength(2);
    // each <wbr> sits right after a comma and the text is unchanged
    for (const w of Array.from(figure.querySelectorAll("wbr")))
      expect(w.previousSibling?.textContent).toMatch(/,$/);
    expect(figure.textContent).toBe("$12,345,678.90");
  });

  it("keeps its normal size when it already fits", () => {
    fake({ col: 100, need: 100 });
    render(<StatCard stacked={stacked} label="Total" value="$1,240.50" />);
    expect(screen.getByText("$1,240.50").style.fontSize).toBe("");
  });
});

describe("StatCard default layout with an icon", () => {
  const icon = <svg data-testid="icon" />;

  it("moves the figure to the card's full width when it cannot fit beside the icon at 14px", () => {
    // card content 500 - 32 = 468, beside the icon 468 - 56 = 412; at 14px the figure needs 450
    fake({ col: 300, need: (450 / 14) * FONT });
    render(<StatCard label="Total" value="$123,456.78" icon={icon} />);
    const figure = screen.getByText("$123,456.78");
    expect(figure.parentElement?.hasAttribute("data-stat-card")).toBe(true);
  });

  it("keeps the figure beside the icon when 14px fits there", () => {
    fake({ col: 300, need: (300 / 14) * FONT });
    render(<StatCard label="Total" value="$123,456.78" icon={icon} />);
    const figure = screen.getByText("$123,456.78");
    expect(figure.parentElement?.hasAttribute("data-stat-card")).toBe(false);
  });

  it("never moves a card with no icon", () => {
    fake({ col: 100, need: 1000 });
    render(<StatCard label="Total" value="$123,456.78" />);
    expect(screen.getByText("$123,456.78").parentElement?.hasAttribute("data-stat-card")).toBe(
      false,
    );
  });

  it("keeps the trend below the figure in the full-width position", () => {
    fake({ col: 300, need: (450 / 14) * FONT });
    render(<StatCard label="Total" value="$123,456.78" icon={icon} trend={5} note="Since May" />);
    const figure = screen.getByText("$123,456.78");
    expect(screen.getByText("Since May")).toBeInTheDocument();
    expect(figure.compareDocumentPosition(screen.getByText(/5%/))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });
});

it("leaves a multi-word value to wrap as before", () => {
  fake({ col: 100, need: 200 });
  render(<StatCard label="Next stop" value="Acme Foods Wholesale" />);
  const figure = screen.getByText("Acme Foods Wholesale");
  expect(figure.style.whiteSpace).toBe("");
  expect(figure.style.fontSize).toBe("");
});

it("never adds a break point inside a number in a multi-word value", () => {
  fake({ col: 100, need: 200 });
  render(<StatCard label="Net sold" value="12,400 pcs (1,033 boxes + 4 pcs)" />);
  const figure = screen.getByText("12,400 pcs (1,033 boxes + 4 pcs)");
  expect(figure.querySelectorAll("wbr")).toHaveLength(0);
});

it("goes back beside the label when a moved card loses its icon", () => {
  fake({ col: 300, need: (450 / 14) * FONT });
  const { rerender } = render(<StatCard label="Total" value="$123,456.78" icon={<svg />} />);
  expect(screen.getByText("$123,456.78").parentElement?.hasAttribute("data-stat-card")).toBe(true);
  rerender(<StatCard label="Total" value="$123,456.78" />);
  expect(screen.getByText("$123,456.78").parentElement?.hasAttribute("data-stat-card")).toBe(false);
});

it("clears the fit when the value turns into several words", () => {
  fake({ col: 100, need: 150 });
  const { rerender } = render(<StatCard label="Next stop" value="Bobsmarketplace" />);
  expect(screen.getByText("Bobsmarketplace").style.fontSize).toBe("16px");
  rerender(<StatCard label="Next stop" value="Acme Foods Wholesale" />);
  const figure = screen.getByText("Acme Foods Wholesale");
  expect(figure.style.whiteSpace).toBe("");
  expect(figure.style.fontSize).toBe("");
});

describe.each([
  ["default", false],
  ["stacked", true],
])("StatCard %s layout: a note", (_name, stacked) => {
  it("sits below the figure, outside it, in tabular digits", () => {
    fake({ col: 100, need: 150 });
    render(
      <StatCard stacked={stacked} label="Stock" value="$12,345,678.90" note="1 done · 2 to go" />,
    );
    const figure = screen.getByText("$12,345,678.90");
    const note = screen.getByText("1 done · 2 to go");
    expect(figure.style.fontSize).toBe("16px");
    expect(figure.contains(note)).toBe(false);
    expect(figure.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(note.className).toMatch(/tabular-nums/);
  });
});
