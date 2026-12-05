import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen } from "@/test-utils/render";
import { LicenseGuardModal } from "./LicenseGuardModal";

/**
 * C-1 PR 1b (W5): the shared license modal speaks plainly. "License needed", no "§8" on screen, and when the
 * override covers no single order it says it covers the next 24 hours for this customer.
 */
jest.mock("@/lib/tenant-timezone", () => ({ useTenantToday: () => "2026-12-02" }));
const overrideMutate = jest.fn().mockResolvedValue({});
jest.mock("@/lib/api/authorizations", () => ({
  ...jest.requireActual("@/lib/api/authorizations"),
  useCreateAuthorization: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useCreateAuthorizationOverride: () => ({ mutateAsync: overrideMutate, isPending: false }),
}));

const blocked = [
  { trackedCategoryId: "cat-1", categoryName: "Tobacco", reason: "NO_AUTH" as const },
];

function open(props: Partial<React.ComponentProps<typeof LicenseGuardModal>> = {}) {
  return renderWithProviders(
    <LicenseGuardModal
      open
      customerId="cust-1"
      customerName="Acme Co"
      blocked={blocked}
      onResolved={jest.fn()}
      onClose={jest.fn()}
      {...props}
    />,
  );
}

describe("LicenseGuardModal wording (C-1 PR 1b)", () => {
  it("the title is License needed and no label shows §8", async () => {
    open({ onRemoveLines: jest.fn() });
    expect(screen.getByText("License needed")).toBeInTheDocument();
    expect(screen.getByText("Acme Co has no license on file for Tobacco.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Add the license/ })).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Sell and take responsibility/ }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Remove Tobacco items/ })).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("§8");
    await userEvent.click(screen.getByRole("button", { name: /Sell and take responsibility/ }));
    expect(document.body.textContent).not.toContain("§8");
  });

  it("with no order id, the responsibility step says it covers 24 hours for this customer", async () => {
    open();
    await userEvent.click(screen.getByRole("button", { name: /Sell and take responsibility/ }));
    expect(
      screen.getByText(/This covers every Tobacco sale to Acme Co for the next 24 hours\./),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Your name, the reason and the time are kept with the invoice\./),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirm and save" })).toBeInTheDocument();
  });

  it("with an order id, the 24-hour sentence is not shown", async () => {
    open({ orderId: "ord-1" });
    await userEvent.click(screen.getByRole("button", { name: /Sell and take responsibility/ }));
    expect(document.body.textContent).not.toContain("24 hours");
  });
});
