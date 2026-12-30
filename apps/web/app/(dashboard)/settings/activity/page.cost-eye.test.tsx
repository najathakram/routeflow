import * as React from "react";
import type { AuditHistoryEntry } from "@routeflow/types";
import { fireEvent, renderWithProviders, screen } from "@/test-utils/render";
import { CostPage } from "@/test-utils/cost-page";
import ActivityPage from "./page";

/** W-3689: Settings > Activity keeps what the business paid out of the page until the eye; sales amounts stay. */
const row = (id: string, area: AuditHistoryEntry["area"], from: string, to: string) =>
  ({
    id,
    at: "2026-12-02T15:04:00.000Z",
    action: "row.changed",
    label: `Row ${id}`,
    area,
    actor: { id: "u1", name: "Pat Admin" },
    bySupport: false,
    via: null,
    before: { total: from },
    after: { total: to },
    reason: null,
    refs: [],
    source: "AUDIT",
    legacy: false,
  }) as unknown as AuditHistoryEntry;
const ENTRIES = [
  row("bill", "SUPPLIER_BILLS", "17.43", "18.21"),
  row("cost", "COST", "27.43", "28.21"),
  row("noArea", null, "41.43", "42.21"),
  row("sale", "INVOICES", "31.05", "32.05"),
];
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: () => Promise.resolve({ data: { entries: ENTRIES, nextCursor: null } }) },
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/users", () => ({ useAllUsers: () => ({ data: [] }) }));

const open = async (mayShow = true) => {
  const { container } = renderWithProviders(
    <CostPage mayShow={mayShow}>
      <ActivityPage />
    </CostPage>,
  );
  await screen.findByText("Row sale");
  return container;
};

it("bill and cost amounts, and those of a row that names no area, are not in the page until the eye; the invoice amount is", async () => {
  const container = await open();
  expect(container.innerHTML).toContain("32.05");
  expect(container.innerHTML).not.toMatch(/17\.43|18\.21|27\.43|28\.21|41\.43|42\.21/);
  fireEvent.click(screen.getByRole("button", { name: "Show cost" }));
  expect(container.innerHTML).toContain("18.21");
  expect(container.innerHTML).toContain("28.21");
  expect(container.innerHTML).toContain("42.21");
});

it("without the right to see cost: no eye", async () => {
  const container = await open(false);
  expect(screen.queryByRole("button", { name: /cost/i })).toBeNull();
  expect(container.innerHTML).not.toMatch(/18\.21|28\.21/);
});
