import * as React from "react";
import { render, screen, cleanup } from "@testing-library/react";
import { ToastProvider } from "@routeflow/ui/web";
import { DraftDock } from "./DraftDock";

/**
 * W-1861: at 390 px the floating dock (bottom-24) sat on top of the new-invoice page's bottom action
 * row (Preview / Add cost). The shell's <main> reserves a pb-24 band under the content, so on a phone
 * the dock must live inside that band (bottom-4) and never over the actions. md+ keeps bottom-24.
 * jsdom has no layout, so this pins the placement classes; the pixel proof is the Playwright lane.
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

describe("DraftDock: phone placement (W-1861)", () => {
  it("sits in the shell's bottom padding band on a phone and keeps bottom-24 from md up", () => {
    render(
      <ToastProvider>
        <DraftDock />
      </ToastProvider>,
    );
    const wrapper = screen.getByRole("button", { name: /1 parked draft/ }).parentElement!;
    const cls = wrapper.className.split(/\s+/);
    expect(cls).toContain("max-md:bottom-4");
    expect(cls).toContain("md:bottom-24");
    expect(cls).not.toContain("bottom-24");
    expect(cls).toContain("pointer-events-none");
  });
});
