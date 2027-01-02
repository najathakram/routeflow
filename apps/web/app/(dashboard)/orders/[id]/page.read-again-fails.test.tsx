import * as React from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { Providers } from "@/app/providers";
import { seedSession } from "@/test-utils/session";
import OrderDetailPage from "./page";

/** W-3910: a second read that fails keeps the order on the screen; only an order that is gone says "Order not found." */
const get = jest.fn();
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
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { get: (...a: unknown[]) => get(...a), patch: jest.fn(), post: jest.fn() },
}));

let qc: QueryClient;
function Cache() {
  qc = useQueryClient();
  return null;
}
const order = {
  ...{
    id: "o1",
    orderNumber: "ORD-1",
    customerId: "c1",
    status: "CONFIRMED",
    fulfillPath: "ROUTE",
  },
  ...{ customer: { id: "c1", businessName: "Acme Retail" }, editWindow: { editable: true } },
  ...{ cancelBlockedReason: null, urgent: false, subtotal: 10, tax: 0, total: 10, lineItems: [] },
};

afterEach(() => seedSession(null));

it.each([
  ["the server failed", 500, false],
  ["the order is gone", 404, true],
  ["the order is no longer theirs to see", 403, true],
])("%s (%s)", async (_what, status, gone) => {
  seedSession("TENANT_ADMIN");
  let failing = false;
  get.mockImplementation((url: string) =>
    url !== "/orders/o1"
      ? Promise.resolve({ data: [] })
      : failing
        ? Promise.reject(Object.assign(new Error("read"), { response: { status, data: {} } }))
        : Promise.resolve({ data: order }),
  );
  render(
    <Providers>
      <Cache />
      <OrderDetailPage />
    </Providers>,
  );
  await screen.findByText(/ORD-1/);
  failing = true;
  qc.setDefaultOptions({ queries: { retry: false } });
  await act(() => qc.refetchQueries({ queryKey: ["orders", "o1"] }));
  await waitFor(() => expect(qc.getQueryState(["orders", "o1"])?.status).toBe("error"));
  expect(!!screen.queryByText("Order not found.")).toBe(gone);
  expect(!!screen.queryByText(/ORD-1/)).toBe(!gone);
});
