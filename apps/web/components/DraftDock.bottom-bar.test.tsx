import * as React from "react";
import { render, screen, cleanup } from "@testing-library/react";
import { ToastProvider } from "@routeflow/ui/web";
import { DraftDock } from "./DraftDock";
import { DraftDockSlot } from "./DraftDockSlot";

/**
 * W-1861, then W-1765: the button used to float above whatever bottom bar a page had. It sits in the header now, so
 * nothing of the dock is placed over the page at any width.
 */
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/invoices/new",
}));
jest.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { role: "OPERATOR" } }) }));
jest.mock("@/lib/api/drafts", () => ({
  useDrafts: () => ({
    data: [
      {
        id: "d1",
        kind: "INVOICE",
        title: null,
        customerName: "Acme",
        payload: { lineItems: [{ productId: "p1" }] },
        updatedAt: new Date().toISOString(),
      },
    ],
  }),
  useDeleteDraft: () => ({ mutate: jest.fn(), isPending: false }),
}));

afterEach(cleanup);

describe("DraftDock: nothing sits over a page's bottom bar (W-1861, W-1765)", () => {
  it("the button is in the slot's own flow: no fixed or absolute box, no bottom offset", () => {
    const { container } = render(
      <ToastProvider>
        <DraftDockSlot />
        <DraftDock />
      </ToastProvider>,
    );
    const button = screen.getByRole("button", { name: "Drafts (1)" });
    expect(screen.getByTestId("draft-dock-slot")).toContainElement(button);
    for (let el: HTMLElement | null = button; el && el !== container; el = el.parentElement)
      expect(el.className).not.toMatch(/(^|[\s:])(absolute|fixed|bottom-\S+)(\s|$)/);
  });
});
