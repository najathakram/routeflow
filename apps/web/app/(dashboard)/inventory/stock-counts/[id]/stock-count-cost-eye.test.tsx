import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen } from "@/test-utils/render";
import { CostPage } from "@/test-utils/cost-page";
import { StockCountReviewModal } from "@/components/inventory/StockCountReviewModal";
import type { StockCountLocalRow } from "@/lib/api/stock-count";
import StockCountDetailPage from "./page";

/** W-3786: a count's money (variance at cost, unit cost) follows the eye, on its page and in the review window. */
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "sc1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));

let mockCost: { averageCost: number | null; unitCostOverride: number | null };
/** What the server adds when it withholds the costs, and lines before this one. */
let mockWithheld: { session: object; line: object; before: object[] } | null = null;
beforeEach(() => {
  mockWithheld = null;
});
jest.mock("@/lib/api/stock-count", () => ({
  ...jest.requireActual("@/lib/api/stock-count"),
  useStockCountSession: () => ({
    isLoading: false,
    data: {
      id: "sc1",
      name: "Acme count",
      status: "REVIEW",
      startedAt: "2026-09-05T15:00:00.000Z",
      startedById: "u1",
      ...mockWithheld?.session,
      lines: [
        ...(mockWithheld?.before ?? []),
        {
          id: "l1",
          productId: "p1",
          mode: "REPLACE",
          countedQty: 7,
          expectedQty: 10,
          unitCostOverride: mockCost.unitCostOverride,
          countedById: "u1",
          updatedAt: "2026-09-05T15:00:00.000Z",
          product: { id: "p1", name: "Acme Cola", unit: "each", averageCost: mockCost.averageCost },
          ...mockWithheld?.line,
        },
      ],
    },
  }),
}));

function Review({ onCost }: { onCost: (v: number | null) => void }) {
  const [cost, setCost] = React.useState(mockCost.unitCostOverride);
  const row: StockCountLocalRow = {
    productId: "p1",
    name: "Acme Cola",
    unit: "each",
    currentStock: 10,
    expectedQty: 10,
    countedQty: 7,
    mode: "REPLACE",
    averageCost: mockCost.averageCost,
    unitCostOverride: cost,
    countedById: "u1",
    updatedAt: "2026-09-05T15:00:00.000Z",
    lineId: "l1",
  };
  return (
    <StockCountReviewModal
      isOpen
      rows={[row]}
      notes=""
      onChangeNotes={jest.fn()}
      onClose={jest.fn()}
      onConfirm={jest.fn()}
      isSubmitting={false}
      unsavedCount={0}
      syncError={false}
      onRetrySync={jest.fn()}
      onChangeQty={jest.fn()}
      onChangeUnitCost={(_id, v) => (setCost(v), onCost(v))}
      onRemoveRow={jest.fn()}
      uncountedCount={4}
    />
  );
}

const draw = (
  screenName: string,
  page: { start?: "hidden" | "shown"; mayShow?: boolean },
  onCost: (v: number | null) => void = jest.fn(),
) =>
  renderWithProviders(
    <CostPage {...page}>
      {screenName === "page" ? <StockCountDetailPage /> : <Review onCost={onCost} />}
    </CostPage>,
  ).container;

// 3 short at 17.43 is 52.29; the typed cost is 19.8765
const COSTS = {
  known: [{ averageCost: 17.43, unitCostOverride: 19.8765 }, "$52.29", "19.8765"],
  none: [{ averageCost: null, unitCostOverride: null }, "$0.00", null],
  zero: [{ averageCost: 0, unitCostOverride: null }, "$0.00", null],
} as const;
const table = (["page", "review window"] as const).flatMap((s) =>
  (Object.keys(COSTS) as (keyof typeof COSTS)[]).map((c) => [s, c] as const),
);

describe.each(table)("stock count %s, cost %s", (where, cost) => {
  const figures = [COSTS[cost][1], COSTS[cost][2] ?? "$0.00"];
  beforeEach(() => {
    mockCost = COSTS[cost][0];
  });

  it("hidden: no figure, the count stays; the eye brings the figures", async () => {
    const html = draw(where, { start: "hidden" });
    for (const f of [...figures, "17.43"]) expect(html.innerHTML).not.toContain(f);
    expect(html.innerHTML).toContain("Acme Cola");
    expect(html.innerHTML).toContain("-3");
    await userEvent.click(screen.getByRole("button", { name: "Show cost" }));
    for (const f of figures) expect(html.innerHTML).toContain(f);
  });

  it("no right to see costs: no eye and no figure", () => {
    const html = draw(where, { mayShow: false });
    expect(screen.queryByRole("button", { name: /^(show|hide) cost/i })).toBeNull();
    for (const f of [...figures, "17.43"]) expect(html.innerHTML).not.toContain(f);
  });
});

it("withheld by the server: dashes, a stored cost reads hidden, the biggest quantity change first (W-3821)", () => {
  mockCost = { averageCost: null, unitCostOverride: null };
  const lime = {
    ...{ id: "l2", productId: "p2", mode: "REPLACE", countedQty: 11, expectedQty: 10 },
    ...{ unitCostOverride: null, unitCostSet: false, countedById: "u1", updatedAt: "" },
    product: { id: "p2", name: "Acme Lime", unit: "each", averageCost: null },
  };
  mockWithheld = { session: { costVisible: false }, line: { unitCostSet: true }, before: [lime] };
  // The page still thinks costs may show: the right was taken away a moment ago
  const html = draw("page", { start: "shown" });
  expect(html.textContent).not.toMatch(/\$0\.00|NaN/);
  const rows = screen.getAllByRole("row").slice(1);
  expect(rows[0]).toHaveTextContent("Acme Cola");
  expect(rows[1]).toHaveTextContent("Acme Lime");
  const unitCost = rows.map((r) => r.querySelectorAll("td")[6]!.textContent);
  expect(unitCost).toEqual(["—Cost hidden", "—"]);
});

it("a cost can be typed while costs are hidden, and stays open; the count can be committed", async () => {
  mockCost = { averageCost: 17.43, unitCostOverride: null };
  const onCost = jest.fn();
  draw("review window", { start: "hidden" }, onCost);
  const field = screen.getByPlaceholderText("0.0000");
  await userEvent.type(field, "1.50");
  expect(field).toBeInTheDocument();
  expect(field).toHaveValue("1.50");
  expect(onCost).toHaveBeenLastCalledWith(1.5);
  // Leaving the field keeps it open: 1.50 and the saved 1.5 are the same cost
  await userEvent.tab();
  await new Promise((r) => setTimeout(r));
  expect(screen.getByPlaceholderText("0.0000")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Commit 1 change" })).toBeEnabled();
  expect(screen.getByText("Adjust 1 product; 4 uncounted products unchanged.")).toBeInTheDocument();
});

it("shown: the summary names the amounts as before", () => {
  mockCost = { averageCost: 17.43, unitCostOverride: null };
  draw("review window", { start: "shown" });
  expect(
    screen.getByText(
      "Adjust 1 product (+$0.00 / −$52.29 at avg cost); 4 uncounted products unchanged.",
    ),
  ).toBeInTheDocument();
  expect(screen.getByPlaceholderText("17.4300")).toBeInTheDocument();
});
