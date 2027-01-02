import * as React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { Providers } from "@/app/providers";
import { seedSession } from "@/test-utils/session";
import OrderDetailPage from "./page";

/**
 * W-3662: an Edit order page left open while the order moves to another customer. The move writes no revision, so the save
 * goes through onto the new customer's order; the toast now says so. Nothing is refused or asked.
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
  useToast: () => ({ toast }),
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

const A = { id: "c1", businessName: "Acme A" };
const B = { id: "c2", businessName: "Acme B" };
const order = (qty: number, customer = A, revisionNumber = 1, extra: object = {}) => ({
  id: "o1",
  orderNumber: "ORD-1",
  customerId: customer.id,
  customer,
  status: "PENDING",
  fulfillPath: "ROUTE",
  urgent: false,
  subtotal: qty * 10,
  tax: 0,
  total: qty * 10,
  revisionNumber,
  lineItems: [
    {
      id: "li-1",
      productId: "p1",
      product: { id: "p1", name: "Widget", unit: "each", unitsPerBox: null },
      qty,
      unitPrice: 10,
      status: "CONFIRMED",
    },
  ],
  ...extra,
});
const NOTE = "This order now belongs to Acme B. Your changes were saved there.";
const refused = (code?: string) =>
  Object.assign(new Error("failed"), code ? { response: { status: 409, data: { code } } } : {});

let server: ReturnType<typeof order>;
const qty = () => screen.getByRole("spinbutton", { name: /qty/i });
const saveBtn = () => screen.getByRole("button", { name: /^save changes$/i });
async function edit() {
  fireEvent.click(await screen.findByRole("button", { name: /edit items/i }));
  await screen.findByRole("button", { name: /^save changes$/i });
}
async function save(count: number, saves = 1) {
  fireEvent.change(qty(), { target: { value: String(count) } });
  fireEvent.click(saveBtn());
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(saves));
}
/** What the server answers from now on, to the save and to every read after it. */
const answers = (saved: ReturnType<typeof order>) =>
  patch.mockImplementationOnce(() => {
    server = saved;
    return Promise.resolve({ data: saved });
  });
const lastToast = () => toast.mock.calls[toast.mock.calls.length - 1][0];

beforeEach(async () => {
  jest.clearAllMocks();
  patch.mockReset();
  seedSession("OPERATOR");
  server = order(2);
  get.mockImplementation((url: string) => {
    if (url === "/orders/o1") return Promise.resolve({ data: server });
    if (url === "/tenants/me/addons") return Promise.resolve({ data: { addons: [] } });
    return Promise.resolve({ data: [] });
  });
  render(
    <Providers>
      <OrderDetailPage />
    </Providers>,
  );
  await edit();
});

describe("a save from a page opened before the order moved to another customer (W-3662)", () => {
  it("2 at 10.00 of Acme A, moved, 3 saved: says it is Acme B's now; opened again, the next save does not", async () => {
    answers(order(3, B, 2));
    await save(3);
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(patch.mock.calls[0][1]).toMatchObject({ items: [{ id: "li-1", qty: 3 }] });
    expect(lastToast()).toEqual({
      title: "Order updated",
      description: NOTE,
      variant: "success",
      duration: 15000,
    });

    await edit();
    answers(order(4, B, 3));
    await save(4, 2);
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(2));
    expect(lastToast()).toEqual({ title: "Order updated", variant: "success" });
  });

  it("no move (or moved and moved back): the usual toast", async () => {
    answers(order(3, A, 2));
    await save(3);
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(lastToast()).toEqual({ title: "Order updated", variant: "success" });
  });

  it("the invoice changed too: its words and button stay, the sentence is added", async () => {
    const restated = {
      invoiceId: "inv-1",
      invoiceNumber: "INV-1",
      fromStatus: "SENT",
      emailed: true,
      totalBefore: 20,
      totalAfter: 30,
    };
    answers(order(3, B, 2, { invoicesRestated: [restated] }));
    await save(3);
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(lastToast()).toMatchObject({
      title: "Saved. The customer still has the earlier invoice.",
      description: `INV-1 changed from $20.00 to $30.00. ${NOTE}`,
      action: { label: "Review and resend" },
    });
  });

  it("moved with new prices: the reload notice as before, and after Reload no extra sentence", async () => {
    patch.mockRejectedValueOnce(refused("ORDER_REVISION_STALE"));
    server = order(5, B, 2);
    await save(3);
    expect(await screen.findByTestId("order-stale-notice")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(screen.queryByTestId("order-stale-notice")).toBeNull());
    toast.mockClear();
    answers(order(6, B, 3));
    await save(6, 2);
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(lastToast()).toEqual({ title: "Order updated", variant: "success" });
  });

  it("the save's answer was lost: saving again says it", async () => {
    patch.mockRejectedValueOnce(refused()).mockRejectedValueOnce(refused("ORDER_REVISION_STALE"));
    await save(3);
    await waitFor(() => expect(saveBtn()).toBeEnabled());
    server = order(3, B, 2);
    fireEvent.click(saveBtn());
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Order updated", description: NOTE }),
      ),
    );
  });
});
