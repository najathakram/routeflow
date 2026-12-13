import * as React from "react";
import { render, screen } from "@testing-library/react";
import { StatCard } from "@routeflow/ui";

/**
 * jsdom cannot measure layout, so this pins the MECHANISM only: a one-word figure that is wider than
 * its column is set on one line and shrunk by column / figure width, never truncated or wrapped. The
 * real proof is the geometry probe (390 / 1024 / 1440 px) in the PR body.
 */
const fakeWidths = (client: number, scroll: number) => {
  jest.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(client);
  jest.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(scroll);
  jest
    .spyOn(window, "getComputedStyle")
    .mockReturnValue({ fontSize: "24px" } as CSSStyleDeclaration);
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
    fakeWidths(100, 200);
    render(<StatCard stacked={stacked} label="Total" value="$12,345,678.90" />);
    const figure = screen.getByText("$12,345,678.90");
    expect(figure.style.whiteSpace).toBe("nowrap");
    expect(figure.style.fontSize).toBe("12px");
    expect(figure.className).not.toMatch(/truncate|ellipsis|overflow-hidden/);
  });

  it("keeps its normal size when it already fits", () => {
    fakeWidths(100, 100);
    render(<StatCard stacked={stacked} label="Total" value="$1,240.50" />);
    expect(screen.getByText("$1,240.50").style.fontSize).toBe("");
  });
});

it("leaves a multi-word value to wrap as before", () => {
  fakeWidths(100, 200);
  render(<StatCard label="Next stop" value="Acme Foods Wholesale" />);
  const figure = screen.getByText("Acme Foods Wholesale");
  expect(figure.style.whiteSpace).toBe("");
  expect(figure.style.fontSize).toBe("");
});
