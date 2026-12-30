import * as React from "react";
import { render, screen, cleanup } from "@testing-library/react";
import { ToastProvider } from "@routeflow/ui/web";
import { DraftDock } from "./DraftDock";
import { DraftDockSlot } from "./DraftDockSlot";

/**
 * W-1870 r2 edit, then W-1765: the parked-drafts button renders into the mounted slot (the dashboard header's); with no
 * slot nothing is drawn, so it never floats over a page.
 */
let mockPathname = "/invoices/inv-1/edit";
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => mockPathname,
}));
jest.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { role: "OPERATOR" } }) }));
jest.mock("@/lib/api/drafts", () => ({
  useDrafts: () => ({
    data: [
      {
        id: "d1",
        kind: "ORDER",
        title: null,
        customerName: "Cust",
        payload: { lineItems: [{ productId: "p1" }] },
        updatedAt: new Date().toISOString(),
      },
    ],
  }),
  useDeleteDraft: () => ({ mutate: jest.fn(), isPending: false }),
}));
afterEach(cleanup);

describe("DraftDock slot", () => {
  it("renders the Drafts button into a mounted slot and no floating wrapper", () => {
    const { container } = render(
      <ToastProvider>
        <DraftDockSlot />
        <DraftDock />
      </ToastProvider>,
    );
    expect(screen.getByTestId("draft-dock-slot")).toContainElement(
      screen.getByRole("button", { name: /Drafts \(1\)/ }),
    );
    expect(container.querySelector("div.absolute")).toBeNull();
  });

  it("draws nothing over the page when no slot is mounted", () => {
    const { container } = render(
      <ToastProvider>
        <DraftDock />
      </ToastProvider>,
    );
    expect(container.querySelector("div.absolute")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });
});
