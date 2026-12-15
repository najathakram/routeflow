import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen } from "@/test-utils/render";
import { SetCostModal } from "./SetCostModal";

const mutate = jest.fn();
jest.mock("@/lib/api/inventory", () => ({
  useSetCostBasis: () => ({ mutate, isPending: false }),
}));

const unboxed = {
  id: "p1",
  name: "Acme Widget",
  unit: "Each",
  currentStock: 40,
  unitsPerBox: null,
  averageCost: 37.5,
};

describe("W-2159 Set cost on an unboxed product", () => {
  beforeEach(() => mutate.mockClear());

  it("unboxed label says per piece", () => {
    renderWithProviders(<SetCostModal item={unboxed} onClose={() => {}} />);
    expect(screen.getByText("Cost per piece ($) *")).toBeInTheDocument();
  });

  it("box-cost entry saves box / count and never sets the pack", async () => {
    const user = userEvent.setup();
    renderWithProviders(<SetCostModal item={unboxed} onClose={() => {}} />);
    await user.click(screen.getByRole("button", { name: "I have a box cost" }));
    await user.type(screen.getByLabelText("Box cost ($) *"), "37.50");
    await user.type(screen.getByLabelText("Pieces in the box *"), "5");
    expect(
      screen.getByText("$7.50 per piece ($37.50 ÷ 5). Pack size stays as it is."),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Set cost" }));
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(mutate.mock.calls[0][0].unitCost).toBe(7.5);
    expect(JSON.stringify(mutate.mock.calls)).not.toContain("unitsPerBox");
  });

  it.each(["1", "0", "", "2.5", "1001"])("a count of %p is refused with no save", async (count) => {
    const user = userEvent.setup();
    renderWithProviders(<SetCostModal item={unboxed} onClose={() => {}} />);
    await user.click(screen.getByRole("button", { name: "I have a box cost" }));
    await user.type(screen.getByLabelText("Box cost ($) *"), "37.50");
    if (count) await user.type(screen.getByLabelText("Pieces in the box *"), count);
    await user.click(screen.getByRole("button", { name: "Set cost" }));
    expect(mutate).not.toHaveBeenCalled();
  });

  it("a refused count says why, and 1e2 is refused", async () => {
    const user = userEvent.setup();
    renderWithProviders(<SetCostModal item={unboxed} onClose={() => {}} />);
    await user.click(screen.getByRole("button", { name: "I have a box cost" }));
    await user.type(screen.getByLabelText("Box cost ($) *"), "37.50");
    await user.type(screen.getByLabelText("Pieces in the box *"), "1e2");
    await user.click(screen.getByRole("button", { name: "Set cost" }));
    expect(mutate).not.toHaveBeenCalled();
    expect(await screen.findByRole("alert")).toHaveTextContent("from 2 to 1000");
  });

  it("Back to cost per piece leaves box mode", async () => {
    const user = userEvent.setup();
    renderWithProviders(<SetCostModal item={unboxed} onClose={() => {}} />);
    await user.click(screen.getByRole("button", { name: "I have a box cost" }));
    await user.click(screen.getByRole("button", { name: "Back to cost per piece" }));
    expect(screen.getByText("Cost per piece ($) *")).toBeInTheDocument();
  });

  it("an untouched box field never saves the stored cost", async () => {
    const user = userEvent.setup();
    renderWithProviders(<SetCostModal item={unboxed} onClose={() => {}} />);
    await user.click(screen.getByRole("button", { name: "I have a box cost" }));
    await user.type(screen.getByLabelText("Pieces in the box *"), "5");
    await user.click(screen.getByRole("button", { name: "Set cost" }));
    expect(mutate).not.toHaveBeenCalled();
  });
});
