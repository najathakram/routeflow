import * as React from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import type { NavLayout } from "@routeflow/types";
import { renderWithProviders } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import type { OperatorNavContext } from "../../_components/build-operator-nav";
import { OperatorNavContextProvider } from "../../_components/operator-nav-context";
import { SidebarEditor } from "./SidebarEditor";

jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn(), patch: jest.fn() },
}));
const get = apiClient.get as jest.Mock;
const patch = apiClient.patch as jest.Mock;

/** IF-7a 7a-2: the editor mounts "Undo last change", and an unsaved edit turns it off. */
const ctx: OperatorNavContext = {
  role: "TENANT_ADMIN",
  canActAsDriver: false,
  routesAccess: true,
  deliveryAccess: true,
  addonsLoading: false,
  hasSalesAgents: false,
  counterEnabled: false,
  regulatedLoading: false,
  regulatedSections: [],
  insightsAccess: false,
  plan: { flags: undefined, resolved: true, failed: false },
  modes: undefined,
};
const empty: NavLayout = { pinned: [], order: [], hidden: [] };
const earlier: NavLayout = { pinned: ["/invoices"], order: [], hidden: [] };

beforeEach(() => {
  get.mockReset();
  patch.mockReset();
  get.mockImplementation((url: string) =>
    Promise.resolve({
      data: url === "/settings/nav-layout/previous" ? { previous: earlier } : { navLayout: empty },
    }),
  );
  patch.mockImplementation((_u: string, body: NavLayout) => Promise.resolve({ data: body }));
});

it("Undo last change saves the earlier layout, and is off while a move is unsaved", async () => {
  renderWithProviders(
    <OperatorNavContextProvider value={ctx}>
      <SidebarEditor />
    </OperatorNavContextProvider>,
  );
  const undo = await screen.findByRole("button", { name: "Undo last change" });
  await waitFor(() => expect(undo).toBeEnabled());
  fireEvent.click(await screen.findByRole("button", { name: "Move Customers up" }));
  expect(undo).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
  await waitFor(() => expect(undo).toBeEnabled());
  fireEvent.click(undo);
  await waitFor(() => expect(patch).toHaveBeenCalledWith("/settings/nav-layout", earlier));
});
