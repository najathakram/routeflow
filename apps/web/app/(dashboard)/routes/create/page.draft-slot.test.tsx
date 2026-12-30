import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import { setViewportWidth } from "@/test-utils/viewport";
import CreateRoutePage from "./page";

/**
 * W-2964: on a phone the floating parked-drafts button sat on this page's Cancel, Create route and Set start point.
 * W-1765: it sits in the dashboard header on every page, so this page mounts no slot (a second one would take it away).
 */
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));
jest.mock("@/lib/api/customers", () => ({ useCustomers: () => ({ data: undefined }) }));
jest.mock("@/lib/api/drivers", () => ({ useDrivers: () => ({ data: undefined }) }));
jest.mock("@/lib/api/routes", () => ({
  useCreateRoute: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useCustomerRouteAssignments: () => ({ data: undefined }),
  useRouteSettings: () => ({ data: undefined, isError: false }),
}));
jest.mock("@/lib/api-client", () => ({ apiClient: { post: jest.fn() } }));
jest.mock("./CreateRouteLeftPanel", () => ({ CreateRouteLeftPanel: () => null }));
jest.mock("./CreateRouteMap", () => ({ CreateRouteMap: () => null }));

describe("CreateRoutePage: the parked-drafts button (W-2964)", () => {
  it.each([390, 1440])("mounts no slot at %i px", (width) => {
    setViewportWidth(width);
    renderWithProviders(<CreateRoutePage />);
    expect(screen.getByRole("heading", { name: "Create route" })).toBeInTheDocument();
    expect(screen.queryByTestId("draft-dock-slot")).toBeNull();
  });
});
