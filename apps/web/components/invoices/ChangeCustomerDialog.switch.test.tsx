import * as React from "react";
import { screen } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import { ChangeCustomerAction, ChangeCustomerCard } from "./ChangeCustomerDialog";
import { OrderChangeCustomer } from "./OrderChangeCustomer";

/**
 * W-1954 A4: with "Let staff move an invoice to another customer" off, every Change customer entry is hidden (the invoice
 * page's Change, the edit page's Customer card, the order page's button). SUPER_ADMIN keeps them: support's fix path.
 */
let changeOn = true;
jest.mock("@/lib/client-switches", () => ({
  useChangeCustomerOn: () => changeOn,
  useSaleActiveCustomersOnly: () => true,
}));
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@/lib/api/my-permissions", () => ({ useDeniedGroups: () => [] }));
let mockRole: string | undefined;
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useOptionalAuth: () => (mockRole ? { user: { role: mockRole } } : null),
}));
const draft = {
  id: "inv-1",
  status: "DRAFT",
  updatedAt: "2026-12-12T10:00:00.000Z",
  orderId: null,
  customer: { id: "c-old", businessName: "Acme Old" },
} as never;
jest.mock("@/lib/api/invoices", () => ({
  useInvoice: () => ({ data: draft }),
  useChangeInvoiceCustomer: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/customers", () => ({ useCustomers: () => ({ data: { data: [] } }) }));

const order = {
  status: "DELIVERED",
  counterSale: false,
  invoices: [{ id: "inv-1", status: "DRAFT" }],
};
const action = () => (
  <ChangeCustomerAction invoice={draft} readOnly={false} onRevert={jest.fn()} onVoid={jest.fn()} />
);

beforeEach(() => {
  changeOn = true;
  mockRole = "OPERATOR";
});

describe("Change customer entries follow the invoice_change_customer switch", () => {
  it("guard: switch on shows all three entries", () => {
    renderWithProviders(action());
    expect(screen.getByRole("button", { name: "Change" })).toBeInTheDocument();
    renderWithProviders(
      <ChangeCustomerCard invoice={draft} dirty={false} onNextStep={jest.fn()} />,
    );
    expect(screen.getAllByRole("button", { name: "Change" })).toHaveLength(2);
    renderWithProviders(<OrderChangeCustomer order={order} />);
    expect(screen.getByRole("button", { name: "Change customer" })).toBeInTheDocument();
  });

  it("mode off hides Change customer", () => {
    changeOn = false;
    renderWithProviders(action());
    renderWithProviders(
      <ChangeCustomerCard invoice={draft} dirty={false} onNextStep={jest.fn()} />,
    );
    renderWithProviders(<OrderChangeCustomer order={order} />);
    expect(screen.queryByRole("button", { name: "Change" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Change customer" })).toBeNull();
  });

  it("mode off: SUPER_ADMIN still sees it", () => {
    changeOn = false;
    mockRole = "SUPER_ADMIN";
    renderWithProviders(action());
    renderWithProviders(
      <ChangeCustomerCard invoice={draft} dirty={false} onNextStep={jest.fn()} />,
    );
    renderWithProviders(<OrderChangeCustomer order={order} />);
    expect(screen.getAllByRole("button", { name: "Change" })).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Change customer" })).toBeInTheDocument();
  });
});
