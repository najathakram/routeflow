import * as React from "react";
import { render, cleanup } from "@testing-library/react";
import { useBottomBarInset, useInsetBarRef } from "./useBottomBarInset";

/**
 * W-1861, then W-2425: a bar that lies over the page (fixed or sticky) publishes its height as --rf-bottom-bar-h on
 * <html> while mounted, so messages sit above it. A bar that is an ordinary row at this width covers nothing.
 */
const VAR = "--rf-bottom-bar-h";

type Cb = () => void;
let callbacks: Cb[] = [];
let height = 0;

class MockResizeObserver {
  constructor(cb: Cb) {
    callbacks.push(cb);
  }
  observe() {}
  disconnect() {}
  unobserve() {}
}

type Position = "static" | "sticky" | "fixed";
let position: Position = "sticky";

function Bar({ active = true }: { active?: boolean }) {
  const ref = React.useRef<HTMLDivElement>(null);
  useBottomBarInset(ref, active);
  return <div ref={ref} data-testid="bar" style={{ position }} />;
}

beforeEach(() => {
  callbacks = [];
  height = 120;
  position = "sticky";
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = MockResizeObserver;
  jest.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(() => height);
});
afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
});

describe("useBottomBarInset (W-1861)", () => {
  it("sets the variable on mount", () => {
    render(<Bar />);
    expect(document.documentElement.style.getPropertyValue(VAR)).toBe("120px");
  });

  it("follows the bar when it resizes", () => {
    render(<Bar />);
    height = 176;
    callbacks.forEach((cb) => cb());
    expect(document.documentElement.style.getPropertyValue(VAR)).toBe("176px");
  });

  it("removes the variable on unmount", () => {
    const { unmount } = render(<Bar />);
    unmount();
    expect(document.documentElement.style.getPropertyValue(VAR)).toBe("");
  });

  it("does nothing while inactive", () => {
    render(<Bar active={false} />);
    expect(document.documentElement.style.getPropertyValue(VAR)).toBe("");
  });

  it("publishes nothing for a bar that is an ordinary row at this width (W-2425)", () => {
    position = "static";
    render(<Bar />);
    expect(document.documentElement.style.getPropertyValue(VAR)).toBe("");
  });

  it("follows a bar that stops being fixed when the window gets wider (W-2425)", () => {
    const { getByTestId } = render(<Bar />);
    expect(document.documentElement.style.getPropertyValue(VAR)).toBe("120px");
    getByTestId("bar").style.position = "static";
    window.dispatchEvent(new Event("resize"));
    expect(document.documentElement.style.getPropertyValue(VAR)).toBe("");
  });

  it("publishes the distance from the viewport bottom for a fixed bar raised off the edge", () => {
    jest
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(() => ({ top: window.innerHeight - 24 - 40 }) as DOMRect);
    position = "fixed";
    height = 40;
    render(<Bar />);
    expect(document.documentElement.style.getPropertyValue(VAR)).toBe("64px");
  });

  it("keeps the larger bar's height until the last bar unmounts", () => {
    height = 80;
    const a = render(<Bar />);
    height = 176;
    const b = render(<Bar />);
    expect(document.documentElement.style.getPropertyValue(VAR)).toBe("176px");
    b.unmount();
    expect(document.documentElement.style.getPropertyValue(VAR)).toBe("80px");
    a.unmount();
    expect(document.documentElement.style.getPropertyValue(VAR)).toBe("");
  });
});

describe("useInsetBarRef (W-1861)", () => {
  function Host({ active, setter }: { active: boolean; setter: (el: HTMLElement | null) => void }) {
    const cb = useInsetBarRef(setter, active);
    return <div ref={cb} data-testid="bar" style={{ position }} />;
  }

  it("hands the element to the setter and publishes while active", () => {
    const setter = jest.fn();
    const { getByTestId, unmount } = render(<Host active setter={setter} />);
    expect(setter).toHaveBeenCalledWith(getByTestId("bar"));
    expect(document.documentElement.style.getPropertyValue(VAR)).toBe("120px");
    unmount();
    expect(setter).toHaveBeenLastCalledWith(null);
    expect(document.documentElement.style.getPropertyValue(VAR)).toBe("");
  });

  it("publishes nothing while inactive, then publishes once active", () => {
    const setter = jest.fn();
    const { rerender } = render(<Host active={false} setter={setter} />);
    expect(document.documentElement.style.getPropertyValue(VAR)).toBe("");
    rerender(<Host active setter={setter} />);
    expect(document.documentElement.style.getPropertyValue(VAR)).toBe("120px");
  });
});
