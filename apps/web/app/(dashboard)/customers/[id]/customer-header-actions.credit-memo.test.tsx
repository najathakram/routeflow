import * as React from "react";
import { render, screen } from "@testing-library/react";
import { ReadOnlyGateProvider } from "@/lib/read-only-gate";
import { CustomerHeaderActions } from "./customer-header-actions";

/** B1660 PR-3b (R-1525 L1): "New credit memo" writes, so a read-only workspace gets it disabled, not live. */
jest.mock("@/lib/api/my-permissions", () => ({ useDeniedGroups: () => [] }));
jest.mock("../../credit-notes/_components/CreditMemoForm", () => ({
  CreditMemoForm: () => null,
  useCreditMemoModes: () => ({ products: true, amount: true }),
}));
jest.mock("../../returns/_components/RecordReturnAction", () => ({
  RecordReturnAction: () => null,
}));

function renderRow(status: string) {
  render(
    <ReadOnlyGateProvider view={{ status } as never}>
      <CustomerHeaderActions
        customerId="cust-1"
        customerName="Acme"
        isRemoved={false}
        onEdit={jest.fn()}
        onRecordPayment={jest.fn()}
      />
    </ReadOnlyGateProvider>,
  );
}

describe("customer header: New credit memo", () => {
  it("is live on an active workspace", () => {
    renderRow("ACTIVE");
    const button = screen.getByRole("button", { name: "New credit memo" }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
  });

  it("is disabled on a read-only workspace", () => {
    renderRow("READ_ONLY");
    const button = screen.getByRole("button", { name: "New credit memo" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });
});
