import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import { CustomerRecordPaymentModal } from "./CustomerRecordPaymentModal";

/**
 * W-1474 R1 (panel decision 2026-12-01): the form records money already received; it never charges a card (card payments
 * through the business's own processor stay on Payment requests). One line under the heading says so.
 */
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn() }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", role: "OPERATOR" } }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn(async () => ({ data: { data: [], meta: {} } })),
    post: jest.fn(),
  },
}));

describe("CustomerRecordPaymentModal: money already received (W-1474 R1)", () => {
  it("says the money is already received and no card is charged", () => {
    renderWithProviders(
      <CustomerRecordPaymentModal
        customerId="cust-1"
        customerName="Acme Foods"
        onClose={jest.fn()}
      />,
    );
    expect(screen.getByText("Money already received. This does not charge a card.")).toBeTruthy();
  });
});
