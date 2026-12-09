import * as React from "react";
import { renderWithProviders as render, screen } from "@/test-utils/render";
import { PriceChips } from "./PriceHistory";
import type { PriceSummaryEntry } from "@/lib/api/price-history";

/** W-1870 polish R1 (one chip per price and day) and R4 (F09: the invoice chips are not tab stops). */
jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn() } }));

const row = (date: string, unitPrice: number, unitLabel = "Unit") => ({
  date,
  unitPrice,
  unitLabel,
  unitsPerBox: 1,
  salePack: 1,
});
const entry = (rows: ReturnType<typeof row>[]) =>
  ({ last3: rows, low: 1, high: 2 }) as unknown as PriceSummaryEntry;
const chips = () => screen.queryAllByRole("button", { name: /use last price/i });

describe("PriceChips polish (W-1870)", () => {
  it("R1: the same price on the same day and unit shows one chip", () => {
    render(
      <PriceChips
        entry={entry([row("2026-12-08T15:00:00.000Z", 20), row("2026-12-08T09:00:00.000Z", 20)])}
        onUsePrice={jest.fn()}
        showUnit
        labelNewest
      />,
    );
    expect(chips()).toHaveLength(1);
  });

  it("R1: another day, another price or another unit label keeps its chip", () => {
    render(
      <PriceChips
        entry={entry([
          row("2026-12-08T15:00:00.000Z", 20),
          row("2026-12-07T15:00:00.000Z", 20),
          row("2026-12-08T09:00:00.000Z", 21),
        ])}
        onUsePrice={jest.fn()}
        showUnit
      />,
    );
    expect(chips()).toHaveLength(3);
  });

  it("R1: the same price, day and label on a different pack size keeps both chips", () => {
    render(
      <PriceChips
        entry={entry([
          { ...row("2026-12-08T15:00:00.000Z", 20, "Box"), salePack: 12 },
          { ...row("2026-12-08T09:00:00.000Z", 20, "Box"), salePack: 24 },
        ])}
        unitHint="case"
        onUsePrice={jest.fn()}
        showUnit
      />,
    );
    expect(chips()).toHaveLength(2);
  });

  it("R4: with labelNewest the chips are out of the tab order, without it they are not", () => {
    const e = entry([row("2026-12-08T15:00:00.000Z", 20)]);
    const { unmount } = render(<PriceChips entry={e} onUsePrice={jest.fn()} labelNewest />);
    expect(chips()[0]).toHaveAttribute("tabindex", "-1");
    unmount();
    render(<PriceChips entry={e} onUsePrice={jest.fn()} />);
    expect(chips()[0]).not.toHaveAttribute("tabindex");
  });
});
