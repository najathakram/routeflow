import * as React from "react";
import { act, renderHook } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import { OP_KEYS } from "@/lib/auth-keys";
import { SALE_ECHO_CAP_MS } from "@/lib/order-created-echo";
import { useRealtimeUpdates } from "@/lib/hooks/useRealtimeUpdates";
import { useCreateSale } from "./orders";

/**
 * W-1870 PR-5 V2 (R-2679): the server emits "New order placed" BEFORE it builds the invoice, so a slow sale's echo
 * used to land while the tab was still waiting and show beside "Sale recorded". While this tab's own sale is in
 * flight, order echoes are held; the reply drops the one whose order id it carries and releases the rest at once.
 */
type Handler = (...args: unknown[]) => void;
const handlers = new Map<string, Handler[]>();
const fakeSocket = {
  on: (e: string, h: Handler) => handlers.set(e, [...(handlers.get(e) ?? []), h]),
  off: jest.fn(),
};
const emit = (e: string, ...a: unknown[]) => (handlers.get(e) ?? []).forEach((h) => h(...a));
jest.mock("@/lib/socket", () => ({ connectSocket: () => fakeSocket, disconnectSocket: () => {} }));
const mockToast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({ useToast: () => ({ toast: mockToast }) }));
jest.mock("@/lib/api-client", () => ({ apiClient: { post: jest.fn() } }));
const post = (apiClient as unknown as { post: jest.Mock }).post;

const echo = (orderId: string, orderNumber: string) => ({
  orderId,
  orderNumber,
  customerName: "Acme Foods",
  urgent: false,
});
const titles = () => mockToast.mock.calls.map((c) => c[0].title);

/** A sell reply that arrives after `ms`, carrying the invoice row (which has its order's id). */
function sellReplyAfter(ms: number, data: Record<string, unknown>) {
  post.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve({ data }), ms)));
}

function mount() {
  const qc = createTestQueryClient();
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  renderHook(() => useRealtimeUpdates(), { wrapper });
  return renderHook(() => useCreateSale(), { wrapper });
}
const startSale = async (sale: ReturnType<typeof mount>) => {
  act(() => {
    void sale.result.current.mutateAsync({ customerId: "c", items: [] } as never).catch(() => 0);
  });
  await settle(); // the mutation function starts a microtask after mutate
};
const tick = (ms: number) => act(async () => void jest.advanceTimersByTime(ms));
/** react-query hands results over on its own zero-delay timer: let a few go by. */
const settle = async () => {
  await tick(0);
  await tick(0);
  await tick(0);
};

beforeEach(() => {
  jest.useFakeTimers();
  handlers.clear();
  mockToast.mockClear();
  post.mockReset();
  localStorage.setItem(OP_KEYS.accessToken, "tok");
});
afterEach(() => {
  jest.advanceTimersByTime(SALE_ECHO_CAP_MS + 1); // a sale left in flight must not hold the next test's echo
  jest.useRealTimers();
});

describe("a slow sale and its own order echo (V2)", () => {
  it("the echo of this tab's own sale never shows, though the reply takes 2 s", async () => {
    sellReplyAfter(2000, { id: "inv-1", orderId: "o-1" });
    const sale = mount();
    await startSale(sale);
    emit("order.created", echo("o-1", "SO-1"));
    await tick(2000);
    await settle();
    await tick(6000);
    expect(titles()).not.toContain("New order placed");
  });

  it("another order's echo during the sale IS shown, as soon as the reply lands", async () => {
    sellReplyAfter(2000, { id: "inv-1", orderId: "o-1" });
    const sale = mount();
    await startSale(sale);
    emit("order.created", echo("o-1", "SO-1"));
    emit("order.created", echo("o-2", "SO-2"));
    await tick(1900);
    expect(titles()).toEqual([]); // held, not lost
    await tick(100);
    await settle();
    await tick(6000);
    const shown = mockToast.mock.calls.filter((c) => c[0].title === "New order placed");
    expect(shown).toHaveLength(1);
    expect(shown[0][0].description).toContain("SO-2");
  });

  it("a failed sale releases every held echo", async () => {
    post.mockImplementation(
      () => new Promise((_, reject) => setTimeout(() => reject(new Error("boom")), 1000)),
    );
    const sale = mount();
    await startSale(sale);
    emit("order.created", echo("o-1", "SO-1"));
    await tick(1000);
    await settle();
    await tick(6000);
    expect(titles()).toEqual(["New order placed"]);
  });

  it("a sale that never answers releases the held echo after 15 s, nothing is lost", async () => {
    post.mockImplementation(() => new Promise(() => undefined));
    const sale = mount();
    await startSale(sale);
    emit("order.created", echo("o-9", "SO-9"));
    await tick(14000);
    expect(titles()).toEqual([]);
    await tick(1500);
    expect(titles()).toEqual(["New order placed"]);
  });

  it("another order's echo waits at most 15 s from when it was held, whatever other sales are in flight", async () => {
    // sale A replies at 14 s; sale B starts at 10 s and never answers: B alone must not keep A's neighbour waiting
    post
      .mockImplementationOnce(
        () =>
          new Promise((resolve) =>
            setTimeout(() => resolve({ data: { id: "i-1", orderId: "o-1" } }), 14000),
          ),
      )
      .mockImplementationOnce(() => new Promise(() => undefined));
    const sale = mount();
    await startSale(sale); // A at t=0
    await tick(1000);
    emit("order.created", echo("o-2", "SO-2")); // held at t=1 s
    await tick(9000);
    await startSale(sale); // B at t=10 s, hangs
    await tick(5900); // t=15.9 s: A has replied (14 s); B's own cap is not until 25 s
    expect(titles()).toEqual([]);
    await tick(200); // t>16 s: 15 s after it was held
    expect(titles()).toEqual(["New order placed"]);
  });

  it("with no sale in flight an order echo still toasts after the short grace", async () => {
    mount();
    emit("order.created", echo("o-3", "SO-3"));
    await tick(5000);
    expect(titles()).toEqual(["New order placed"]);
  });

  it("an echo that arrives after the reply is skipped by the order id the reply carried", async () => {
    sellReplyAfter(500, { id: "inv-1", orderId: "o-1" });
    const sale = mount();
    await startSale(sale);
    await tick(500);
    await settle();
    emit("order.created", echo("o-1", "SO-1"));
    await tick(6000);
    expect(titles()).toEqual([]);
  });
});
