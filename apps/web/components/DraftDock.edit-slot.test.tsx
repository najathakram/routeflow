import * as React from "react";
import { render, screen, cleanup } from "@testing-library/react";
import { ToastProvider } from "@routeflow/ui/web";
import { DraftDock } from "./DraftDock";
import { DraftDockSlot } from "./DraftDockSlot";

/**
 * W-1870 r2 edit: any page that mounts a <DraftDockSlot /> (the invoice edit page's Save bar) gets the parked-drafts
 * button inside it, off the till too; a page with no slot keeps the floating dock.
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

describe("DraftDock slot off the till", () => {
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

  it("stays the floating pill when no slot is mounted", () => {
    const { container } = render(
      <ToastProvider>
        <DraftDock />
      </ToastProvider>,
    );
    expect(container.querySelector("div.absolute")).not.toBeNull();
    expect(screen.getByRole("button", { name: /1 parked draft/ })).toBeInTheDocument();
  });
});
