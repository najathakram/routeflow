import * as React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { Providers } from "@/app/providers";
import { seedSession } from "@/test-utils/session";
import OrderDetailPage from "./page";

/**
 * W-2934: Mark delivered saved the status but not the invoice. The page says so once (no global toast beside it),
 * reads the order again and goes to its own invoice button. The real MutationCache handler is in play.
 */
const toast = jest.fn();
const get = jest.fn();
const patch = jest.fn();
const post = jest.fn();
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
  useToast: () => ({ toast }),
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: (...a: unknown[]) => get(...a),
    patch: (...a: unknown[]) => patch(...a),
    post: (...a: unknown[]) => post(...a),
    delete: jest.fn(),
  },
}));

const order = {
  id: "o1",
  orderNumber: "ORD-7",
  customerId: "c1",
  customer: { id: "c1", businessName: "Acme Retail" },
  status: "OUT_FOR_DELIVERY",
  fulfillPath: "ROUTE",
  urgent: false,
  subtotal: 20,
  tax: 0,
  total: 20,
  invoices: [],
  lineItems: [
    {
      id: "li-1",
      productId: "p1",
      product: { id: "p1", name: "Widget", unit: "each", unitsPerBox: null },
      qty: 10,
      unitPrice: 2,
      status: "CONFIRMED",
    },
  ],
};
const failure = (data: object) =>
  Object.assign(new Error("Request failed"), { response: { status: 409, data } });
const fact = { saved: { orderId: "o1", orderNumber: "ORD-7" }, missing: "invoice" };

beforeEach(() => {
  jest.clearAllMocks();
  Element.prototype.scrollIntoView = jest.fn();
  seedSession("OPERATOR");
  get.mockImplementation((url: string) =>
    Promise.resolve({ data: url === "/orders/o1" ? order : [] }),
  );
});

const open = () =>
  render(
    <Providers>
      <OrderDetailPage />
    </Providers>,
  );
const reads = () => get.mock.calls.filter(([url]) => url === "/orders/o1").length;
const generate = () => screen.findByRole("button", { name: /^generate invoice \(full order\)$/i });

it("Mark delivered: one message, the order read again, the invoice button focused", async () => {
  patch.mockRejectedValueOnce(
    failure({
      code: "ORDER_INVOICE_SETTLE_FAILED",
      ...fact,
      saved: { ...fact.saved, status: "delivered" },
    }),
  );
  open();
  const deliver = await screen.findByRole("button", { name: "Mark as Delivered" });
  const before = reads();
  fireEvent.click(deliver);
  await waitFor(() => expect(toast).toHaveBeenCalled());
  await waitFor(() => expect(reads()).toBeGreaterThan(before));
  expect(toast).toHaveBeenCalledTimes(1);
  expect(toast.mock.calls[0][0].title).toMatch(
    /^Order ORD-7 is delivered\. Its invoice isn't there yet\. Press “Generate Invoice \(full order\)” on the order/,
  );
  expect(document.activeElement).toBe(await generate());
  // the new status shows at once, although the re-read still answers the old one
  expect(screen.queryByRole("button", { name: "Mark as Delivered" })).toBeNull();
});

// Only dead invoices: the api answers "unchecked", so the toast names no button. Beside a void one the page
// still offers Generate (W-3788: header and card); a written-off one counts as billed.
it.each([
  ["VOID", 2],
  ["WRITTEN_OFF", 0],
])("with only a %s invoice: no button named or sought", async (s, buttons) => {
  const dead = { ...order, invoices: [{ id: "i1", invoiceNumber: "INV-1", status: s, total: 20 }] };
  get.mockImplementation((url: string) =>
    Promise.resolve({ data: url === "/orders/o1" ? dead : [] }),
  );
  patch.mockRejectedValueOnce(
    failure({ ...fact, missing: "unchecked", saved: { ...fact.saved, status: "delivered" } }),
  );
  open();
  fireEvent.click(await screen.findByRole("button", { name: "Mark as Delivered" }));
  await waitFor(() => expect(toast).toHaveBeenCalled());
  expect(toast.mock.calls[0][0].title).toBe(
    "Order ORD-7 is delivered. Check the order for its invoice.",
  );
  expect(screen.queryAllByRole("button", { name: /generate invoice/i })).toHaveLength(buttons);
  expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();
});

it("the invoice button's own failure is not taken for a status change", async () => {
  post.mockRejectedValueOnce(failure({ code: "ORDER_LINE_CHANGED", ...fact }));
  open();
  fireEvent.click(await generate());
  await waitFor(() => expect(toast).toHaveBeenCalled());
  expect(toast).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("button", { name: "Mark as Delivered" })).not.toBeNull();
});
