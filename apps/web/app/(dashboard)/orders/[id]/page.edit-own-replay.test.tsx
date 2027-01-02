import * as React from "react";
import { render, screen, fireEvent, act, waitFor } from "@testing-library/react";
import { Providers } from "@/app/providers";
import { seedSession } from "@/test-utils/session";
import OrderDetailPage from "./page";

/**
 * Row 698: Save on Edit Items must never tell you "someone else changed this order" about YOUR OWN save.
 *  - a double click / double Ctrl+Enter makes ONE write (the latch; pinned green);
 *  - a replay of a save whose first reply was lost (it WAS applied) hits 409 ORDER_REVISION_STALE; the server now
 *    holds exactly what this client sent, so it is success, not a conflict (red at base);
 *  - a REAL concurrent change by another user still shows the conflict (stays green).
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

const line = (qty: number, extra: Record<string, unknown> = {}) => ({
  id: "li-1",
  productId: "p1",
  product: { id: "p1", name: "Widget", unit: "each", unitsPerBox: null },
  qty,
  unitPrice: 2,
  status: "CONFIRMED",
  ...extra,
});
const order = (qty: number, revisionNumber: number, lineExtra: Record<string, unknown> = {}) => ({
  id: "o1",
  orderNumber: "ORD-1",
  customerId: "c1",
  customer: { id: "c1", businessName: "Acme Retail" },
  status: "PENDING",
  fulfillPath: "ROUTE",
  urgent: false,
  subtotal: qty * 2,
  tax: 0,
  total: qty * 2,
  revisionNumber,
  lineItems: [line(qty, lineExtra)],
});
const stale409 = () =>
  Object.assign(new Error("Request failed with status code 409"), {
    response: { status: 409, data: { code: "ORDER_REVISION_STALE", message: "stale" } },
  });
const lostReply = () => Object.assign(new Error("Network Error"), { code: "ERR_NETWORK" });

let server: ReturnType<typeof order>;
async function openEdit() {
  server = order(10, 1);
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
  fireEvent.click(await screen.findByRole("button", { name: /edit items/i }));
  await screen.findByRole("button", { name: /^save changes$/i });
}
const qty = () => screen.getByRole("spinbutton", { name: /qty/i }) as HTMLInputElement;
const saveBtn = () => screen.getByRole("button", { name: /^save changes$/i });
const conflictNotice = () => screen.queryByTestId("order-stale-notice");

beforeEach(() => {
  jest.clearAllMocks();
  seedSession("OPERATOR");
});

describe("Save on Edit Items never reports your own save as a conflict (row 698)", () => {
  it("a double Ctrl+Enter makes ONE write while the first is in flight", async () => {
    patch.mockImplementation(() => new Promise(() => undefined));
    await openEdit();
    fireEvent.change(qty(), { target: { value: "7" } });
    await act(async () => {
      fireEvent.keyDown(qty(), { key: "Enter", ctrlKey: true });
      fireEvent.keyDown(qty(), { key: "Enter", ctrlKey: true });
    });
    expect(patch).toHaveBeenCalledTimes(1);
  });

  it("Save Changes is disabled while the write is in flight", async () => {
    patch.mockImplementation(() => new Promise(() => undefined));
    await openEdit();
    fireEvent.change(qty(), { target: { value: "7" } });
    fireEvent.click(saveBtn());
    await waitFor(() => expect(saveBtn()).toBeDisabled());
  });

  it("OWN REPLAY: the first reply was lost (applied), the retry gets 409 - the server holds exactly what was sent => success", async () => {
    patch.mockRejectedValueOnce(lostReply()).mockRejectedValueOnce(stale409());
    await openEdit();
    fireEvent.change(qty(), { target: { value: "7" } });
    fireEvent.click(saveBtn());
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(saveBtn()).toBeEnabled());
    // The first write had landed server-side: revision 2, qty 7.
    server = order(7, 2);
    fireEvent.click(saveBtn());
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Order updated", variant: "success" }),
      ),
    );
    expect(conflictNotice()).toBeNull();
    expect(screen.queryByRole("button", { name: /^save changes$/i })).toBeNull();
  });

  it.each([
    ["this save is theirs", 2],
    ["a colleague's other price stays a conflict", 2.5],
  ])("W-3965: a new count and the same price typed again, the reply lost: %s", async (_n, now) => {
    patch.mockRejectedValueOnce(lostReply()).mockRejectedValueOnce(stale409());
    await openEdit();
    fireEvent.change(qty(), { target: { value: "7" } });
    const price = screen.getByRole("textbox", { name: /^(unit )?price/i });
    fireEvent.change(price, { target: { value: "3" } });
    fireEvent.change(price, { target: { value: "2" } });
    fireEvent.click(saveBtn());
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(patch.mock.calls[0][1].items[0]).toMatchObject({ qty: 7, priceTyped: true });
    await waitFor(() => expect(saveBtn()).toBeEnabled());
    server = order(7, 2, { unitPrice: now });
    fireEvent.click(saveBtn());
    const updated = expect.objectContaining({ title: "Order updated" });
    if (now === 2) await waitFor(() => expect(toast).toHaveBeenCalledWith(updated));
    else await waitFor(() => expect(conflictNotice()).not.toBeNull());
    expect(conflictNotice() === null).toBe(now === 2);
  });

  it("REAL concurrent change: another user set a different qty => the conflict still shows", async () => {
    patch.mockRejectedValueOnce(stale409());
    await openEdit();
    fireEvent.change(qty(), { target: { value: "7" } });
    // Someone else moved the order to revision 2 with a qty of 12 while this editor was open.
    server = order(12, 2);
    fireEvent.click(saveBtn());
    await waitFor(() => expect(conflictNotice()).not.toBeNull());
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: "Order updated" }));
    expect(screen.getByRole("button", { name: /^save changes$/i })).toBeInTheDocument();
  });

  it("REAL concurrent change: the typed figure stays until Reload, theirs is shown then, and typing it again saves (W-3424)", async () => {
    patch.mockRejectedValueOnce(stale409()).mockResolvedValueOnce({ data: order(7, 3) });
    await openEdit();
    fireEvent.change(qty(), { target: { value: "7" } });
    server = order(12, 2);
    fireEvent.click(saveBtn());
    await waitFor(() => expect(conflictNotice()).not.toBeNull());
    expect(qty().value).toBe("7");
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(conflictNotice()).toBeNull());
    expect(qty().value).toBe("12"); // both changed it: theirs stands, and the page says to check it
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Someone else changed this order — re-check it" }),
    );
    fireEvent.change(qty(), { target: { value: "7" } });
    fireEvent.click(saveBtn());
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
    expect(patch.mock.calls[1][1]).toMatchObject({
      expectedRevisionNumber: 2,
      items: [{ id: "li-1", qty: 7 }],
    });
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Order updated" })),
    );
  });

  it("REAL concurrent change on a DIFFERENT field still conflicts (nothing this editor sent is on the server)", async () => {
    patch.mockRejectedValueOnce(stale409());
    await openEdit();
    fireEvent.change(qty(), { target: { value: "7" } });
    server = order(10, 2); // unchanged qty, newer revision (e.g. a price/note edit by someone else)
    fireEvent.click(saveBtn());
    await waitFor(() => expect(conflictNotice()).not.toBeNull());
  });

  it("REAL concurrent change: the other user ALSO set qty 7 but changed the PRICE => conflict, never success", async () => {
    patch.mockRejectedValueOnce(stale409());
    await openEdit();
    fireEvent.change(qty(), { target: { value: "7" } });
    server = order(7, 2, { unitPrice: 2.5 });
    fireEvent.click(saveBtn());
    await waitFor(() => expect(conflictNotice()).not.toBeNull());
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: "Order updated" }));
  });

  it("REAL concurrent change: the other user ALSO set qty 7 but changed the NOTE => conflict, never success", async () => {
    patch.mockRejectedValueOnce(stale409());
    await openEdit();
    fireEvent.change(qty(), { target: { value: "7" } });
    server = order(7, 2, { notes: "leave at back door" });
    fireEvent.click(saveBtn());
    await waitFor(() => expect(conflictNotice()).not.toBeNull());
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: "Order updated" }));
  });

  it.each([
    ["the credit", /as credit/],
    ["the payment", /typed wrong/],
  ])(
    "W-3353: someone else saved the same change, this person chose %s => conflict, never success",
    async (_n, answer) => {
      const correctPayment = { invoiceId: "i1", paymentId: "pay-1", from: 20, to: 14 };
      const asked = Object.assign(new Error("Request failed with status code 409"), {
        response: {
          status: 409,
          data: {
            ...{ code: "ORDER_EDIT_WOULD_OVERPAY", paid: 20, projectedTotal: 14, excess: 6 },
            choices: { credit: 6, correctPayment },
          },
        },
      });
      patch.mockRejectedValueOnce(asked).mockRejectedValueOnce(stale409());
      await openEdit();
      fireEvent.change(qty(), { target: { value: "7" } });
      fireEvent.click(saveBtn());
      fireEvent.click(await screen.findByRole("radio", { name: answer }));
      server = order(7, 2); // the same lines, kept with an answer nobody here can see
      fireEvent.click(screen.getByRole("button", { name: "Save with this choice" }));
      await waitFor(() => expect(conflictNotice()).not.toBeNull());
      expect(patch.mock.calls[1][1]).toHaveProperty("paidCut");
      expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument();
      expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: "Order updated" }));
    },
  );

  it("a click on Save DURING the own-replay re-read sends no further write", async () => {
    patch.mockRejectedValueOnce(lostReply()).mockRejectedValueOnce(stale409());
    await openEdit();
    fireEvent.change(qty(), { target: { value: "7" } });
    fireEvent.click(saveBtn());
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(saveBtn()).toBeEnabled());
    server = order(7, 2);
    // Hold the re-read (the refetch of the order) open.
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const inner = get.getMockImplementation()!;
    get.mockImplementation((url: string) =>
      url === "/orders/o1" ? gate.then(() => inner(url)) : inner(url),
    );
    fireEvent.click(saveBtn());
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^save changes$/i }));
      fireEvent.keyDown(qty(), { key: "Enter", ctrlKey: true });
    });
    expect(patch).toHaveBeenCalledTimes(2);
    await act(async () => release());
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Order updated" })),
    );
    expect(patch).toHaveBeenCalledTimes(2);
  });
});
