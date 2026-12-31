import * as React from "react";
import { act, fireEvent, screen, within } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import { CostPage } from "@/test-utils/cost-page";
import { StockCountTab } from "./StockCountTab";

/** W-3821: only a cost typed here goes with a save, so a page that was given no cost never sends one back empty. */
window.HTMLElement.prototype.scrollIntoView = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/api/inventory", () => ({ useStockOverview: () => ({ data: undefined }) }));

const mockUpsert = jest.fn();
const mockLine = {
  id: "line-1",
  productId: "p-1",
  mode: "REPLACE",
  countedQty: "7",
  expectedQty: "10",
  unitCostOverride: null as string | null,
  unitCostSet: true as boolean | undefined,
  countedById: "u-1",
  updatedAt: "2026-12-30T00:00:00Z",
  product: { id: "p-1", name: "Acme Cola", unit: "each", currentStock: "10", averageCost: null },
};
const mockSession = {
  id: "s-1",
  status: "OPEN",
  startedAt: "2026-12-30T00:00:00Z",
  startedById: "u-1",
  lines: [mockLine],
};
jest.mock("@/lib/api/stock-count", () => ({
  ...jest.requireActual("@/lib/api/stock-count"),
  useUpsertStockCountLine: () => ({ mutateAsync: mockUpsert }),
  useStockCountSession: (id: string | null) => ({ data: id ? mockSession : undefined }),
  useStockCountSessions: () => ({ data: { data: [mockSession] } }),
}));

const pause = (ms: number) => act(async () => void (await jest.advanceTimersByTimeAsync(ms)));
const reviewWindow = () => screen.getByText("Review stock count").closest(".fixed") as HTMLElement;
const inputs = () =>
  within(reviewWindow()).getByText("Acme Cola").closest("tr")!.querySelectorAll("input");
const typeQuantity = (value: string) => fireEvent.change(inputs()[0]!, { target: { value } });
const typeCost = (value: string) => fireEvent.change(inputs()[1]!, { target: { value } });
const sent = () => mockUpsert.mock.calls.map(([{ sessionId: _s, productId: _p, ...dto }]) => dto);

beforeEach(async () => {
  jest.useFakeTimers();
  mockUpsert.mockReset().mockImplementation(async () => mockLine);
  renderWithProviders(
    <CostPage mayShow={false}>
      <StockCountTab />
    </CostPage>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Resume" }));
  await pause(0);
  fireEvent.click(screen.getByRole("button", { name: /Review & Commit/i }));
});
afterEach(() => jest.useRealTimers());

it("a withheld cost reads Cost set, with no made-up amount", () => {
  expect(inputs()[1]).toHaveAttribute("placeholder", "Cost set");
  expect(inputs()[1]).toHaveValue("");
  expect(reviewWindow().textContent).not.toMatch(/\$0\.00|NaN/);
});

it("a quantity or a mode goes without a cost", async () => {
  typeQuantity("8");
  await pause(1000);
  fireEvent.change(screen.getAllByDisplayValue("Replace count")[1]!, { target: { value: "ADD" } });
  await pause(1000);
  expect(sent()).toStrictEqual([
    { countedQty: 8, mode: "REPLACE" },
    { countedQty: 8, mode: "ADD" },
  ]);
});

it("a typed cost survives a later quantity in the same batch, and goes once", async () => {
  typeCost("5");
  typeQuantity("8");
  await pause(1000);
  typeQuantity("9");
  await pause(1000);
  expect(sent()).toStrictEqual([
    { countedQty: 8, mode: "REPLACE", unitCostOverride: 5 },
    { countedQty: 9, mode: "REPLACE" },
  ]);
});

it("a typed cost whose save fails goes with the next one, whatever was typed meanwhile", async () => {
  let fail: (e: Error) => void = () => {};
  mockUpsert.mockImplementationOnce(() => new Promise((_ok, no) => (fail = no)));
  typeCost("5");
  await pause(1000);
  typeQuantity("8");
  await act(async () => fail(new Error("offline")));
  await pause(5000);
  expect(sent()).toStrictEqual([
    { countedQty: 7, mode: "REPLACE", unitCostOverride: 5 },
    { countedQty: 8, mode: "REPLACE", unitCostOverride: 5 },
  ]);
});

it("an emptied cost says so", async () => {
  typeCost("5");
  await pause(1000);
  typeCost("");
  await pause(1000);
  expect(sent()[1]).toStrictEqual({
    countedQty: 7,
    mode: "REPLACE",
    unitCostOverride: null,
    clearUnitCost: true,
  });
});
