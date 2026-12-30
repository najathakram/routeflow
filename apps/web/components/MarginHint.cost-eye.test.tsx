import * as React from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CostPage } from "@/test-utils/cost-page";
import { CostEye } from "@/components/cost/CostDisplay";
import { MarginHint } from "@/components/MarginHint";

// The newest bill (47.3100) costs more than the product's cost (31.27): both are costs, both hide.
jest.mock("@/lib/api/cost-history", () => ({
  useCostHistory: () => ({
    data: [{ date: "2026-12-20T00:00:00.000Z", type: "PURCHASE", unitCost: 47.31 }],
    isLoading: false,
  }),
}));

/** W-3689 part 2: the cost and margin under a line's price follow the page's one eye; no line has an eye of its own. */
const line = (unitCost: number | null, unitPrice = 60) => (
  <>
    <CostEye />
    <MarginHint
      unitPrice={unitPrice}
      unitCost={unitCost}
      floor={0.15}
      productId="p1"
      onSetToFloor={() => {}}
    />
    <MarginHint
      unitPrice={unitPrice}
      unitCost={unitCost}
      floor={0.15}
      productId="p2"
      onSetToFloor={() => {}}
    />
  </>
);

it("hidden: no cost and no margin in the page; one press shows every line", async () => {
  const { container } = render(<CostPage>{line(31.27)}</CostPage>);
  expect(container.innerHTML).not.toMatch(/31\.27|cost \$|47\.9%/);
  await userEvent.click(screen.getByRole("button", { name: "Show cost" }));
  expect(screen.getAllByText("cost $31.27 · 47.9%")).toHaveLength(2);
  expect(screen.getAllByRole("button", { name: "Hide cost" })).toHaveLength(1);
});

it("a newer bill's cost shows in the history only while costs show, and goes with them", async () => {
  const { rerender } = render(<CostPage start="shown">{line(31.27)}</CostPage>);
  await userEvent.click(screen.getAllByText("cost $31.27 · 47.9%")[0]!);
  expect(screen.getByRole("dialog", { name: "Cost history" })).toHaveTextContent("$47.3100");
  // by keyboard: a click beside the window would close it anyway
  screen.getByRole("button", { name: "Hide cost" }).focus();
  await userEvent.keyboard("{Enter}");
  expect(document.body.innerHTML).not.toMatch(/47\.31|31\.27/);
  await userEvent.keyboard("{Enter}");
  rerender(<CostPage start="shown">{line(31.27, 61)}</CostPage>); // any next change of the line
  expect(screen.queryByRole("dialog")).toBeNull(); // closed stays closed
});

it("no right to see cost: no eye and no figure", () => {
  render(<CostPage mayShow={false}>{line(31.27)}</CostPage>);
  expect(screen.queryByRole("button")).toBeNull();
  expect(document.body.innerHTML).not.toMatch(/31\.27|cost \$/);
});

it("a line with no cost says nothing, shown or hidden", () => {
  render(<CostPage start="shown">{line(null)}</CostPage>);
  expect(document.body.textContent).toBe("Hide cost");
});

it("below the floor the warning stays while hidden, without the cost", () => {
  render(<CostPage>{line(31.27, 20)}</CostPage>);
  expect(screen.getAllByRole("button", { name: "Set to floor $36.79" })).toHaveLength(2);
  expect(document.body.innerHTML).not.toContain("31.27");
});

it("a 0% floor price is the cost itself: hidden, the cue has no figure; shown, it has", async () => {
  render(
    <CostPage>
      <CostEye />
      <MarginHint unitPrice={20} unitCost={31.27} floor={0} onSetToFloor={() => {}} />
      <MarginHint unitPrice={31.27} unitCost={31.27} floor={0} onSetToFloor={() => {}} />
    </CostPage>,
  );
  expect(screen.getByRole("button", { name: "Set to floor" })).toBeInTheDocument();
  expect(document.body.innerHTML).not.toContain("31.27");
  await userEvent.click(screen.getByRole("button", { name: "Show cost" }));
  expect(screen.getByRole("button", { name: "Set to floor $31.27" })).toBeInTheDocument();
});
