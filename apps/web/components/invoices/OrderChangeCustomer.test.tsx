import * as React from "react";
import { fireEvent, screen } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import { OrderChangeCustomer, movableDraftOf } from "./OrderChangeCustomer";

/** W-1854 (amendment 1): the order screen's "Change customer" entry shows for a movable New-sale draft, and not otherwise. */
const denied: string[] = [];
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@/lib/api/my-permissions", () => ({ useDeniedGroups: () => denied }));
let mockRole: string | undefined;
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useOptionalAuth: () => (mockRole ? { user: { role: mockRole } } : null),
}));
const mockMutate = jest.fn();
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
  useChangeInvoiceCustomer: () => ({
    mutate: mockMutate,
    mutateAsync: jest.fn(),
    isPending: false,
  }),
}));
jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useOrder: () => ({ isFetching: false }),
}));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: { data: [{ id: "c-new", businessName: "Acme New" }] } }),
}));

const order = (over: Record<string, unknown> = {}) => ({
  status: "DELIVERED",
  counterSale: false,
  invoices: [{ id: "inv-1", status: "DRAFT" }],
  ...over,
});

describe("OrderChangeCustomer (W-1854)", () => {
  beforeEach(() => {
    denied.length = 0;
    mockRole = undefined;
  });

  it("is shown for a delivered order with one draft invoice, and opens the same dialog", () => {
    renderWithProviders(<OrderChangeCustomer order={order()} />);
    fireEvent.click(screen.getByRole("button", { name: "Change customer" }));
    expect(screen.getByText("Now billed to Acme Old.")).toBeInTheDocument();
  });

  it.each(["DRAFT", "PENDING", "CONFIRMED", "OUT_FOR_DELIVERY"])(
    "W-3620: is shown for a %s order that is not on a run",
    (status) => {
      renderWithProviders(<OrderChangeCustomer order={order({ status })} />);
      expect(screen.getByRole("button", { name: "Change customer" })).toBeInTheDocument();
    },
  );

  it.each([
    ["a sent invoice", order({ invoices: [{ id: "inv-1", status: "SENT" }] })],
    ["no invoice", order({ invoices: [] })],
    ["a counter sale", order({ counterSale: true })],
  ])("is hidden for %s", (_label, o) => {
    renderWithProviders(<OrderChangeCustomer order={o} />);
    expect(screen.queryByRole("button", { name: "Change customer" })).toBeNull();
  });

  it("W-3910: is shown for a part-delivered order, and for several invoices when one is a draft", () => {
    const invoices = [
      { id: "b", status: "SENT" },
      { id: "a", status: "DRAFT" },
    ];
    expect(movableDraftOf(order({ status: "PARTIALLY_DELIVERED", invoices }))).toBe("a");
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

  it("W-1909 PR-2: a refusal opened from the order page never links to the order, it opens the invoice", async () => {
    mockMutate.mockImplementation((_dto: unknown, h: { onError: (e: unknown) => void }) =>
      h.onError({
        response: {
          data: { code: "INVOICE_CUSTOMER_MOVE_REFUSED", reason: "ORDER_LINKED", detail: "ROUTE" },
        },
      }),
    );
    renderWithProviders(<OrderChangeCustomer order={order()} />);
    fireEvent.click(screen.getByRole("button", { name: "Change customer" }));
    fireEvent.change(screen.getByLabelText("Search customers"), { target: { value: "Acme" } });
    fireEvent.click(await screen.findByRole("button", { name: "Acme New" }));
    fireEvent.click(screen.getByRole("button", { name: "Move to Acme New" }));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "This order went out on a route, so its customer can't change here. Open the invoice to void it and bill the right customer.",
    );
    expect(screen.getByRole("link", { name: "Open the invoice" })).toHaveAttribute(
      "href",
      "/invoices/inv-1",
    );
    expect(screen.queryByRole("link", { name: "Open the order" })).toBeNull();
  });

  it("W-3620: an admin sees it for an undelivered order on a stop", () => {
    mockRole = "TENANT_ADMIN";
    renderWithProviders(
      <OrderChangeCustomer
        order={order({ status: "OUT_FOR_DELIVERY", routeRunStopId: "stop-1" })}
      />,
    );
    expect(screen.getByRole("button", { name: "Change customer" })).toBeInTheDocument();
  });

  it("W-1913 PR-B: a route order's entry is for admins only; an operator never sees it, an admin does and may give a reason", () => {
    const routed = order({ routeRunStopId: "stop-1" });
    mockRole = "OPERATOR";
    const { unmount } = renderWithProviders(<OrderChangeCustomer order={routed} />);
    expect(screen.queryByRole("button", { name: "Change customer" })).toBeNull();
    unmount();
    mockRole = "TENANT_ADMIN";
    renderWithProviders(<OrderChangeCustomer order={routed} />);
    fireEvent.click(screen.getByRole("button", { name: "Change customer" }));
    expect(screen.getByLabelText("Reason (optional)")).toBeInTheDocument();
  });

  it("W-3910: the window stays on its invoice when that one is issued meanwhile", () => {
    const { rerender } = renderWithProviders(<OrderChangeCustomer order={order()} />);
    fireEvent.click(screen.getByRole("button", { name: "Change customer" }));
    rerender(
      <OrderChangeCustomer order={order({ invoices: [{ id: "inv-1", status: "SENT" }] })} />,
    );
    expect(screen.getByText("Now billed to Acme Old.")).toBeInTheDocument();
  });
});
