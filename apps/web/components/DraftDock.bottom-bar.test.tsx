import * as React from "react";
import { render, screen, cleanup } from "@testing-library/react";
import { ToastProvider } from "@routeflow/ui/web";
import { DraftDock } from "./DraftDock";

/**
 * W-1861: the dock renders outside <main>, so below md it lifts itself by the height the mounted
 * bottom bar publishes (--rf-bottom-bar-h, see useBottomBarInset). jsdom has no layout, so this pins
 * that the wrapper reads the variable; the pixel proof is the Playwright lane.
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

describe("DraftDock: sits above the bottom bar below md (W-1861)", () => {
  it("lifts by --rf-bottom-bar-h below md and keeps bottom-24 from md up", () => {
    render(
      <ToastProvider>
        <DraftDock />
      </ToastProvider>,
    );
    const wrapper = screen.getByRole("button", { name: /1 parked draft/ }).parentElement!;
    const cls = wrapper.className.split(/\s+/);
    expect(cls).toContain("max-md:bottom-[calc(var(--rf-bottom-bar-h,0px)+1rem)]");
    expect(cls).toContain("md:bottom-24");
    expect(cls).not.toContain("bottom-24");
    expect(cls).toContain("pointer-events-none");
  });
});
