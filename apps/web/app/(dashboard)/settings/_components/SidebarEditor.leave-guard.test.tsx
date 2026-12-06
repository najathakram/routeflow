import * as React from "react";
import { fireEvent, screen } from "@testing-library/react";
import type { NavLayout } from "@routeflow/types";
import { renderWithProviders } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import type { OperatorNavContext } from "../../_components/build-operator-nav";
import { OperatorNavContextProvider } from "../../_components/operator-nav-context";
import { SidebarEditor } from "./SidebarEditor";

/**
 * W-1502 PR1: an unsaved menu arrangement (a moved, pinned or hidden row, a preset) asks "Discard your changes?" before
 * a link, Back or a tab close takes the admin away. The hook is mocked at the module boundary (its own behaviour is
 * pinned in record-leave-guard.test.tsx); what is pinned here is the wiring.
 */
const leaveArgs: Array<{ what: string; ready: boolean; value: unknown }> = [];
jest.mock("@/components/record-kit/record-leave-guard", () => ({
  useRecordLeaveGuard: (a: { what: string; ready: boolean; value: unknown }) => {
    leaveArgs.push(a);
    return {
      dirty: false,
      dialog: <div data-testid="leave-dialog" />,
      leaveWithoutAsking: jest.fn(),
    };
  },
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn(), patch: jest.fn() },
}));
const get = apiClient.get as jest.Mock;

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
const saved: NavLayout = { pinned: [], order: [], hidden: [] };
const last = () => leaveArgs[leaveArgs.length - 1];

beforeEach(() => {
  leaveArgs.length = 0;
  get.mockReset();
  get.mockResolvedValue({ data: { navLayout: saved } });
});

describe("SidebarEditor leave guard", () => {
  it("is clean on open and holds the draft once a row moves", async () => {
    renderWithProviders(
      <OperatorNavContextProvider value={ctx}>
        <SidebarEditor />
      </OperatorNavContextProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Move Customers up" }));
    expect(screen.getByTestId("leave-dialog")).toBeTruthy();
    expect(leaveArgs.every((a) => a.what === "sidebar" && a.ready)).toBe(true);
    expect(leaveArgs[0].value).toBeNull();
    expect(last().value).not.toBeNull();

    // Discard changes: the draft is dropped, the editor is clean again
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    expect(last().value).toBeNull();
  });
});
