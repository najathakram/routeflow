import * as React from "react";
import userEvent from "@testing-library/user-event";
import type { AuditHistoryEntry } from "@routeflow/types";
import { CostPage } from "@/test-utils/cost-page";
import { renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import { AuditHistoryPanel, HistoryRow } from "./AuditHistoryPanel";

/** W-3902: a cost change says the old and the new cost, and may put the old one back on the product's own page. */
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { get: jest.fn(), patch: jest.fn() },
}));
const get = apiClient.get as jest.Mock;
const patch = apiClient.patch as jest.Mock;

/** `cost`: what the API says of the line; unless a test names it, no pack came since. */
const row = (
  before: object | null,
  after: object | null,
  cost: AuditHistoryEntry["cost"] = {
    perPiece: true,
    putBack: (Object.values(before ?? {})[0] as number | null) ?? null,
  },
): AuditHistoryEntry => ({
  cost,
  id: "e1",
  at: "2026-12-02T15:04:00.000Z",
  action: "product.cost-changed",
  label: "Cost changed",
  area: "COST",
  actor: { id: "u1", name: "Pat" },
  bySupport: false,
  via: "STAFF",
  before: before as never,
  after: after as never,
  reason: null,
  refs: [],
  source: "AUDIT",
  legacy: false,
});
const PRODUCT = { id: "p1", name: "Acme Cola", kind: "STANDARD", costingMethod: "AVCO" };
type Over = Partial<Record<keyof typeof PRODUCT, string | undefined>>;
const show = async (
  entry: AuditHistoryEntry,
  product: Over = {},
  start: "shown" | "hidden" = "shown",
) => {
  get.mockResolvedValue({ data: { entries: [entry], nextCursor: null } });
  renderWithProviders(
    <CostPage start={start}>
      <AuditHistoryPanel
        entityType="Product"
        entityId="p1"
        pageSize={5}
        product={{ ...PRODUCT, ...product } as never}
      />
    </CostPage>,
  );
  await screen.findByText("Cost changed");
};
const line = () => screen.queryByText(/^Cost: /)?.textContent;
const putBack = () => screen.queryByRole("button", { name: /^Put back/ });

beforeEach(() => {
  get.mockReset();
  patch.mockReset();
});

it.each([
  [{ averageCost: 6 }, { averageCost: 1 }, "Cost: $6.00 → $1.00 per piece"],
  [{ averageCost: 0.0125 }, { averageCost: 0 }, "Cost: $0.0125 → $0.00 per piece"],
  [{ averageCost: null }, { averageCost: 1 }, "Cost: none → $1.00 per piece"],
  [{ standardCost: 3 }, { standardCost: null }, "Cost: $3.00 → none"],
])("%j to %j reads %s", async (before, after, text) => {
  await show(row(before, after));
  expect(line()).toBe(text);
});

it("the eye closed: no figure and no Put back", async () => {
  await show(row({ averageCost: 6 }, { averageCost: 1 }), {}, "hidden");
  expect(line()).toBeUndefined();
  expect(putBack()).toBeNull();
  expect(document.body.innerHTML).not.toMatch(/6\.00|1\.00/);
});

it.each([
  ["averageCost", "AVCO", 6, true],
  ["averageCost", "FIFO", 0, true],
  ["averageCost", "LAST_COST", 6, true],
  ["averageCost", "STANDARD", 6, false],
  ["averageCost", undefined, 6, false],
  ["averageCost", "AVCO", null, false],
  ["standardCost", "STANDARD", 6, true],
  ["standardCost", "STANDARD", 0, true],
  ["standardCost", "AVCO", 6, false],
  ["standardCost", undefined, 6, false],
  ["standardCost", "STANDARD", null, false],
])("a %s row on a %s product, old cost %s: Put back %s", async (key, method, old, offered) => {
  await show(row({ [key]: old }, { [key]: 1 }), { costingMethod: method });
  expect(!!putBack()).toBe(offered);
});

it("a family has no cost of its own to put back", async () => {
  await show(row({ averageCost: 6 }, { averageCost: 1 }), { kind: "FAMILY" });
  expect(putBack()).toBeNull();
});

it("Activity shows the line, never Put back", () => {
  renderWithProviders(
    <CostPage start="shown">
      <HistoryRow entry={row({ averageCost: 6 }, { averageCost: 1 })} />
    </CostPage>,
  );
  expect(line()).toBe("Cost: $6.00 → $1.00 per piece");
  expect(putBack()).toBeNull();
});

describe("a pack came after the line", () => {
  it("the line loses the word, and the button offers today's per-piece cost", async () => {
    await show(row({ averageCost: 20 }, { averageCost: 24 }, { perPiece: false, putBack: 2 }));
    expect(line()).toBe("Cost: $20.00 → $24.00");
    expect(putBack()).toHaveAccessibleName("Put back $2.00 per piece");
    await userEvent.click(putBack()!);
    expect(
      screen.getByRole("dialog", { name: "Set the cost back to $2.00 per piece?" }),
    ).toBeInTheDocument();
  });

  it.each([
    ["the line the pack save wrote", { perPiece: false, putBack: null }],
    ["an API that doesn't say yet", undefined],
  ])("%s: no Put back and no word", async (_n, cost) => {
    const entry = { ...row({ standardCost: 3 }, { standardCost: 0.3 }), cost };
    await show(entry, { costingMethod: "STANDARD" });
    expect(line()).toBe("Cost: $3.00 → $0.30");
    expect(putBack()).toBeNull();
  });
});

describe("Put back", () => {
  const confirm = async () => {
    await show(row({ averageCost: 0.0125 }, { averageCost: 1 }));
    await userEvent.click(putBack()!);
    const box = screen.getByRole("dialog", { name: "Set the cost back to $0.0125 per piece?" });
    expect(box).toHaveTextContent("Open stock lots keep the cost they have now.");
    expect(patch).not.toHaveBeenCalled();
    return within(box).getByRole("button", { name: "Put back" });
  };

  it("names the line and no figure, says the cost that was saved, and reads the history again", async () => {
    // the product got a pack since this page was opened
    patch.mockResolvedValue({ data: { unitCost: "0.0013" } });
    const yes = await confirm();
    const reads = get.mock.calls.length;
    await userEvent.click(yes);
    expect(patch.mock.calls).toEqual([["/inventory/products/p1/cost-basis", { putBackOf: "e1" }]]);
    expect(await screen.findByText("Cost put back")).toBeInTheDocument();
    expect(screen.getByText("Acme Cola costs $0.0013 per piece.")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(get.mock.calls.length).toBeGreaterThan(reads));
  });

  it("a lost reply is never called saved or not saved", async () => {
    patch.mockRejectedValue(new Error("Network Error"));
    await userEvent.click(await confirm());
    expect(await screen.findByText("Cost not confirmed")).toBeInTheDocument();
    expect(screen.queryByText("Cost put back")).toBeNull();
  });

  it("Cancel saves nothing", async () => {
    await confirm();
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(patch).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
