import * as React from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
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
  useToast: () => ({ toast, dismiss: () => undefined }),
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
let client: QueryClient;
const TakeClient = () => ((client = useQueryClient()), null);
async function openEdit(start = order(10, 1)) {
  server = start;
  get.mockImplementation((url: string) => {
    if (url === "/orders/o1") return Promise.resolve({ data: server });
    if (url === "/tenants/me/addons") return Promise.resolve({ data: { addons: [] } });
    return Promise.resolve({ data: [] });
  });
  render(
    <Providers>
      <OrderDetailPage />
      <TakeClient />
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

  it("OWN REPLAY on a Delivered order: a price on a line of 12 with 10 handed over, which that save counts as 12", async () => {
    seedSession("TENANT_ADMIN");
    const delivered = (rev: number, deliveredQty: number, more: object = {}) => ({
      ...order(12, rev, {
        status: "DELIVERED",
        lineEditMode: "CORRECT",
        correctionBasis: "NONE",
        deliveredQty,
        ...more,
      }),
      status: "DELIVERED",
      editWindow: { editable: true },
    });
    patch.mockRejectedValueOnce(lostReply()).mockRejectedValueOnce(stale409());
    await openEdit(delivered(1, 10));
    fireEvent.change(screen.getByLabelText(/price/i, { selector: "input" }), {
      target: { value: "3" },
    });
    fireEvent.click(saveBtn());
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(patch.mock.calls[0][1].items).toEqual([{ id: "li-1", action: "UPDATE", unitPrice: 3 }]);
    await waitFor(() => expect(saveBtn()).toBeEnabled());
    server = delivered(2, 12, { unitPrice: 3 });
    fireEvent.click(saveBtn());
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Order updated" })),
    );
    expect(conflictNotice()).toBeNull();
  });

  it("T-24 OWN REPLAY of a raise beside an office record of 10: 10 stays delivered, so nothing was corrected", async () => {
    seedSession("TENANT_ADMIN");
    const delivered = (rev: number, qty: number) => ({
      ...order(qty, rev, {
        status: "DELIVERED",
        lineEditMode: "CORRECT",
        correctionBasis: "OFFICE",
        deliveredQty: 10,
      }),
      status: "DELIVERED",
      editWindow: { editable: true },
    });
    patch.mockRejectedValueOnce(lostReply()).mockRejectedValueOnce(stale409());
    await openEdit(delivered(1, 10));
    fireEvent.change(qty(), { target: { value: "12" } });
    fireEvent.click(saveBtn());
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(saveBtn()).toBeEnabled());
    server = delivered(2, 12);
    fireEvent.click(saveBtn());
    await waitFor(() => expect(toast).toHaveBeenCalled());
    expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({ title: "Order updated" }));
    expect(conflictNotice()).toBeNull();
  });

  it("OWN REPLAY of a take-off: the second press sends the same answer, though the refetched line is CANCELLED by then", async () => {
    seedSession("TENANT_ADMIN");
    const delivered = (rev: number, qty: number, more: object) => ({
      ...order(qty, rev, { deliveredQty: qty, correctionBasis: "NONE", ...more }),
      status: "DELIVERED",
      editWindow: { editable: true },
    });
    await openEdit(delivered(1, 10, { status: "DELIVERED", lineEditMode: "CORRECT" }));
    patch
      .mockImplementationOnce(() => {
        server = delivered(2, 0, { status: "CANCELLED", lineEditMode: "EDIT" }); // it landed; the answer is lost
        return Promise.reject(lostReply());
      })
      .mockRejectedValueOnce(stale409());
    fireEvent.click(screen.getByTitle(/^Remove /));
    fireEvent.click(screen.getByRole("button", { name: "Take off" }));
    fireEvent.click(saveBtn());
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(saveBtn()).toBeEnabled());
    // A background refetch (the live update) draws the order as the first press left it.
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["orders", "o1"] });
      await new Promise((drawn) => setTimeout(drawn, 0));
    });
    fireEvent.click(saveBtn());
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
    const sent = [{ id: "li-1", action: "DELETE", deliveredTo: 0 }];
    expect(patch.mock.calls.map(([, body]) => body.items)).toEqual([sent, sent]);
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Saved. Delivered items corrected." }),
      ),
    );
    expect(conflictNotice()).toBeNull();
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
