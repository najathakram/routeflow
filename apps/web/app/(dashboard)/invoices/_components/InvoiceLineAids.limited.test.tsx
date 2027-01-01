import * as React from "react";
import { fireEvent, renderWithProviders, screen } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import type { PriceSummaryResponse } from "@/lib/api/price-history";
import { StaffAccessValue } from "@/lib/staff-access";
import { InvoiceLineAids } from "./InvoiceLineAids";

/** W-3924: a ready-made access sees the last price this customer paid, as text, or as one tap with the price switch. */

jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn().mockResolvedValue({ data: {} }) },
}));

const sale = (unitLabel: string, unitPrice: number, salePack: number, date: string) => ({
  ...{ date, unitPrice, unitLabel, salePack },
  unitsPerBox: salePack > 1 ? salePack : null,
});
const answer = (...last3: object[]) => ({
  data: { p1: { last3 } } as unknown as PriceSummaryResponse,
  isSuccess: true,
  isPlaceholderData: false,
});
const CASE = sale("Case", 18, 12, "2026-12-12T12:00:00.000Z");
const EACH = sale("Each", 2, 1, "2026-12-20T12:00:00.000Z");
const WAITS = { isSuccess: false, isPlaceholderData: false };
const LINE = { key: "k1", productId: "p1", description: "Cola", unitsPerBox: 12 };
const use = jest.fn();
const show = (pricesOpen: boolean, over: Partial<React.ComponentProps<typeof InvoiceLineAids>>) =>
  renderWithProviders(
    <StaffAccessValue value={{ limited: true, mayRecordPayments: true, pricesOpen }}>
      <div data-testid="cell">
        <InvoiceLineAids
          item={LINE}
          customer={{ id: "c1", businessName: "Acme Co" }}
          summary={answer(CASE)}
          locked={false}
          onUsePrice={use}
          {...over}
        />
      </div>
    </StaffAccessValue>,
  );
const cell = () => screen.getByTestId("cell");
/** The year is said only once it is over, so the words don't depend on the day this runs. */
const noYear = (text: string | null) => text?.replace(", 2026", "");

beforeEach(() => jest.clearAllMocks());

describe.each([true, false])("W-3924: a ready-made access, may change prices %s", (prices) => {
  afterEach(() => {
    fireEvent.keyDown(cell(), { key: "h", altKey: true });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(cell().querySelector("[aria-haspopup],[aria-keyshortcuts]")).toBeNull();
    expect(apiClient.get).not.toHaveBeenCalled(); // no history read, now or by Alt+H
  });

  it("the last price and its day; a tap puts it in, only with the price right", () => {
    show(prices, {});
    expect(noYear(cell().textContent)).toBe("Last $18.00 · Dec 12");
    expect(screen.queryAllByRole("button")).toHaveLength(prices ? 1 : 0);
    fireEvent.click(screen.getByText(/Last \$18\.00/));
    expect(use.mock.calls).toEqual(prices ? [["k1", 18]] : []);
    if (prices)
      expect(screen.getByRole("button")).toHaveAccessibleName(
        /^Use this price: Last \$18\.00, Dec 12/,
      );
  });

  it.each([
    ["a newer sale in another unit is left out", { summary: answer(EACH, CASE) }, "Last $18.00 · Dec 12"],
    ["only sold in another unit: nothing untrue", { summary: answer(EACH) }, ""],
    ["never sold", { summary: answer() }, "No past sales"],
    ["still loading", { summary: WAITS }, ""],
    ["the customer before this one", { summary: { ...answer(), isPlaceholderData: true } }, ""],
    ["failed", { summary: { ...WAITS, isError: true } }, "Couldn't load · Try again"],
    ["no customer", { customer: null }, ""],
    ["a line that waits for its unit", { locked: true }, ""],
    ["a start kept from before the limit", { started: { lastDay: "2026-12-12", tierPrice: 20, packWord: "case" } }, "Last $18.00 · Dec 12"],
  ] as const)("%s", (_, over, words) => {
    show(prices, over as object);
    expect(noYear(cell().textContent)).toBe(words);
  });
}); // prettier-ignore
