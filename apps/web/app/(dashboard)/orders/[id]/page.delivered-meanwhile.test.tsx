import * as React from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { render, screen, fireEvent, act, waitFor } from "@testing-library/react";
import { Providers } from "@/app/providers";
import { seedSession } from "@/test-utils/session";
import OrderDetailPage from "./page";

/**
 * W-3175 (T-21): the editor is open while someone else marks the order Delivered. A save about a line delivered since is
 * refused with Reload as the next step, and Reload asks a take-off again: goods never go back on the shelf unasked.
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
  useToast: () => ({ toast: (...a: unknown[]) => toast(...a), dismiss: jest.fn() }),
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
const line = (id: string, name: string, qty: number) => ({
  id,
  productId: "p-" + id,
  product: { id: "p-" + id, name, unit: "each", unitsPerBox: null },
  qty,
  deliveredQty: null as number | null,
  unitPrice: 2,
  subtotal: 2 * qty,
  status: "PENDING",
  lineEditMode: "EDIT",
  correctionBasis: "NONE",
  lockedReason: null as string | null,
});
const open = {
  id: "o1",
  orderNumber: "ORD-1",
  customerId: "c1",
  customer: { id: "c1", businessName: "Acme Retail" },
  status: "CONFIRMED",
  fulfillPath: "ROUTE",
  editWindow: { editable: true },
  urgent: false,
  subtotal: 16,
  tax: 0,
  total: 16,
  revisionNumber: 0,
  lineItems: [line("li-1", "Widget", 5), line("li-2", "Gadget", 3)],
  invoices: [],
  orderCreditNotes: [],
  createdAt: "2026-12-01T00:00:00Z",
};
const delivered = (over: any = {}) => ({
  ...open,
  status: "DELIVERED",
  lineItems: open.lineItems.map((l) => ({
    ...l,
    deliveredQty: l.qty,
    lineEditMode: "CORRECT",
    ...over,
  })),
});
const refusal = () =>
  Object.assign(new Error("409"), {
    response: { status: 409, data: { code: "LINE_ALREADY_DELIVERED", message: "raw" } },
  });
let live: any;
let client: QueryClient;
const TakeClient = () => ((client = useQueryClient()), null);
const start = async (first: any = open) => {
  live = first;
  seedSession("TENANT_ADMIN");
  get.mockImplementation((url: string) =>
    Promise.resolve({
      data: url === "/orders/o1" ? live : url === "/tenants/me/addons" ? { addons: [] } : [],
    }),
  );
  render(
    <Providers>
      <OrderDetailPage />
      <TakeClient />
    </Providers>,
  );
  if (first.status !== "DRAFT")
    fireEvent.click(await screen.findByRole("button", { name: /edit items/i })); // a draft opens in the editor
  await screen.findAllByRole("spinbutton", { name: /qty/i });
};
const save = async (n: number) => {
  fireEvent.click(screen.getByRole("button", { name: /^save changes$/i }));
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(n));
};
const sent = (i: number) => patch.mock.calls[i][1].items;
const removed = () => fireEvent.click(screen.getByRole("button", { name: "Remove Widget" }));
const reload = async () => {
  fireEvent.click(await screen.findByRole("button", { name: "Reload" }));
  await waitFor(() => expect(screen.queryByTestId("order-stale-notice")).toBeNull());
};
const editorClosed = () =>
  waitFor(() => expect(screen.queryByRole("button", { name: /^save changes$/i })).toBeNull());
/** The live update reads the order again while the editor stays open. */
const reread = async (next: any) => {
  live = next;
  await act(async () => {
    await client.invalidateQueries({ queryKey: ["orders", "o1"] });
    await new Promise((drawn) => setTimeout(drawn, 0));
  });
};
beforeEach(() => jest.resetAllMocks());
afterEach(() => seedSession(null));
describe("T-21: the line was delivered after the editor opened", () => {
  it("removed: refused, Reload, the line is back, the page asks, then it goes on the shelf", async () => {
    await start();
    removed();
    live = delivered();
    patch.mockRejectedValueOnce(refusal());
    await save(1);
    expect(sent(0)).toEqual([{ id: "li-1", action: "DELETE" }]);
    expect(await screen.findByTestId("order-stale-notice")).toBeInTheDocument();
    expect(screen.queryByText(/can't be changed/)).toBeNull();
    expect(toast.mock.calls.filter(([t]) => t.variant === "error")).toEqual([]);
    await reload();
    removed();
    expect(
      await screen.findByRole("alertdialog", { name: "Take Widget off this order?" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Take off" }));
    patch.mockResolvedValueOnce({ data: delivered() });
    await save(2);
    expect(sent(1)).toEqual([{ id: "li-1", action: "DELETE", deliveredTo: 0 }]);
  });
  it("removed: after Reload a plain Save never sends the goods back unasked", async () => {
    await start();
    removed();
    live = delivered();
    patch.mockRejectedValueOnce(
      Object.assign(new Error("409"), {
        response: { status: 409, data: { code: "ORDER_REVISION_STALE" } },
      }),
    );
    await save(1);
    await reload();
    patch.mockResolvedValue({ data: delivered() });
    fireEvent.click(screen.getByRole("button", { name: /^save changes$/i }));
    await editorClosed();
    expect(
      patch.mock.calls
        .slice(1)
        .flatMap((c) => c[1].items ?? [])
        .filter((i: any) => i.deliveredTo === 0),
    ).toEqual([]);
  });
  it("Not available: after Reload the strike is gone, never sent unasked", async () => {
    await start();
    fireEvent.click(screen.getAllByRole("button", { name: "Not available" })[0]);
    live = delivered();
    patch.mockRejectedValueOnce(refusal());
    await save(1);
    expect(sent(0)).toEqual([{ id: "li-1", action: "CANCEL" }]);
    await reload();
    patch.mockResolvedValue({ data: delivered() });
    fireEvent.click(screen.getByRole("button", { name: /^save changes$/i }));
    await editorClosed();
    expect(patch.mock.calls.slice(1).flatMap((c) => c[1].items ?? [])).toEqual([]);
  });
  it("quantity: refused, Reload keeps the number and shows the note, then it is a correction", async () => {
    await start();
    fireEvent.change(screen.getAllByRole("spinbutton", { name: /qty/i })[0], {
      target: { value: "3" },
    });
    live = delivered();
    patch.mockRejectedValueOnce(refusal());
    await save(1);
    await reload();
    expect((screen.getAllByRole("spinbutton", { name: /qty/i })[0] as HTMLInputElement).value).toBe(
      "3",
    );
    expect(screen.getAllByTestId("correctable-note")[0]).toHaveTextContent(/^Delivered: 5/);
    patch.mockResolvedValueOnce({ data: delivered() });
    await save(2);
    expect(sent(1)).toEqual([
      expect.objectContaining({ id: "li-1", qty: 3, correctDelivered: true }),
    ]);
  });
  it("a line the driver delivered: after Reload it is as delivered, so nothing is stuck", async () => {
    await start();
    fireEvent.change(screen.getAllByRole("spinbutton", { name: /qty/i })[0], {
      target: { value: "3" },
    });
    live = {
      ...open,
      status: "PARTIALLY_DELIVERED",
      lineItems: [
        { ...open.lineItems[0], deliveredQty: 5, lineEditMode: "LOCKED", lockedReason: "ROUTE" },
        open.lineItems[1],
      ],
    };
    patch.mockRejectedValueOnce(refusal());
    await save(1);
    await reload();
    patch.mockRejectedValue(refusal());
    fireEvent.click(screen.getByRole("button", { name: /^save changes$/i }));
    await editorClosed();
    expect(patch).toHaveBeenCalledTimes(1);
  });
  it("another line's removal stays queued; a line delivered before opening is refused with its reason and no Reload", async () => {
    await start({
      ...open,
      status: "PARTIALLY_DELIVERED",
      lineItems: [
        { ...open.lineItems[0], deliveredQty: 5, lineEditMode: "CORRECT" },
        open.lineItems[1],
      ],
    });
    fireEvent.change(screen.getAllByRole("spinbutton", { name: /qty/i })[0], {
      target: { value: "3" },
    });
    patch.mockRejectedValueOnce(refusal());
    await save(1);
    await waitFor(() =>
      expect(toast.mock.calls.map(([t]) => t.title)).toContain("That line wasn't changed"),
    );
    expect(screen.queryByTestId("order-stale-notice")).toBeNull();
  });
  it("Publish: a refused save says why, and nothing is published", async () => {
    await start({
      ...open,
      status: "DRAFT",
      lineItems: [
        { ...open.lineItems[0], deliveredQty: 5, lineEditMode: "LOCKED", lockedReason: "ROUTE" },
        open.lineItems[1],
      ],
    });
    fireEvent.change(screen.getAllByRole("spinbutton", { name: /qty/i })[0], {
      target: { value: "3" },
    });
    patch.mockRejectedValueOnce(refusal());
    fireEvent.click(screen.getByRole("button", { name: /publish order/i }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    await waitFor(
      () => expect(toast.mock.calls.map(([t]) => t.title)).toEqual(["That line wasn't changed"]),
      { timeout: 3000 },
    );
    expect(patch).toHaveBeenCalledTimes(1);
  });

  // the page had already read the delivered order by itself before Save
  it.each([
    ["removed before the page read it", true],
    ["removed after", false],
  ])(
    "read again before Save, %s: no goods go back unasked, Reload brings the line back and asks",
    async (_name, before) => {
      await start();
      if (before) removed();
      await reread(delivered());
      if (!before) removed();
      patch.mockRejectedValueOnce(refusal());
      await save(1);
      expect(sent(0)).toEqual([{ id: "li-1", action: "DELETE" }]);
      await reload();
      removed();
      fireEvent.click(await screen.findByRole("button", { name: "Take off" }));
      patch.mockResolvedValueOnce({ data: delivered() });
      await save(2);
      expect(sent(1)).toEqual([{ id: "li-1", action: "DELETE", deliveredTo: 0 }]);
    },
  );
  it("read again before Save, a quantity: refused, Reload, then it is a correction", async () => {
    await start();
    fireEvent.change(screen.getAllByRole("spinbutton", { name: /qty/i })[0], {
      target: { value: "3" },
    });
    await reread(delivered());
    patch.mockRejectedValueOnce(refusal());
    await save(1);
    expect(sent(0)[0]).not.toHaveProperty("correctDelivered");
    await reload();
    patch.mockResolvedValueOnce({ data: delivered() });
    await save(2);
    expect(sent(1)).toEqual([
      expect.objectContaining({ id: "li-1", qty: 3, correctDelivered: true }),
    ]);
  });
  it("read again before Save, one line was delivered before opening: the other line's refusal still offers Reload", async () => {
    const [a, b] = open.lineItems;
    const first = { ...a, deliveredQty: 5, lineEditMode: "CORRECT" };
    await start({ ...open, status: "PARTIALLY_DELIVERED", lineItems: [first, b] });
    fireEvent.click(screen.getByRole("button", { name: "Remove Gadget" }));
    await reread(delivered());
    patch.mockRejectedValueOnce(refusal());
    await save(1);
    await reload();
    expect(screen.getByRole("button", { name: "Remove Gadget" })).toBeInTheDocument();
  });

  it("an old Delivered order without a delivered count: nothing changed since, so its reason stays and no Reload", async () => {
    await start({ ...open, status: "DELIVERED" });
    fireEvent.change(screen.getAllByRole("spinbutton", { name: /qty/i })[0], {
      target: { value: "3" },
    });
    patch.mockRejectedValueOnce(refusal());
    await save(1);
    expect(await screen.findByTestId("delivered-line-refusal")).toBeInTheDocument();
    expect(screen.queryByTestId("order-stale-notice")).toBeNull();
  });

  // R-4845: the count is the same, but the lock lifts while the editor is open
  const withReturn = (status: string) => ({
    ...delivered({ lineEditMode: "LOCKED", lockedReason: "RETURN" }),
    status,
  });
  const stale = () =>
    Object.assign(new Error("409"), {
      response: { status: 409, data: { code: "ORDER_REVISION_STALE" } },
    });
  it.each([
    ["DELIVERED", "Remove"],
    ["DELIVERED", "Not available"],
    ["CONFIRMED", "Remove"],
    ["CONFIRMED", "Not available"],
  ])(
    "%s, a return cancelled meanwhile, %s pressed: after Reload nothing goes back unasked, then Remove asks",
    async (status, button) => {
      await start(withReturn(status));
      if (button === "Remove") removed();
      else fireEvent.click(screen.getAllByRole("button", { name: "Not available" })[0]);
      live = { ...delivered(), status };
      patch.mockRejectedValueOnce(stale());
      await save(1);
      await reload();
      patch.mockResolvedValue({ data: live });
      removed(); // the line is back, not struck
      expect(
        await screen.findByRole("alertdialog", { name: "Take Widget off this order?" }),
      ).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: /^save changes$/i })); // the question is not answered
      await editorClosed();
      expect(patch.mock.calls.slice(1).flatMap((c) => c[1].items ?? [])).toEqual([]);
    },
  );
  it("a return cancelled, the page read the order by itself: the refusal gives Reload, not 'can't be changed'", async () => {
    await start(withReturn("DELIVERED"));
    removed();
    await reread(delivered());
    patch.mockRejectedValueOnce(refusal());
    await save(1);
    expect(sent(0)).toEqual([{ id: "li-1", action: "DELETE" }]);
    await reload();
    expect(screen.queryByText(/can't be changed/)).toBeNull();
    expect(screen.getByRole("button", { name: "Remove Widget" })).toBeInTheDocument();
  });
  it("a return cancelled meanwhile, a lower quantity typed: the number and the delivered note show before it is saved", async () => {
    await start(withReturn("DELIVERED"));
    fireEvent.change(screen.getAllByRole("spinbutton", { name: /qty/i })[0], {
      target: { value: "3" },
    });
    live = delivered();
    patch.mockRejectedValueOnce(stale());
    await save(1);
    await reload();
    expect((screen.getAllByRole("spinbutton", { name: /qty/i })[0] as HTMLInputElement).value).toBe(
      "3",
    );
    expect(screen.getAllByTestId("correctable-note")[0]).toHaveTextContent(/^Delivered: 5/);
    patch.mockResolvedValueOnce({ data: delivered() });
    await save(2);
    expect(sent(1)).toEqual([
      expect.objectContaining({ id: "li-1", qty: 3, correctDelivered: true }),
    ]);
  });

  it("not read again, another line delivered before opening: Reload, and never that line's reason", async () => {
    const [a, b] = open.lineItems;
    await start({
      ...open,
      status: "PARTIALLY_DELIVERED",
      lineItems: [{ ...a, deliveredQty: 5, lineEditMode: "CORRECT" }, b],
    });
    fireEvent.click(screen.getByRole("button", { name: "Remove Gadget" }));
    live = delivered();
    patch.mockRejectedValueOnce(refusal());
    await save(1);
    await screen.findByTestId("order-stale-notice");
    expect(toast.mock.calls.filter(([t]) => t.variant === "error")).toEqual([]);
    await reload();
    expect(screen.getByRole("button", { name: "Remove Gadget" })).toBeInTheDocument();
  });
});
