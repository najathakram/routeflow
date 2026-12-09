import * as React from "react";
import { act, fireEvent, renderWithProviders, screen } from "@/test-utils/render";
import { PriceHistoryButton } from "./PriceHistory";

/** W-1870 PR-10: the price-history dialog fades OUT (accelerate, 150 ms) like the Sale date popover; reduced motion closes at once. */

jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn().mockResolvedValue({ data: { rows: [], summaries: [] } }) },
}));

function motion(reduce: boolean) {
  window.matchMedia = ((q: string) => ({
    matches: q.includes("no-preference") ? !reduce : false,
    media: q,
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
    addListener: jest.fn(),
    removeListener: jest.fn(),
  })) as unknown as typeof window.matchMedia;
}

const open = () => {
  renderWithProviders(
    <PriceHistoryButton customerId="c1" productId="p1" productName="Cola" onUsePrice={jest.fn()} />,
  );
  fireEvent.click(screen.getByRole("button", { name: /price history/i }));
  expect(screen.getByRole("dialog", { name: "Price history" })).not.toHaveAttribute("data-leaving");
};

describe("price-history exit fade", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("with motion allowed the dialog stays mounted, marked leaving, for 150 ms, then goes", () => {
    motion(false);
    open();
    fireEvent.keyDown(window, { key: "Escape" });
    const dlg = screen.getByRole("dialog", { name: "Price history" });
    expect(dlg).toHaveAttribute("data-leaving");
    act(() => {
      jest.advanceTimersByTime(160);
    });
    expect(screen.queryByRole("dialog", { name: "Price history" })).toBeNull();
  });

  it("with reduced motion it closes at once", () => {
    motion(true);
    open();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Price history" })).toBeNull();
  });
});
