import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import type { PriceSummaryResponse } from "@/lib/api/price-history";
import { InvoiceLineAids, StruckRegularPrice } from "./InvoiceLineAids";

/** W-1870 PR-10 fix 1: the price chip is one line; a long label ellipsizes and the full text stays in title + name. */

jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn().mockResolvedValue({ data: {} }) },
}));

const SUMMARY = {
  "prod-1": {
    last3: [
      {
        date: "2026-12-08T12:00:00.000Z",
        unitPrice: 58,
        unitLabel: "Case",
        unitsPerBox: 12,
        salePack: 12,
      },
    ],
    low: 58,
    high: 58,
  },
} as unknown as PriceSummaryResponse;

describe("PR-10 one-line chip", () => {
  it("never wraps: the label truncates and the button carries the full label as its title", () => {
    renderWithProviders(
      <InvoiceLineAids
        customer={{ id: "c1", businessName: "Acme Co" }}
        item={{ key: "k1", productId: "prod-1", description: "Espresso", unitsPerBox: 12 }}
        locked={false}
        onUsePrice={jest.fn()}
        summary={{ data: SUMMARY, isSuccess: true, isPlaceholderData: false }}
      />,
    );
    const chip = screen.getByRole("button");
    const label = chip.querySelector("span") as HTMLElement;
    expect(label.className).toContain("max-md:truncate"); // a phone card ellipsizes
    expect(label.className).toContain("whitespace-nowrap");
    expect(label.className).toContain("font-normal"); // secondary, not body weight
    expect(label.className).not.toMatch(/(^|\s)truncate/); // from md the date is never clipped
    expect(chip.className).toContain("md:w-max"); // the chip takes the width its text needs, past the Rate cell
    expect(chip.className).toContain("min-w-0");
    expect(chip).toHaveAttribute(
      "title",
      expect.stringMatching(/^Price history: Last \$58\.00, Dec 8/),
    );
  });

  it("the struck list price is left-aligned like the rest of the aid stack", () => {
    renderWithProviders(
      <StruckRegularPrice item={{ unitPrice: 10, regularPrice: 12, isSpecialPrice: true }} />,
    );
    const el = screen.getByText("$12.00");
    expect(el.className).not.toContain("text-right");
  });
});
