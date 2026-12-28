import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen } from "@/test-utils/render";
import { CostPerBox, avgCostText } from "./CostPerBox";
import { SetCostModal } from "./SetCostModal";

const mutate = jest.fn();
jest.mock("@/lib/api/inventory", () => ({
  useSetCostBasis: () => ({
    mutateAsync: (sent: object) =>
      new Promise((onSuccess, onError) => mutate(sent, { onSuccess, onError })),
    isPending: false,
  }),
}));

jest.mock("@/lib/api/product-units", () => ({
  useUnitsEnabled: () => false,
  useProductUnits: () => ({ data: undefined }),
}));

describe("W-2135 cost per box", () => {
  it("5-per-box product shows the box cost first and the piece cost under it", () => {
    renderWithProviders(<CostPerBox averageCost={7.5} unitsPerBox={5} />);
    expect(screen.getByText("$37.50")).toBeInTheDocument();
    expect(screen.getByText("$7.50 / pc")).toBeInTheDocument();
  });

  it("single-piece product shows one figure", () => {
    renderWithProviders(<CostPerBox averageCost={7.5} unitsPerBox={1} />);
    expect(screen.getByText("$7.50")).toBeInTheDocument();
    expect(screen.queryByText(/\/ pc/)).toBeNull();
  });

  it("Set cost on a 5-per-box product: 41.25 per box is sent as 41.25 per box of 5 (W-3298: the server divides)", async () => {
    mutate.mockClear();
    const user = userEvent.setup();
    renderWithProviders(
      <SetCostModal
        item={{
          id: "p1",
          name: "Acme",
          unit: "pc",
          currentStock: 10,
          unitsPerBox: 5,
          averageCost: null,
        }}
        onClose={() => {}}
      />,
    );
    await user.type(screen.getByRole("spinbutton"), "41.25");
    expect(screen.getByTestId("cost-per-piece")).toHaveTextContent("Saves as $8.25 a piece");
    await user.click(screen.getByRole("button", { name: "Set cost" }));
    expect(mutate.mock.calls[0][0]).toMatchObject({
      unitCost: 41.25,
      per: "pack",
      expectedFactor: 5,
    });
  });

  it("Set cost on a 1-per-box product: 8 is sent as 8", async () => {
    mutate.mockClear();
    const user = userEvent.setup();
    renderWithProviders(
      <SetCostModal
        item={{
          id: "p1",
          name: "Acme",
          unit: "pc",
          currentStock: 10,
          unitsPerBox: 1,
          averageCost: null,
        }}
        onClose={() => {}}
      />,
    );
    await user.type(screen.getByRole("spinbutton"), "8");
    await user.click(screen.getByRole("button", { name: "Set cost" }));
    expect(mutate.mock.calls[0][0].unitCost).toBe(8);
  });

  it("reopening a boxed cost shows the box figure to the cent, and saving untouched sends the stored cost", async () => {
    mutate.mockClear();
    const user = userEvent.setup();
    // $10 a box of 12 is stored as 0.8333 per piece (9.9996 a box); the field must read 10.00.
    renderWithProviders(
      <SetCostModal
        item={{
          id: "p1",
          name: "Acme",
          unit: "pc",
          currentStock: 10,
          unitsPerBox: 12,
          averageCost: 0.8333,
        }}
        onClose={() => {}}
      />,
    );
    expect((screen.getByRole("spinbutton") as HTMLInputElement).value).toBe("10.00");
    expect(screen.getByText(/Current: \$10\.00 per box/)).toBeInTheDocument();
    expect(screen.getByTestId("cost-per-piece")).toHaveAttribute("aria-live", "polite");
    await user.click(screen.getByRole("button", { name: "Set cost" }));
    expect(mutate.mock.calls[0][0].unitCost).toBe(0.8333);
    expect(mutate.mock.calls[0][0]).not.toHaveProperty("per");
  });

  it("one-line text: boxed shows the box then the piece, short shows the piece, no cost shows a dash", () => {
    expect(avgCostText(7.5, 5)).toBe("$37.50 / box");
    expect(avgCostText(7.5, 5, true)).toBe("$7.50 / pc");
    expect(avgCostText(7.5, 1)).toBe("$7.50");
    expect(avgCostText(null, 5)).toBe("—");
  });
});
