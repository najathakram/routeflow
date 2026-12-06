import * as React from "react";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { Providers } from "@/app/providers";
import { seedSession } from "@/test-utils/session";
import OrderDetailPage from "./page";

/**
 * W-1762: lowering a DELIVERED line is refused (409 LINE_ALREADY_DELIVERED). The refusal stays on the page next to the
 * lines with a "Reopen order" action (the existing reopen flow), never only a toast that disappears. One label for the
 * action: the reason prompt it opens says "Reopen order" too, not "Return to Confirmed".
 */
const get = jest.fn();
const patch = jest.fn();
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
  useToast: () => ({ toast: jest.fn() }),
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
    },
  ],
};

const refusal = () =>
  Object.assign(new Error("Request failed with status code 409"), {
    response: { status: 409, data: { code: "LINE_ALREADY_DELIVERED", message: "x" } },
  });

const lowerAndSave = async () => {
  get.mockImplementation((url: string) => {
    if (url === "/orders/o1") return Promise.resolve({ data: order });
    if (url === "/tenants/me/addons") return Promise.resolve({ data: { addons: [] } });
    return Promise.resolve({ data: [] });
  });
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
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
};

beforeEach(() => {
  jest.clearAllMocks();
  seedSession("OPERATOR");
});
afterEach(() => seedSession(null));

describe("W-1762: a refused edit of a delivered line", () => {
  it("(a) stays on the page with a Reopen order action", async () => {
    patch.mockRejectedValueOnce(refusal());
    await lowerAndSave();
    const note = await screen.findByTestId("delivered-line-refusal");
    expect(note).toHaveTextContent(/delivered line can't be changed/i);
    expect(note).toHaveTextContent(/Nothing was saved/i);
    expect(within(note).getByRole("button", { name: "Reopen order" })).toBeInTheDocument();
  });

  it("(b) Reopen order runs the existing reopen flow (reason, then PATCH status CONFIRMED)", async () => {
    patch
      .mockRejectedValueOnce(refusal())
      .mockResolvedValueOnce({ data: { ...order, status: "CONFIRMED" } });
    await lowerAndSave();
    const note = await screen.findByTestId("delivered-line-refusal");
    fireEvent.click(within(note).getByRole("button", { name: "Reopen order" }));
    fireEvent.change(await screen.findByPlaceholderText(/Customer called/), {
      target: { value: "office correction" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
    expect(patch.mock.calls[1][0]).toMatch(/\/orders\/o1\/status/);
    expect(patch.mock.calls[1][1]).toMatchObject({ status: "CONFIRMED" });
  });

  it("(c) the Reopen order prompt never says Return to Confirmed", async () => {
    patch.mockRejectedValueOnce(refusal());
    await lowerAndSave();
    fireEvent.click(
      within(await screen.findByTestId("delivered-line-refusal")).getByRole("button", {
        name: "Reopen order",
      }),
    );
    expect(await screen.findByRole("heading", { name: "Reopen order" })).toBeInTheDocument();
    expect(screen.queryByText(/Return to Confirmed/)).toBeNull();
  });
});
