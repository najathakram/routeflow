import * as React from "react";
import { render, screen } from "@testing-library/react";
import { setViewportWidth } from "@/test-utils/viewport";
import { PriceEditBar } from "./PriceEditBar";
import { UNITS_V2_TESTIDS as T } from "../../units-v2-testids";

/**
 * W-2964: on a phone the floating parked-drafts button covered this bar's words and part of Discard. W-1765: it sits in
 * the dashboard header on every page, so the bar mounts no slot (a second one would take it away). Same mocked draft as
 * the K12 P15 test.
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

beforeEach(() => {
  mockDraft.editingIn = "inline";
});

describe("PriceEditBar: no place of its own for the parked-drafts button (W-2964, W-1765)", () => {
  it.each([
    ["while editing on a phone", 390, {}],
    ["while asking to discard on a phone", 390, { asking: true }],
    ["while Change prices is open on a phone", 390, { changePricesOpen: true }],
    ["on a wide screen", 1440, {}],
  ])("mounts no slot %s", (_state, width, props) => {
    setViewportWidth(width);
    render(<PriceEditBar {...props} />);
    expect(screen.getByTestId(T.editbar)).toBeInTheDocument();
    expect(screen.queryByTestId("draft-dock-slot")).toBeNull();
  });

  it("mounts no slot in the price window", () => {
    setViewportWidth(390);
    mockDraft.editingIn = "window";
    render(<PriceEditBar placement="window" />);
    expect(screen.getByTestId(T.editbar)).toBeInTheDocument();
    expect(screen.queryByTestId("draft-dock-slot")).toBeNull();
  });
});
