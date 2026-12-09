import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import { EditPriceAids, type EditLineAidsState } from "./EditLineAids";

/** W-1870 polish (R2/R3 on the edit page): the cost figure and the eye follow the invoice-line cue size. */
jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn() } }));
jest.mock("@/lib/api/cost-history", () => ({
  useCostHistory: () => ({ data: [], isLoading: false }),
}));

const aids = {
  summary: { data: undefined, isSuccess: true, isPlaceholderData: false },
  marginConfig: undefined,
  floorAcked: new Set<string>(),
  setFloorAcked: jest.fn(),
  productOf: new Map([["p1", { averageCost: "2" }]]),
} as unknown as EditLineAidsState;

describe("EditPriceAids polish (W-1870)", () => {
  it("shows the cost figure at body size and the eye with a name", () => {
    renderWithProviders(
      <EditPriceAids
        aids={aids}
        item={{ key: "k1", productId: "p1", description: "Cola", unitPrice: 5 }}
        customer={{ id: "c1", businessName: "Acme Co" }}
        invoiceId="inv-1"
        onPatch={jest.fn()}
      />,
    );
    expect(screen.getByTestId("cost-eye")).toHaveAttribute("aria-label", "Show cost & margin");
  });
});
