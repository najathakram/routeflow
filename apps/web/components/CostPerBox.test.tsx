import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen } from "@/test-utils/render";
import { CostPerBox } from "./CostPerBox";
import { SetCostModal } from "./SetCostModal";

const mutate = jest.fn();
jest.mock("@/lib/api/inventory", () => ({
  useSetCostBasis: () => ({ mutate, isPending: false }),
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

  it("Set cost on a 5-per-box product: 41.25 per box is sent as 8.25 per piece", async () => {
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
    expect(screen.getByTestId("cost-per-piece")).toHaveTextContent("$8.25 per piece");
    await user.click(screen.getByRole("button", { name: "Set cost" }));
    expect(mutate.mock.calls[0][0].unitCost).toBe(8.25);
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
});
