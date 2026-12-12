import * as React from "react";
import { act, fireEvent, render } from "@testing-library/react";
import { useScrollAfterSave } from "./use-scroll-after-save";

/**
 * W-671: Save on Edit Items closes the editor and the Line Items card shrinks by ~1750 px. The scroll must be set in
 * the SAME commit as the collapse (a layout effect, before paint), onto the line the operator last edited, or the
 * page clamps to a new position in one frame and then animates. jsdom measures no layout, so the geometry is a mock
 * (rects below are the post-collapse layout the browser would hand the layout effect).
 */

let BOX = { top: 64, height: 780 }; // the inner <main>: the page's scroll container, never window
let ROW = { top: 900, height: 160 }; // the edited row, measured after the collapse
const CARD_TOP = -200; // the card top, measured after the collapse
const START = 1000; // main.scrollTop when Save is pressed

let scrollTop = START;
let layoutSeen: number | null = null;
let api: { markSaved: () => void };
let scrollIntoViewSpy: jest.Mock;

function rect(top: number, height: number): DOMRect {
  return {
    top,
    height,
    bottom: top + height,
    left: 0,
    right: 390,
    width: 390,
    x: 0,
    y: top,
  } as DOMRect;
}

function Harness({ editing }: { editing: boolean }) {
  const { cardRef, markSaved } = useScrollAfterSave(editing);
  api = { markSaved };
  // Declared after the hook's own effects: it sees the scroll position at the end of the layout phase, before any
  // passive effect or timer could have run.
  React.useLayoutEffect(() => {
    if (!editing) layoutSeen = scrollTop;
  });
  return (
    <main data-testid="box" style={{ overflowY: "auto" }}>
      <div ref={cardRef} data-testid="card" tabIndex={-1}>
        {editing ? (
          <>
            <div data-line-id="l1" data-testid="body1">
              <input aria-label="qty 1" />
            </div>
            <div data-line-id="l6">
              <input aria-label="qty 6" />
            </div>
            <div data-line-id="new-1">
              <input aria-label="qty new" />
            </div>
          </>
        ) : (
          <>
            <div data-line-id="l1" />
            <div data-line-id="l6" data-testid="row6" />
          </>
        )}
      </div>
    </main>
  );
}

function mockMedia(reduced: boolean) {
  window.matchMedia = jest.fn().mockImplementation((q: string) => ({
    matches: reduced && q.includes("prefers-reduced-motion"),
    media: q,
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
  })) as unknown as typeof window.matchMedia;
}

beforeEach(() => {
  scrollTop = START;
  BOX = { top: 64, height: 780 };
  ROW = { top: 900, height: 160 };
  layoutSeen = null;
  scrollIntoViewSpy = jest.fn();
  Element.prototype.scrollIntoView =
    scrollIntoViewSpy as unknown as typeof Element.prototype.scrollIntoView;
  jest.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.tagName === "MAIN") return rect(BOX.top, BOX.height);
    if (this.getAttribute("data-line-id") === "l6") return rect(ROW.top, ROW.height);
    if (this.getAttribute("data-testid") === "card") return rect(CARD_TOP, 1361);
    return rect(0, 0);
  });
  Object.defineProperty(HTMLElement.prototype, "scrollTop", {
    configurable: true,
    get: () => scrollTop,
    set: (v: number) => {
      scrollTop = v;
    },
  });
  mockMedia(false);
  // jsdom has no scroll-margin-top: the card reports the 64 px its `scroll-mt-16` class gives it.
  const realComputed = window.getComputedStyle.bind(window);
  jest.spyOn(window, "getComputedStyle").mockImplementation((el: Element) => {
    const cs = realComputed(el);
    if (el.getAttribute("data-testid") !== "card") return cs;
    return new Proxy(cs, {
      get: (t, k) => (k === "scrollMarginTop" ? "64px" : (t as never)[k as never]),
    });
  });
});

afterEach(() => {
  jest.restoreAllMocks();
  // @ts-expect-error remove the test double so later tests see jsdom's own property
  delete HTMLElement.prototype.scrollTop;
});

const CENTERED = START + (ROW.top - BOX.top) - (BOX.height - ROW.height) / 2; // 1526, mid-screen
const CARD_TOP_IN_VIEW = START + (CARD_TOP - BOX.top) - 64; // 672: the card's scroll-mt-16 is honoured

function saveAfterEditing(touch?: string) {
  const view = render(<Harness editing />);
  if (touch) fireEvent.input(view.getByLabelText(touch), { target: { value: "2" } });
  act(() => api.markSaved());
  view.rerender(<Harness editing={false} />);
  return view;
}

describe("useScrollAfterSave (W-671)", () => {
  it("puts the edited row in view in the commit that closes the editor, not after a timer", () => {
    saveAfterEditing("qty 6");
    expect(layoutSeen).toBe(CENTERED);
    expect(scrollTop).toBe(CENTERED);
  });

  it("390: ends at scrollTop 1526 with the row top at 374, inside the viewport and above the toast band at 770", () => {
    saveAfterEditing("qty 6");
    expect(scrollTop).toBe(1526);
    const rowTop = ROW.top - (scrollTop - START); // the row's top after the scroll, in viewport px
    expect(rowTop).toBe(374);
    expect(rowTop).toBeGreaterThanOrEqual(BOX.top);
    expect(rowTop + ROW.height).toBeLessThan(770);
  });

  it("390 with reduced motion: the same end position, instantly", () => {
    mockMedia(true);
    saveAfterEditing("qty 6");
    expect(scrollTop).toBe(1526);
    expect(layoutSeen).toBe(1526);
    expect(scrollIntoViewSpy).not.toHaveBeenCalled();
  });

  it("768: the row stays in view and clear of the toast band at 950", () => {
    BOX = { top: 64, height: 960 };
    ROW = { top: 700, height: 61 };
    saveAfterEditing("qty 6");
    const rowTop = ROW.top - (scrollTop - START);
    expect(rowTop).toBeGreaterThanOrEqual(BOX.top);
    expect(rowTop + ROW.height).toBeLessThan(950);
  });

  it("starts no animated scroll: the collapse and the scroll are one movement", () => {
    saveAfterEditing("qty 6");
    expect(scrollIntoViewSpy).not.toHaveBeenCalled();
  });

  it("ends in the same place, instantly, under reduced motion", () => {
    mockMedia(true);
    saveAfterEditing("qty 6");
    expect(layoutSeen).toBe(CENTERED);
    expect(scrollIntoViewSpy).not.toHaveBeenCalled();
  });

  it("knows the row from what the operator last touched in the editor", () => {
    saveAfterEditing("qty 6");
    expect(layoutSeen).toBe(CENTERED);
  });

  it("a line the read view does not have (a new line) falls back to the card top", () => {
    saveAfterEditing("qty new");
    expect(layoutSeen).toBe(CARD_TOP_IN_VIEW);
  });

  it("a save that touched no row brings the card top into view, as before", () => {
    saveAfterEditing();
    expect(layoutSeen).toBe(CARD_TOP_IN_VIEW);
  });

  it("a plain tap on another line's body after editing does not move the target (the edited row wins)", () => {
    const view = render(<Harness editing />);
    fireEvent.input(view.getByLabelText("qty 6"), { target: { value: "2" } });
    fireEvent.click(view.getByTestId("body1")); // line 1's card body, not a control
    act(() => api.markSaved());
    view.rerender(<Harness editing={false} />);
    expect(layoutSeen).toBe(CENTERED);
    expect(scrollTop).toBe(1526);
  });

  it("takes the tabindex back off the row when focus leaves it", () => {
    const view = saveAfterEditing("qty 6");
    const row = view.getByTestId("row6");
    expect(row.getAttribute("tabindex")).toBe("-1");
    act(() => row.blur());
    expect(row.hasAttribute("tabindex")).toBe(false);
  });

  it("moves focus to the edited row so it is not lost to the page body", () => {
    const view = saveAfterEditing("qty 6");
    expect(document.activeElement).toBe(view.getByTestId("row6"));
  });

  it("keeps today's smooth scroll to the card top at lg and up", () => {
    window.matchMedia = jest.fn().mockImplementation((q: string) => ({
      matches: q.includes("min-width: 1024px"),
      media: q,
    })) as unknown as typeof window.matchMedia;
    saveAfterEditing("qty 6");
    expect(scrollTop).toBe(START);
    expect(scrollIntoViewSpy).toHaveBeenCalledWith({ block: "start", behavior: "smooth" });
  });

  it("does not scroll when the editor is cancelled", () => {
    const view = render(<Harness editing />);
    fireEvent.input(view.getByLabelText("qty 6"), { target: { value: "2" } });
    view.rerender(<Harness editing={false} />);
    expect(layoutSeen).toBe(START);
    expect(scrollTop).toBe(START);
  });

  it("forgets a row touched in a cancelled edit: the next save that touches none scrolls to the card top", () => {
    const view = render(<Harness editing />);
    fireEvent.input(view.getByLabelText("qty 6"), { target: { value: "2" } });
    view.rerender(<Harness editing={false} />); // cancelled
    view.rerender(<Harness editing />);
    act(() => api.markSaved());
    view.rerender(<Harness editing={false} />);
    expect(layoutSeen).toBe(CARD_TOP_IN_VIEW);
  });

  it("does not scroll on opening the editor", () => {
    render(<Harness editing />);
    expect(scrollTop).toBe(START);
    expect(scrollIntoViewSpy).not.toHaveBeenCalled();
  });
});
