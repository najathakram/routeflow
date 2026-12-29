import * as React from "react";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import { StockCountTab } from "./StockCountTab";

/**
 * W-3468 and W-3448: "Amend" opens every line with what is in stock now, a count that fits can be finished, and a row
 * says what the first count found where stock has moved since.
 */
window.HTMLElement.prototype.scrollIntoView = jest.fn();

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/api/inventory", () => ({ useStockOverview: () => ({ data: undefined }) }));
const commit = jest.fn();
const upsert = jest.fn();
let mockDetail: any;
jest.mock("@/lib/api/stock-count", () => ({
  ...jest.requireActual("@/lib/api/stock-count"),
  useUpsertStockCountLine: () => ({ mutateAsync: (v: unknown) => upsert(v) }),
  useCommitStockCountSession: () => ({
    mutateAsync: (v: unknown) => commit(v),
    isPending: false,
  }),
  useStockCountSession: (id: string | null) => ({
    data: id ? mockDetail : undefined,
    refetch: jest.fn(),
  }),
  useStockCountSessions: () => ({ data: { data: [mockDetail] } }),
}));

/** An open count of one line, as the server sends it. */
const count = (qty: number, first?: { qty: number; mode?: string; expected?: number }) => ({
  id: "s-1",
  status: "OPEN",
  startedAt: "2026-12-29T12:00:00Z",
  startedById: "u-1",
  amendsSessionId: first ? "s-0" : null,
  amendsSession: first
    ? {
        committedAt: "2026-12-21T18:00:00Z",
        lines: [
          {
            productId: "p-1",
            mode: first.mode ?? "REPLACE",
            countedQty: String(first.qty),
            expectedQty: String(first.expected ?? 0),
          },
        ],
      }
    : null,
  lines: [
    {
      id: "l-1",
      productId: "p-1",
      mode: "REPLACE",
      countedQty: String(qty),
      expectedQty: String(qty),
      unitCostOverride: null,
      countedById: "u-1",
      updatedAt: "2026-12-29T12:00:00Z",
      product: {
        id: "p-1",
        name: "Cola",
        sku: "C-1",
        unit: "each",
        currentStock: qty,
        averageCost: "2",
      },
    },
  ],
});
const open = async (detail: unknown) => {
  mockDetail = detail;
  renderWithProviders(<StockCountTab />);
  fireEvent.click(screen.getByRole("button", { name: "Resume" }));
  await screen.findByText("Cola");
};
/** Opens the review and its folded "match" rows; its second table is the review's. */
const review = async () => {
  fireEvent.click(screen.getByRole("button", { name: /Review & Commit/ }));
  fireEvent.click(await screen.findByRole("button", { name: /1 line match/ }));
  return within(screen.getAllByRole("table")[1]!);
};
const finish = async () => {
  const button = await screen.findByRole("button", { name: "Finish count" });
  await waitFor(() => expect(button).toBeEnabled(), { timeout: 4000 });
  await act(async () => {
    fireEvent.click(button);
  });
  expect(commit).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "s-1" }));
};
const GUIDE =
  "Type what's on the shelf where a figure is wrong. Lines with no change leave stock as it is.";

beforeEach(() => {
  jest.clearAllMocks();
  commit.mockResolvedValue({ applied: 0, skipped: 1 });
  upsert.mockImplementation(async () => ({
    ...mockDetail.lines[0],
    updatedAt: "2026-12-29T13:00",
  }));
});

it("an amendment with 0 changes can be reviewed and finished", async () => {
  await open(count(80, { qty: 100 }));
  expect(screen.getByText(GUIDE)).toBeInTheDocument();
  await review();
  await finish();
});

it("a plain count that fits can be finished, without the amendment's sentence (W-3448)", async () => {
  await open(count(80));
  expect(screen.queryByText(GUIDE)).toBeNull();
  await review();
  await finish();
});

it("a cost alone can be saved", async () => {
  await open(count(80, { qty: 100 }));
  const table = await review();
  fireEvent.change(table.getByPlaceholderText("2.0000"), { target: { value: "3" } });
  await waitFor(() => expect(upsert).toHaveBeenCalled(), { timeout: 3000 });
  expect(upsert).toHaveBeenCalledWith(
    expect.objectContaining({ productId: "p-1", countedQty: 80, unitCostOverride: 3 }),
  );
  await finish();
});

it.each([
  ["20 fewer since", 80, { qty: 100 }, "Counted 100 on Dec 21, 2026. 20 fewer since."],
  [
    "3 more since",
    17,
    { qty: 4, mode: "ADD", expected: 10 },
    "Counted 14 on Dec 21, 2026. 3 more since.",
  ],
])(
  "the row and the review say %s, with a link to the movements",
  async (name, qty, first, text) => {
    await open(count(qty, first));
    await review();
    const links = screen.getAllByRole("link", { name });
    expect(links).toHaveLength(2);
    for (const link of links) {
      expect(link).toHaveAttribute("href", "/inventory/movements?product=p-1");
      expect(link).toHaveAttribute("target", "_blank");
      expect(link.parentElement).toHaveTextContent(text);
    }
  },
);

it("says nothing where stock hasn't moved", async () => {
  await open(count(100, { qty: 100 }));
  expect(screen.queryByText(/since/)).toBeNull();
});

it("tabbing through a line of -5 sends nothing", async () => {
  await open(count(-5, { qty: 100 }));
  const field = screen.getByDisplayValue("-5");
  fireEvent.focus(field);
  fireEvent.blur(field);
  expect(field).toHaveValue("-5");
  expect(screen.getByText("All changes saved")).toBeInTheDocument();
});

it("a cost on a line of -5 is saved: it goes out as plus 0", async () => {
  await open(count(-5, { qty: 100 }));
  const table = await review();
  fireEvent.change(table.getByPlaceholderText("2.0000"), { target: { value: "3" } });
  await waitFor(() => expect(upsert).toHaveBeenCalled(), { timeout: 3000 });
  expect(upsert).toHaveBeenCalledWith(
    expect.objectContaining({ increment: true, countedQty: 0, unitCostOverride: 3 }),
  );
});
