import * as React from "react";
import { render, screen, fireEvent, cleanup, within } from "@testing-library/react";
import { ToastProvider } from "@routeflow/ui/web";
import { DraftDock } from "./DraftDock";
import { DraftDockSlot } from "./DraftDockSlot";

/**
 * B668: on a narrow viewport (768 / 390) the closed dock floated two full draft chips over page content (it covered the
 * New-unit fields). Closed it is one button; one tap opens the chips with Resume / Discard (nothing is lost).
 */
const mockPush = jest.fn();
let mockPathname = "/orders";
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, replace: jest.fn() }),
  usePathname: () => mockPathname,
}));
jest.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { role: "OPERATOR" } }) }));
jest.mock("@/lib/api/drafts", () => ({
  useDrafts: () => ({
    data: ["d1", "d2"].map((id) => ({
      id,
      kind: "ORDER",
      title: null,
      customerName: `Cust ${id}`,
      payload: { lineItems: [{ productId: "p1" }] },
      updatedAt: new Date().toISOString(),
    })),
  }),
  useDeleteDraft: () => ({ mutate: jest.fn(), isPending: false }),
}));

const setNarrow = (narrow: boolean) => {
  window.matchMedia = ((query: string) => ({
    matches: narrow && query.includes("max-width"),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    onchange: null,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
};
const ui = () => (
  <ToastProvider>
    <DraftDockSlot />
    <DraftDock />
  </ToastProvider>
);
beforeEach(() => {
  mockPathname = "/orders";
  mockPush.mockClear();
});
afterEach(cleanup);
const pill = () => screen.getByRole("button", { name: "Drafts (2)" });
const resumes = () => screen.queryAllByRole("button", { name: "Resume" });

describe("DraftDock: narrow-viewport tray (B668)", () => {
  it("collapsed on a narrow screen shows only the pill, not the draft chips", () => {
    setNarrow(true);
    render(ui());
    expect(screen.getByRole("button", { name: "Drafts (2)" })).toBeInTheDocument();
    expect(screen.queryAllByRole("button", { name: "Resume" })).toHaveLength(0);
  });

  it("tapping the pill reveals every draft with Resume and Discard", () => {
    setNarrow(true);
    render(ui());
    fireEvent.click(screen.getByRole("button", { name: "Drafts (2)" }));
    expect(screen.getAllByRole("button", { name: "Resume" })).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: "Discard draft" })).toHaveLength(2);
  });

  // Superseded by UX guide improvement 2 (see DraftDock.collapsed-pill.test.tsx): the wide screen
  // now collapses to the same pill, so the cards no longer float over sticky Save bars.
  it("on a wide screen the collapsed dock is the pill too", () => {
    setNarrow(false);
    render(ui());
    expect(screen.queryAllByRole("button", { name: "Resume" })).toHaveLength(0);
    expect(pill()).toBeInTheDocument();
  });

  it("the button announces its state and opens a panel that holds the chips", () => {
    setNarrow(true);
    render(ui());
    expect(pill()).toHaveAttribute("aria-expanded", "false");
    expect(pill()).toHaveAttribute("aria-haspopup", "dialog");
    fireEvent.click(pill());
    expect(pill()).toHaveAttribute("aria-expanded", "true");
    const panel = screen.getByRole("dialog", { name: "Parked drafts" });
    expect(within(panel).getAllByRole("button", { name: "Resume" })).toHaveLength(2);
  });

  it("pill -> chips -> pill: a second tap collapses the tray again", () => {
    setNarrow(true);
    render(ui());
    expect(pill()).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(pill());
    expect(pill()).toHaveAttribute("aria-expanded", "true");
    expect(resumes()).toHaveLength(2);
    fireEvent.click(pill());
    expect(pill()).toHaveAttribute("aria-expanded", "false");
    expect(resumes()).toHaveLength(0);
  });

  it("Escape collapses the expanded tray and returns focus to the pill", () => {
    setNarrow(true);
    render(ui());
    fireEvent.click(pill());
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(pill()).toHaveAttribute("aria-expanded", "false");
    expect(resumes()).toHaveLength(0);
    expect(pill()).toHaveFocus();
  });

  it("tapping Resume collapses the tray", () => {
    setNarrow(true);
    render(ui());
    fireEvent.click(pill());
    fireEvent.click(resumes()[0]);
    expect(mockPush).toHaveBeenCalledTimes(1);
    expect(pill()).toHaveAttribute("aria-expanded", "false");
    expect(resumes()).toHaveLength(0);
  });

  it("a route change collapses the expanded tray", () => {
    setNarrow(true);
    const { rerender } = render(ui());
    fireEvent.click(pill());
    expect(resumes()).toHaveLength(2);
    mockPathname = "/customers";
    rerender(ui());
    expect(pill()).toHaveAttribute("aria-expanded", "false");
    expect(resumes()).toHaveLength(0);
  });

  it("takes its place in the header's row, above nothing (an open modal owns the screen)", () => {
    setNarrow(true);
    render(ui());
    expect(pill().parentElement).toBe(screen.getByTestId("draft-dock-slot"));
    expect(pill().className).not.toMatch(/(^|\s)(z-\S+|absolute|fixed)(\s|$)/);
  });
});
