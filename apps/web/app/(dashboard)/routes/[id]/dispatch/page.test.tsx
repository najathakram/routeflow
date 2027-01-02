import * as React from "react";
import { render, screen } from "@testing-library/react";
import { ToastProvider } from "@routeflow/ui/web";
import DispatchPage from "./page";

const mockRun = jest.fn();
const mockAuth = jest.fn();

jest.mock("next/navigation", () => ({ useParams: () => ({ id: "run1" }) }));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/auth-context", () => ({ useAuth: () => mockAuth() }));
jest.mock("@/lib/api/drivers", () => ({ useDrivers: () => ({ data: [] }) }));
jest.mock("@/components/ArrivedStopSheet", () => ({ ArrivedStopSheet: () => null }));
jest.mock("./_components/RequiredStopCard", () => ({ RequiredStopCard: () => null }));
jest.mock("@/lib/api/routes", () => ({
  useRouteRun: () => ({ data: mockRun(), isLoading: false }),
  useRunPackingList: () => ({
    data: {
      packingList: [],
      stops: [
        { id: "s1", stopNumber: 1, orders: [], customerAddress: { lat: 1, lng: 1 } },
        { id: "s2", stopNumber: 2, orders: [], customerAddress: { lat: 2, lng: 2 } },
      ],
    },
    isLoading: false,
  }),
  useUpdateRouteRun: () => ({ mutate: jest.fn(), isPending: false }),
  useUpdateRouteRunStatus: () => ({ mutate: jest.fn(), isPending: false }),
  useOptimizeRoute: () => ({ mutate: jest.fn(), isPending: false }),
  useRoute: () => ({ data: undefined }),
}));

const run = (status: string) => ({
  id: "run1",
  routeId: "r1",
  status,
  scheduledDate: "2026-12-18T00:00:00.000Z",
  route: { name: "North loop" },
  driver: { id: "d1", contactName: "Sam" },
});

describe("W-2252: dispatch header actions are 44px tap targets on phones", () => {
  it("gives Gmaps, Optimize, Change driver and Cancel run max-md:min-h-11 for an operator", () => {
    mockRun.mockReturnValue(run("SCHEDULED"));
    mockAuth.mockReturnValue({ user: { role: "OPERATOR" } });
    render(
      <ToastProvider>
        <DispatchPage />
      </ToastProvider>,
    );
    const gmaps = screen.getByRole("link", { name: /Open in Google Maps/ });
    const optimize = screen.getByRole("button", { name: /Optimize/ });
    const driver = screen.getByRole("button", { name: /Change driver/ });
    const cancel = screen.getByRole("button", { name: /Cancel run/ });
    for (const el of [gmaps, optimize, driver, cancel]) {
      expect(el).toHaveClass("max-md:min-h-11");
    }
    expect(cancel).toHaveAttribute("type", "button");
  });

  it("keeps Gmaps at 44px when the operator buttons are hidden", () => {
    for (const [status, role] of [
      ["CANCELLED", "OPERATOR"],
      ["SCHEDULED", "DRIVER"],
    ]) {
      mockRun.mockReturnValue(run(status));
      mockAuth.mockReturnValue({ user: { role } });
      const { unmount } = render(
        <ToastProvider>
          <DispatchPage />
        </ToastProvider>,
      );
      expect(screen.getByRole("link", { name: /Open in Google Maps/ })).toHaveClass(
        "max-md:min-h-11",
      );
      expect(screen.queryByRole("button", { name: /Optimize/ })).toBeNull();
      expect(screen.queryByRole("button", { name: /Cancel run/ })).toBeNull();
      unmount();
    }
  });
});

describe("W-4039: the owner account gets the office's actions", () => {
  it.each([
    ["SCHEDULED", true],
    ["IN_PROGRESS", true],
    ["COMPLETED", false],
    ["CANCELLED", false],
  ])("%s: shown = %s", (status, shown) => {
    mockRun.mockReturnValue(run(status));
    mockAuth.mockReturnValue({ user: { role: "TENANT_ADMIN" } });
    render(
      <ToastProvider>
        <DispatchPage />
      </ToastProvider>,
    );
    for (const name of [/Optimize/, /Change driver/, /Cancel run/]) {
      expect(screen.queryAllByRole("button", { name })).toHaveLength(shown ? 1 : 0);
    }
  });
});
