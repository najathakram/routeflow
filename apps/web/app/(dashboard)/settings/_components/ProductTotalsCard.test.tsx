import * as React from "react";
import { act, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import { ProductTotalsCard } from "./ProductTotalsCard";

// W-2719: the screen places and the printed ones, saved on tick through PATCH /settings/invoice.

let mockSettings: Record<string, unknown> = {};
const mockPatch = jest.fn();
let mockReadFails = false;
let mockHold: Promise<void> | undefined;

jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: () =>
      mockReadFails ? Promise.reject(new Error("down")) : Promise.resolve({ data: mockSettings }),
    // the server's own rule: one place on or off, the rest of its list as it stands
    patch: async (url: string, body: { productTotalsOn?: string; productTotalsOff?: string }) => {
      mockPatch(url, body);
      await mockHold;
      const rest = (mockSettings.productTotalsPlaces as string[]).filter(
        (p) => p !== body.productTotalsOff,
      );
      mockSettings = {
        productTotalsPlaces: body.productTotalsOn ? [...rest, body.productTotalsOn] : rest,
      };
      return { data: mockSettings };
    },
  },
}));

beforeEach(() => {
  mockSettings = { productTotalsPlaces: ["invoices", "orders", "counter", "receipt"] };
  mockReadFails = false;
  mockHold = undefined;
  mockPatch.mockClear();
});

const box = (name: string) => screen.getByRole("checkbox", { name });

describe("ProductTotalsCard (W-2719)", () => {
  it("shows screen and printed places, ticked from the saved list", async () => {
    mockSettings = { productTotalsPlaces: ["counter"] };
    renderWithProviders(<ProductTotalsCard />);
    expect(
      await screen.findByText("Adds up every flavor of a product under the lines."),
    ).toBeVisible();
    expect(box("Counter")).toBeChecked();
    expect(box("Invoices")).not.toBeChecked();
    expect(box("Orders")).not.toBeChecked();
    expect(screen.getAllByRole("checkbox")).toHaveLength(6);
  });

  it("the printed boxes sit under their own heading with the customer warning, and save", async () => {
    mockSettings = { productTotalsPlaces: ["counter"] };
    renderWithProviders(<ProductTotalsCard />);
    const printed = await screen.findByRole("group", { name: "Printed" });
    expect(printed).toHaveAccessibleDescription(
      "Your customers see these. Older invoice PDFs show the list too when downloaded, printed or sent again.",
    );
    expect(
      within(printed)
        .getAllByRole("checkbox")
        .map((b) => b.closest("label")?.textContent),
    ).toEqual(["Invoice (PDF)", "Packing slip", "Counter receipt"]);
    await userEvent.click(box("Packing slip"));
    expect(mockPatch).toHaveBeenCalledWith("/settings/invoice", { productTotalsOn: "packingSlip" });
    await waitFor(() => expect(box("Packing slip")).toBeChecked());
  });

  it("a tick sends only its own place, so a change someone else saved meanwhile stays", async () => {
    renderWithProviders(<ProductTotalsCard />);
    await screen.findByRole("checkbox", { name: "Orders" });
    mockSettings = { productTotalsPlaces: ["invoices", "orders", "receipt"] }; // Counter, by someone else
    await userEvent.click(box("Orders"));
    expect(mockPatch).toHaveBeenCalledWith("/settings/invoice", { productTotalsOff: "orders" });
    await waitFor(() => expect(box("Counter")).not.toBeChecked());
    expect(box("Orders")).not.toBeChecked();
    expect(mockSettings).toEqual({ productTotalsPlaces: ["invoices", "receipt"] });
    await userEvent.click(box("Orders"));
    expect(mockPatch).toHaveBeenLastCalledWith("/settings/invoice", { productTotalsOn: "orders" });
    await waitFor(() => expect(box("Orders")).toBeChecked());
  });

  it("the box keeps the focus while it saves, shows the new tick, and takes no second one", async () => {
    let answer!: () => void;
    mockHold = new Promise((yes) => (answer = yes));
    renderWithProviders(<ProductTotalsCard />);
    await screen.findByRole("checkbox", { name: "Orders" });
    await userEvent.click(box("Orders"));
    await waitFor(() => expect(box("Orders")).toHaveAttribute("aria-disabled", "true"));
    expect(box("Orders")).toBeEnabled(); // a disabled box drops the focus in the browser
    expect(box("Orders")).toHaveFocus();
    expect(box("Orders")).not.toBeChecked();
    await userEvent.keyboard(" ");
    expect(mockPatch).toHaveBeenCalledTimes(1);
    await act(async () => answer());
    await waitFor(() => expect(box("Orders")).toHaveAttribute("aria-disabled", "false"));
    expect(box("Orders")).toHaveFocus();
    expect(box("Orders")).not.toBeChecked();
  });

  it("a setting that can't be read says so, draws no boxes, and Retry reads it again", async () => {
    mockReadFails = true;
    const { container } = renderWithProviders(<ProductTotalsCard />);
    expect(await screen.findByText("Couldn't load the Total by product setting.")).toBeVisible();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(container.querySelector("#product-totals")).not.toBeNull(); // the settings search opens it here
    mockReadFails = false;
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("checkbox", { name: "Orders" })).toBeChecked();
  });

  it("a read that fails after a save keeps the boxes, with the saved tick", async () => {
    renderWithProviders(<ProductTotalsCard />);
    await screen.findByRole("checkbox", { name: "Orders" });
    mockReadFails = true;
    await userEvent.click(box("Orders"));
    await waitFor(() => expect(box("Orders")).toHaveAttribute("aria-disabled", "false"));
    expect(box("Orders")).not.toBeChecked();
    expect(box("Counter")).toBeChecked();
    expect(screen.queryByText("Couldn't load the Total by product setting.")).toBeNull();
    expect(box("Orders")).toHaveFocus();
  });

  it("everything unticked saves an empty list and stays unticked", async () => {
    mockSettings = { productTotalsPlaces: ["counter"] };
    renderWithProviders(<ProductTotalsCard />);
    await userEvent.click(await screen.findByRole("checkbox", { name: "Counter" }));
    await waitFor(() => expect(mockSettings).toEqual({ productTotalsPlaces: [] }));
    await waitFor(() => expect(box("Counter")).toHaveAttribute("aria-disabled", "false"));
    expect(box("Counter")).not.toBeChecked();
  });
});
