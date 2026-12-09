import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen } from "@/test-utils/render";
import type { PriceSummaryResponse } from "@/lib/api/price-history";
import { InvoiceLineAids } from "./InvoiceLineAids";

/** W-1870 PR-9 (owner Q1 "One chip, 2 taps"): the price aids of a line are one chip, in two type steps, 44px on a phone. */

jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn().mockResolvedValue({ data: {} }) },
}));

const CUSTOMER = { id: "cust-1", businessName: "Acme Co" };
const LINE = { key: "k1", productId: "prod-1", description: "Cola", unitsPerBox: 12 };
const row = (date: string, unitPrice: number) => ({
  date,
  unitPrice,
  unitLabel: "Case",
  unitsPerBox: 12,
  salePack: 12,
});
const SUMMARY = {
  "prod-1": {
    last3: [
      row("2026-09-26T12:00:00.000Z", 18.75),
      row("2026-09-10T12:00:00.000Z", 18.5),
      row("2026-08-30T12:00:00.000Z", 18.25),
    ],
    low: 18.25,
    high: 18.75,
  },
} as unknown as PriceSummaryResponse;
const ready = (data: PriceSummaryResponse) => ({ data, isSuccess: true, isPlaceholderData: false });
const base = { customer: CUSTOMER, item: LINE, locked: false, onUsePrice: jest.fn() };

describe("PR-9 one chip", () => {
  it("with history there is one aid button in the price slot, named with its text, and no 'Recent prices' group", () => {
    const { container } = renderWithProviders(
      <InvoiceLineAids {...base} summary={ready(SUMMARY)} />,
    );
    const buttons = screen.getAllByRole("button");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toHaveAccessibleName(/Last \$18\.75/);
    expect(buttons[0].textContent).toMatch(/Last \$18\.75 · Sep 26/);
    expect(container.querySelector('[aria-label="Recent prices"]')).toBeNull();
    expect(screen.queryByRole("button", { name: /Use last price/ })).not.toBeInTheDocument();
  });

  it("the chip is the existing popover trigger (chip, then Use: 2 taps)", () => {
    renderWithProviders(<InvoiceLineAids {...base} summary={ready(SUMMARY)} />);
    const chip = screen.getByRole("button");
    expect(chip).toHaveAttribute("aria-haspopup", "dialog");
    expect(chip).toHaveAttribute("aria-keyshortcuts", "Alt+H");
  });

  it("loading, failed and none are the chip's own states, never an extra line", async () => {
    const user = userEvent.setup();
    const refetch = jest.fn();
    const a = renderWithProviders(
      <InvoiceLineAids
        {...base}
        summary={{ data: undefined, isSuccess: false, isPlaceholderData: false }}
      />,
    );
    expect(screen.getByRole("button", { name: /Checking prices/ })).toBeDisabled();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    a.unmount();
    const b = renderWithProviders(
      <InvoiceLineAids
        {...base}
        summary={{
          data: undefined,
          isSuccess: false,
          isPlaceholderData: false,
          isError: true,
          refetch,
        }}
      />,
    );
    await user.click(screen.getByRole("button", { name: /Couldn't load · Try again/ }));
    expect(refetch).toHaveBeenCalledTimes(1);
    b.unmount();
    renderWithProviders(<InvoiceLineAids {...base} summary={ready({})} />);
    expect(screen.getByText("No past sales")).toBeVisible();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("started: the chip reads 'Last price · Sep 26', 'Back to $20.00' stays, no struck tier", async () => {
    const user = userEvent.setup();
    const onBack = jest.fn();
    renderWithProviders(
      <InvoiceLineAids
        {...base}
        summary={ready(SUMMARY)}
        started={{ lastDay: "2026-09-26", tierPrice: 20, packWord: "case" }}
        onBackToTier={onBack}
      />,
    );
    expect(
      screen.getByRole("button", { name: /Last price, Sep 26|Last price · Sep 26/ }),
    ).toBeVisible();
    expect(document.querySelector("s")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Back to $20.00" }));
    expect(onBack).toHaveBeenCalledWith("k1", 20);
  });
});

describe("PR-9 two type steps and 44px targets", () => {
  it("no aid text is 9px or 10px; chip, Back to and Try again are text-sm with a 44px min width on a phone", () => {
    const { container, unmount } = renderWithProviders(
      <InvoiceLineAids
        {...base}
        summary={ready(SUMMARY)}
        started={{ lastDay: "2026-09-26", tierPrice: 20, packWord: "case" }}
        onBackToTier={jest.fn()}
      />,
    );
    expect(container.innerHTML).not.toMatch(/text-\[(9|10)px\]/);
    for (const b of screen.getAllByRole("button")) {
      expect(b.className).toContain("text-sm");
      expect(b.className).toContain("max-md:min-w-11");
    }
    unmount();
    const failed = renderWithProviders(
      <InvoiceLineAids
        {...base}
        summary={{
          data: undefined,
          isSuccess: false,
          isPlaceholderData: false,
          isError: true,
          refetch: jest.fn(),
        }}
      />,
    );
    expect(failed.container.innerHTML).not.toMatch(/text-\[(9|10)px\]/);
    const retry = screen.getByRole("button", { name: /Try again/ });
    expect(retry.className).toContain("text-sm");
    expect(retry.className).toContain("max-md:min-w-11");
  });
});

describe("PR-9 (seat B) quiet states keep their height and tone", () => {
  it("'No past sales' reserves the 44px row below lg, so the row does not shrink when history settles", () => {
    renderWithProviders(
      <InvoiceLineAids
        customer={{ id: "c1", businessName: "Acme Co" }}
        item={{ key: "k1", productId: "prod-1", description: "Cola", unitsPerBox: 12 }}
        locked={false}
        summary={{ data: {}, isSuccess: true, isPlaceholderData: false }}
        onUsePrice={jest.fn()}
      />,
    );
    expect(screen.getByText("No past sales").className).toContain("min-h-11");
    expect(screen.getByText("No past sales").className).toContain("lg:min-h-0");
  });

  it("'Checking prices…' is as readable as the notes (navy/60), not dimmed", () => {
    renderWithProviders(
      <InvoiceLineAids
        customer={{ id: "c1", businessName: "Acme Co" }}
        item={{ key: "k1", productId: "prod-1", description: "Cola", unitsPerBox: 12 }}
        locked={false}
        summary={{ data: undefined, isSuccess: false, isPlaceholderData: false }}
        onUsePrice={jest.fn()}
      />,
    );
    const cls = screen.getByRole("button", { name: /Checking prices/ }).className;
    expect(cls).toContain("text-navy/60");
    expect(cls).not.toContain("opacity-40");
  });
});
