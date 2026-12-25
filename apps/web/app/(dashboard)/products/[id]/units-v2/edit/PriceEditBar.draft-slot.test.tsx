import * as React from "react";
import { render, screen } from "@testing-library/react";
import { ToastProvider } from "@routeflow/ui/web";
import { DraftDock } from "@/components/DraftDock";
import { setViewportWidth } from "@/test-utils/viewport";
import { PriceEditBar } from "./PriceEditBar";
import { UNITS_V2_TESTIDS as T } from "../../units-v2-testids";

/**
 * W-2964: on a phone the floating parked-drafts button covered this bar's words and part of Discard. The bar holds the
 * button there. The floating dock already clears the bar from md up, and a price window is a dialog over the dock, so
 * neither mounts a slot (a mounted slot docks the button). Same mocked draft as the K12 P15 test.
 */
const mockDraft = {
  editingIn: "inline",
  editing: true,
  grid: { rows: [] },
  problems: [] as unknown[],
  count: 1,
  appliedLead: null,
  conflicts: [] as string[],
  bakedTitles: [] as string[],
  notice: null,
  saveError: null,
  canSave: true,
  saving: false,
  dirty: true,
  discard: jest.fn(),
  save: jest.fn(),
  reload: jest.fn(),
  tierName: () => "",
};
jest.mock("./usePriceDraft", () => ({ usePriceDraft: () => mockDraft }));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/products/p1",
}));
jest.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { role: "OPERATOR" } }) }));
jest.mock("@/lib/api/drafts", () => ({
  useDrafts: () => ({
    data: [
      {
        id: "d1",
        kind: "ORDER",
        title: null,
        customerName: "Acme Foods",
        payload: { lineItems: [{ productId: "p1" }] },
        updatedAt: new Date().toISOString(),
      },
    ],
  }),
  useDeleteDraft: () => ({ mutate: jest.fn(), isPending: false }),
}));

beforeEach(() => {
  setViewportWidth(390);
  mockDraft.editingIn = "inline";
});

describe("PriceEditBar: the parked-drafts button (W-2964)", () => {
  it.each([
    ["while editing", {}],
    ["while asking to discard", { asking: true }],
    ["while Change prices is open", { changePricesOpen: true }],
  ])("has a place in the bar on a phone %s", (_state, props) => {
    render(<PriceEditBar {...props} />);
    expect(screen.getByTestId(T.editbar)).toContainElement(screen.getByTestId("draft-dock-slot"));
  });

  it("mounts no slot on a wide screen", () => {
    setViewportWidth(1440);
    render(<PriceEditBar />);
    expect(screen.getByTestId(T.editbar)).toBeInTheDocument();
    expect(screen.queryByTestId("draft-dock-slot")).toBeNull();
  });

  it("mounts no slot in the price window", () => {
    mockDraft.editingIn = "window";
    render(<PriceEditBar placement="window" />);
    expect(screen.getByTestId(T.editbar)).toBeInTheDocument();
    expect(screen.queryByTestId("draft-dock-slot")).toBeNull();
  });

  // The button lands in the bar one render after the bar and makes it taller. The price box in focus is scrolled clear of
  // the bar on the next frame, before a ResizeObserver reports, so the taller height has to be known straight away.
  it("keeps the focused price clear of the bar at its full height, without waiting for a resize", () => {
    const real = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight")!;
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get(this: HTMLElement) {
        if (this.dataset.testid !== T.editbar) return 0;
        return this.querySelector("[data-testid=draft-dock-slot] button") ? 112 : 60;
      },
    });
    const main = document.body.appendChild(document.createElement("main"));
    main.id = "main-content";
    try {
      render(
        <ToastProvider>
          <PriceEditBar />
          <DraftDock />
        </ToastProvider>,
      );
      expect(screen.getByTestId(T.editbar)).toContainElement(
        screen.getByRole("button", { name: /Drafts \(1\)/ }),
      );
      expect(main.style.getPropertyValue("scroll-padding-bottom")).toBe("112px");
    } finally {
      Object.defineProperty(HTMLElement.prototype, "offsetHeight", real);
      main.remove();
    }
  });
});
