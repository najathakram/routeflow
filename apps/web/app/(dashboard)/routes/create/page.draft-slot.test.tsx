import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import { setViewportWidth } from "@/test-utils/viewport";
import CreateRoutePage from "./page";

/**
 * W-2964: on a phone the floating parked-drafts button sat on this page's Cancel, Create route and Set start point. The
 * title row holds it there. Wider screens keep the floating dock, so they must mount no slot (a mounted slot docks it).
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
  it("has a place in the title row on a phone", () => {
    setViewportWidth(390);
    renderWithProviders(<CreateRoutePage />);
    const title = screen.getByRole("heading", { name: "Create route" });
    expect(title.parentElement).toContainElement(screen.getByTestId("draft-dock-slot"));
  });

  it("mounts no slot on a wide screen, so the floating dock stays", () => {
    setViewportWidth(1440);
    renderWithProviders(<CreateRoutePage />);
    expect(screen.getByRole("heading", { name: "Create route" })).toBeInTheDocument();
    expect(screen.queryByTestId("draft-dock-slot")).toBeNull();
  });
});
