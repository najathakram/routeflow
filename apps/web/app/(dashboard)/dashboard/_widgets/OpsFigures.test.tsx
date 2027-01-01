import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import { CostPage } from "@/test-utils/cost-page";
import type { DashboardWidgetCtx } from "./ctx";
import { OpsFiguresSlot, opsFigureAccess } from "./OpsFigures";
import { tileState } from "./registry";

const mockFigure = jest.fn();
jest.mock("@/lib/api/ops-dashboard", () => ({
  useOpsFigure: (id: string, enabled: boolean) => mockFigure(id, enabled),
}));

const ok = (data: unknown) => ({ data, isLoading: false, isError: false });
const DATA: Record<string, unknown> = {
  "ops.open-pos": { open: 3, late: 2, drafts: 1 },
  "ops.stock-value": { totalValue: 48210.5, missingCostCount: 3, productCount: 9 },
  "ops.fill-rate": {
    ordersInFull: 46,
    ordersCounted: 50,
    ordersShort: 4,
    refused: 1,
    itemsPercent: 96,
  },
  "ops.due-today": { due: 12, done: 8, refused: 1, toGo: 3 },
};
const reads = (over: Record<string, unknown> = {}) =>
  mockFigure.mockImplementation((id: string, enabled: boolean) =>
    enabled ? ok({ ...DATA, ...over }[id]) : { data: undefined, isLoading: false, isError: false },
  );
const all = opsFigureAccess({ role: "TENANT_ADMIN", deniedGroups: [] });
const ctx = (over: Partial<DashboardWidgetCtx> = {}) =>
  ({ opsFigures: all, routesAccess: true, ...over }) as DashboardWidgetCtx;
const draw = (c: DashboardWidgetCtx, ready = true) =>
  renderWithProviders(<OpsFiguresSlot ctx={c} ready={ready} />);

beforeEach(() => {
  mockFigure.mockReset();
  reads();
});

describe("OpsFigures", () => {
  it("draws the four figures with the specified labels and lines", () => {
    draw(ctx());
    expect(screen.getByText("Open purchase orders")).toBeTruthy();
    expect(screen.getByText("Waiting on suppliers · 2 late · 1 draft not sent")).toBeTruthy();
    expect(screen.getByText("$48,210.50")).toBeTruthy();
    expect(screen.getByText("What your stock cost you · 3 products have no cost")).toBeTruthy();
    expect(screen.getByText("46 of 50")).toBeTruthy();
    expect(
      screen.getByText("96% of items · Delivered on a route, last 30 days · 1 refused"),
    ).toBeTruthy();
    expect(screen.getByText("8 done · 1 refused · 3 to go")).toBeTruthy();
  });

  it("stock value is not drawn, and not read, for an operator without PRICING", () => {
    const op = opsFigureAccess({ role: "OPERATOR", deniedGroups: ["PRICING"] });
    draw(ctx({ opsFigures: op }));
    expect(screen.queryByText("Stock value")).toBeNull();
    expect(mockFigure).toHaveBeenCalledWith("ops.stock-value", false);
    expect(screen.getByText("Due out today")).toBeTruthy();
  });

  const failStock = (error: unknown, data?: unknown) =>
    mockFigure.mockImplementation((id: string) =>
      id === "ops.stock-value" ? { data, isLoading: false, isError: !!error, error } : ok(DATA[id]),
    );

  it("a 403 on stock value hides the card, never $0.00", () => {
    failStock({ response: { status: 403 } });
    draw(ctx());
    expect(screen.queryByText("Stock value")).toBeNull();
    expect(screen.queryByText("$0.00")).toBeNull();
  });

  it("a 500 or a network drop on stock value keeps the card with a dash", () => {
    for (const error of [{ response: { status: 500 } }, new Error("Network Error")]) {
      failStock(error);
      const { unmount } = draw(ctx());
      expect(screen.getByText("Stock value")).toBeTruthy();
      expect(screen.getByText("Couldn't load")).toBeTruthy();
      expect(screen.queryByText("$0.00")).toBeNull();
      unmount();
    }
  });

  it("a stock value answer without totalValue shows a dash, never $0.00", () => {
    failStock(null, {});
    draw(ctx());
    expect(screen.getByText("Stock value")).toBeTruthy();
    expect(screen.getByText("Couldn't load")).toBeTruthy();
    expect(screen.queryByText("$0.00")).toBeNull();
  });

  it("says drafts in the plural", () => {
    reads({ "ops.open-pos": { open: 3, late: 0, drafts: 2 } });
    draw(ctx());
    expect(screen.getByText("Waiting on suppliers · 2 drafts not sent")).toBeTruthy();
  });

  it("fill rate is not drawn without routes", () => {
    draw(ctx({ routesAccess: false }));
    expect(screen.queryByText("Route orders in full")).toBeNull();
    expect(mockFigure).toHaveBeenCalledWith("ops.fill-rate", false);
  });

  it("zero states read as specified", () => {
    reads({
      "ops.open-pos": { open: 0, late: 0, drafts: 0 },
      "ops.stock-value": { totalValue: 0, missingCostCount: 0, productCount: 0 },
      "ops.fill-rate": {
        ordersInFull: 0,
        ordersCounted: 0,
        ordersShort: 0,
        refused: 0,
        itemsPercent: null,
      },
      "ops.due-today": { due: 0, done: 0, refused: 0, toGo: 0 },
    });
    draw(ctx());
    for (const t of [
      "Nothing on order",
      "No stock on hand yet",
      "No route deliveries in the last 30 days",
      "Nothing due out today",
    ])
      expect(screen.getByText(t)).toBeTruthy();
  });

  it("the refused part shows only above 0", () => {
    reads({ "ops.due-today": { due: 4, done: 3, refused: 0, toGo: 1 } });
    draw(ctx());
    expect(screen.getByText("3 done · 1 to go")).toBeTruthy();
  });

  it("a failed read shows a dash, never 0", () => {
    mockFigure.mockImplementation(() => ({ data: undefined, isLoading: false, isError: true }));
    draw(ctx());
    expect(screen.getAllByText("Couldn't load").length).toBeGreaterThan(0);
    expect(screen.queryByText("0")).toBeNull();
  });

  it("an operator whose groups are not known yet still holds the whole row", () => {
    const unknown = opsFigureAccess({ role: "OPERATOR", deniedGroups: undefined });
    draw(ctx({ opsFigures: unknown }), false);
    expect(screen.getByTestId("dashboard-ops")).toBeTruthy();
    expect(screen.getAllByTestId("ops-skeleton").length).toBe(4);
  });

  it("reads nothing until the groups are known", () => {
    draw(ctx(), false);
    for (const c of mockFigure.mock.calls) expect(c[1]).toBe(false);
    expect(screen.getAllByTestId("ops-skeleton").length).toBe(4);
  });

  it.each([
    ["known", 48210.5, "$48,210.50"],
    ["zero", 0, "$0.00"],
  ])(
    "the eye hides the stock value (%s) and nothing else (W-3786)",
    (_name, totalValue, figure) => {
      reads({ "ops.stock-value": { totalValue, missingCostCount: 3, productCount: 9 } });
      const drawAs = (start: "hidden" | "shown", mayShow = true) =>
        renderWithProviders(
          <CostPage start={start} mayShow={mayShow}>
            <OpsFiguresSlot ctx={ctx()} ready />
          </CostPage>,
        );
      const hidden = drawAs("hidden");
      expect(hidden.container.innerHTML).not.toContain(figure);
      expect(screen.getByText("Cost hidden")).toBeInTheDocument();
      expect(screen.getByText("46 of 50")).toBeInTheDocument();
      hidden.unmount();
      const noRight = drawAs("hidden", false);
      expect(noRight.container.innerHTML).not.toContain(figure);
      noRight.unmount();
      expect(drawAs("shown").container.innerHTML).toContain(figure);
    },
  );

  it("the widget waits on the groups, and hides when none of its four figures is allowed", () => {
    const op = { role: "OPERATOR", deniedGroups: [] } as const;
    expect(tileState("ops-figures", op, "loading")).toBe("loading");
    expect(tileState("ops-figures", op, "failed")).toBe("failed");
    expect(tileState("ops-figures", op, "known")).toBe("show");
    const none = { role: "OPERATOR", deniedGroups: ["ORDERS", "CATALOG", "PRICING"] } as const;
    expect(tileState("ops-figures", none, "known")).toBe("hide");
    const priced = { role: "OPERATOR", deniedGroups: ["ORDERS", "CATALOG"] } as const;
    expect(tileState("ops-figures", priced, "known")).toBe("show");
  });
});
