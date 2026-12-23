import * as React from "react";
import { renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import { ProductTotalsCard } from "./ProductTotalsCard";

// W-2719: the screen places and the printed ones, saved on tick through PATCH /settings/invoice.

let mockSettings: Record<string, unknown> = {};
const mockPatch = jest.fn();

jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: () => Promise.resolve({ data: mockSettings }),
    patch: (url: string, body: Record<string, unknown>) => {
      mockPatch(url, body);
      mockSettings = { ...mockSettings, ...body };
      return Promise.resolve({ data: mockSettings });
    },
  },
}));

beforeEach(() => {
  mockSettings = { productTotalsPlaces: ["invoices", "orders", "counter", "receipt"] };
  mockPatch.mockClear();
});

const box = (name: string) => screen.getByRole("checkbox", { name });

describe("ProductTotalsCard (W-2719)", () => {
  it("shows screen and printed places, ticked from the saved list", async () => {
    mockSettings = { productTotalsPlaces: ["counter"] };
    renderWithProviders(<ProductTotalsCard />);
    expect(screen.getByText("Adds up every flavor of a product under the lines.")).toBeVisible();
    await waitFor(() => expect(box("Counter")).toBeEnabled());
    expect(box("Counter")).toBeChecked();
    expect(box("Invoices")).not.toBeChecked();
    expect(box("Orders")).not.toBeChecked();
    expect(screen.getAllByRole("checkbox")).toHaveLength(6);
  });

  it("the printed boxes sit under their own heading with the customer warning, and save", async () => {
    mockSettings = { productTotalsPlaces: ["counter"] };
    renderWithProviders(<ProductTotalsCard />);
    const printed = screen.getByRole("group", { name: "Printed" });
    expect(printed).toHaveAccessibleDescription(
      "Your customers see these. Older invoice PDFs show the list too when downloaded, printed or sent again.",
    );
    expect(
      within(printed)
        .getAllByRole("checkbox")
        .map((b) => b.closest("label")?.textContent),
    ).toEqual(["Invoice (PDF)", "Packing slip", "Counter receipt"]);
    await waitFor(() => expect(box("Packing slip")).toBeEnabled());
    await userEvent.click(box("Packing slip"));
    expect(mockPatch).toHaveBeenCalledWith("/settings/invoice", {
      productTotalsPlaces: ["counter", "packingSlip"],
    });
  });

  it("unticking one saves the rest, a paper place included", async () => {
    renderWithProviders(<ProductTotalsCard />);
    await waitFor(() => expect(box("Orders")).toBeEnabled());
    await userEvent.click(box("Orders"));
    expect(mockPatch).toHaveBeenCalledWith("/settings/invoice", {
      productTotalsPlaces: ["invoices", "counter", "receipt"],
    });
    await waitFor(() => expect(box("Orders")).not.toBeChecked());
  });

  it("everything unticked saves an empty list and stays unticked", async () => {
    mockSettings = { productTotalsPlaces: ["counter"] };
    renderWithProviders(<ProductTotalsCard />);
    await waitFor(() => expect(box("Counter")).toBeEnabled());
    await userEvent.click(box("Counter"));
    expect(mockPatch).toHaveBeenCalledWith("/settings/invoice", { productTotalsPlaces: [] });
    await waitFor(() => expect(box("Counter")).toBeEnabled());
    expect(box("Counter")).not.toBeChecked();
  });
});
