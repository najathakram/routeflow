import * as React from "react";
import { renderWithProviders } from "@/test-utils/render";
import { DASHBOARD_WIDGETS, DashboardWidgetSlot } from "./registry";
import { useDashboardCtxData } from "./use-dashboard-queries";
import type { DashboardWidgetCtx } from "./ctx";

/** W-1497: a Retry key that drifts from the key its hook really uses would reset nothing, so each row is checked. */
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { get: () => Promise.resolve({ data: { data: [], meta: { total: 0 } } }) },
}));

function Harness() {
  useDashboardCtxData({
    drawn: new Set(DASHBOARD_WIDGETS.map((w) => w.id)),
    isOperator: true,
    isCustomer: false,
    readsBusinessData: true,
    routesAccess: true,
    arState: "show",
    overdueState: "show",
    lowStockState: "show",
    ordersState: "show",
  });
  const ctx = { routesAccess: true } as DashboardWidgetCtx;
  const principal = { role: "TENANT_ADMIN", deniedGroups: [] };
  return (
    <>
      {["urgent-orders", "route-runs", "driver-status", "recent-orders"].map((id) => (
        <DashboardWidgetSlot key={id} id={id} ctx={ctx} principal={principal} />
      ))}
    </>
  );
}

const KEYED = [
  "ar-aging",
  "overdue-invoices",
  "low-stock",
  "urgent-orders",
  "route-runs",
  "driver-status",
  "recent-orders",
];

it("every registry Retry key matches exactly one query a widget really registers", async () => {
  const { queryClient } = renderWithProviders(<Harness />);
  await new Promise((r) => setTimeout(r, 50));
  for (const id of KEYED) {
    const keys = DASHBOARD_WIDGETS.find((w) => w.id === id)?.queryKeys?.() ?? [];
    expect({ id, keys: keys.length }).toEqual({ id, keys: 1 });
    const hits = queryClient.getQueryCache().findAll({ queryKey: keys[0] }).length;
    expect({ id, hits }).toEqual({ id, hits: 1 });
  }
});
