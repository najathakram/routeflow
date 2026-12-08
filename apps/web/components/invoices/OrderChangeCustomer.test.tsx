import * as React from "react";
import { fireEvent, screen } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import { OrderChangeCustomer, movableDraftOf } from "./OrderChangeCustomer";

/** W-1854 (amendment 1): the order screen's "Change customer" entry shows for a movable New-sale draft, and not otherwise. */
const denied: string[] = [];
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@/lib/api/my-permissions", () => ({ useDeniedGroups: () => denied }));
jest.mock("@/lib/api/invoices", () => ({
  useInvoice: (id: string) => ({
    data: id
      ? {
          id,
          status: "DRAFT",
          updatedAt: "2026-12-08T10:00:00.000Z",
          orderId: "o1",
          customer: { id: "c-old", businessName: "Acme Old" },
        }
      : undefined,
  }),
  useChangeInvoiceCustomer: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/customers", () => ({ useCustomers: () => ({ data: { data: [] } }) }));

const order = (over: Record<string, unknown> = {}) => ({
  status: "DELIVERED",
  counterSale: false,
  invoices: [{ id: "inv-1", status: "DRAFT" }],
  ...over,
});

describe("OrderChangeCustomer (W-1854)", () => {
  beforeEach(() => (denied.length = 0));

  it("is shown for a delivered order with one draft invoice, and opens the same dialog", () => {
    renderWithProviders(<OrderChangeCustomer order={order()} />);
    fireEvent.click(screen.getByRole("button", { name: "Change customer" }));
    expect(screen.getByText("Now billed to Acme Old.")).toBeInTheDocument();
  });

  it.each([
    ["a sent invoice", order({ invoices: [{ id: "inv-1", status: "SENT" }] })],
    ["no invoice", order({ invoices: [] })],
    [
      "two live invoices",
      order({
        invoices: [
          { id: "a", status: "DRAFT" },
          { id: "b", status: "SENT" },
        ],
      }),
    ],
    ["an order not yet delivered", order({ status: "CONFIRMED" })],
    ["a counter sale", order({ counterSale: true })],
  ])("is hidden for %s", (_label, o) => {
    renderWithProviders(<OrderChangeCustomer order={o} />);
    expect(screen.queryByRole("button", { name: "Change customer" })).toBeNull();
  });

  it("a VOID sibling does not count; staff without FINANCE never see it", () => {
    expect(
      movableDraftOf(
        order({
          invoices: [
            { id: "a", status: "DRAFT" },
            { id: "v", status: "VOID" },
          ],
        }),
      ),
    ).toBe("a");
    denied.push("FINANCE");
    renderWithProviders(<OrderChangeCustomer order={order()} />);
    expect(screen.queryByRole("button", { name: "Change customer" })).toBeNull();
  });
});
