import * as React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { Providers } from "@/app/providers";
import { seedSession } from "@/test-utils/session";
import OrderDetailPage from "./page";

/**
 * W-3175: the server says an admin may correct a line of a DELIVERED order (`lineEditMode: "CORRECT"`). One save does it: the
 * entry is marked, the words say so, and the order's status is never asked to change.
 */
const get = jest.fn();
const patch = jest.fn();
const toast = jest.fn();
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "o1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/orders/o1",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/components/ReAuthProvider", () => ({
  ReAuthProvider: ({ children }: any) => children,
}));
jest.mock("@/components/PlanGateNotice", () => ({ PlanGateNotice: () => null }));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: (...a: unknown[]) => toast(...a) }),
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: (...a: unknown[]) => get(...a),
    patch: (...a: unknown[]) => patch(...a),
    post: jest.fn(),
    delete: jest.fn(),
  },
}));

const order = {
  id: "o1",
  orderNumber: "ORD-1",
  customerId: "c1",
  customer: { id: "c1", businessName: "Acme Retail" },
  status: "DELIVERED",
  fulfillPath: "ROUTE",
  editWindow: { editable: true },
  urgent: false,
  subtotal: 10,
  tax: 0,
  total: 10,
  lineItems: [
    {
      id: "li-1",
      productId: "p1",
      product: { id: "p1", name: "Widget", unit: "each", unitsPerBox: null },
      qty: 5,
      deliveredQty: 5,
      unitPrice: 2,
      status: "DELIVERED",
      lineEditMode: "CORRECT",
      lockedReason: null,
      correctionBasis: "OFFICE",
    },
  ],
};

afterEach(() => seedSession(null));

it("W-3175: a Delivered order's quantity is corrected in one save, without Reopen", async () => {
  seedSession("TENANT_ADMIN");
  get.mockImplementation((url: string) => {
    if (url === "/orders/o1") return Promise.resolve({ data: order });
    if (url === "/tenants/me/addons") return Promise.resolve({ data: { addons: [] } });
    return Promise.resolve({ data: [] });
  });
  patch.mockResolvedValue({ data: order });
  render(
    <Providers>
      <OrderDetailPage />
    </Providers>,
  );
  fireEvent.click(await screen.findByRole("button", { name: /edit items/i }));
  fireEvent.change(await screen.findByRole("spinbutton", { name: /qty/i }), {
    target: { value: "3" },
  });
  fireEvent.click(screen.getByRole("button", { name: /^save changes$/i }));
  await waitFor(() =>
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Saved. Delivered items corrected." }),
    ),
  );
  expect(patch).toHaveBeenCalledTimes(1);
  expect(patch.mock.calls[0][0]).toBe("/orders/o1/items");
  expect(patch.mock.calls[0][1].items).toEqual([
    { id: "li-1", action: "UPDATE", qty: 3, correctDelivered: true },
  ]);
});
